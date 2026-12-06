import { describe, it, expect, beforeEach, vi } from 'vitest';
import worker from '../src/index.js';
import { hashApiKey } from '../src/middleware/auth.js';
import type { Env, Site, SiteAccess, SiteFile, SiteSettingsRow, SiteVersion, SiteVersionFile, Tier, User } from '../src/types.js';

describe('site routes', () => {
  let env: Env;
  let db: FakeDB;
  let bucket: FakeBucket;

  beforeEach(() => {
    db = new FakeDB();
    bucket = new FakeBucket();
    env = {
      DB: db as unknown as D1Database,
      BUCKET: bucket as unknown as R2Bucket,
      BASE_URL: 'http://localhost:8787',
      SELF_HOSTED: 'false',
      DEFAULT_TIER: 'free',
    };
  });

  it('publishes an anonymous static site and serves root and assets', async () => {
    const draft = await createSite(env, {
      rootPath: 'index.html',
      fileCount: 2,
      totalBytes: 48,
    });

    await uploadSiteFile(env, draft.id, draft.token, 'index.html', '<h1>ok</h1>');
    await uploadSiteFile(env, draft.id, draft.token, 'assets/app.js', 'window.ok = true;');
    expect(bucket.putBodiesWereStreams).toEqual([true, true]);

    const publish = await request(env, `/sites/${draft.id}/publish`, {
      method: 'POST',
      headers: { 'X-Site-Token': draft.token },
    });
    expect(publish.status).toBe(200);

    expect(draft.slug).toMatch(/^[a-z]+-[a-z]+-[a-z0-9]{2}$/);
    expect(draft.url).toBe(`http://localhost:8787/s/${draft.slug}/`);

    const root = await request(env, `/s/${draft.id}/`);
    expect(root.status).toBe(200);
    expect(root.headers.get('Content-Type')).toContain('text/html');
    expect(root.headers.get('X-Robots-Tag')).toBe('noindex, nofollow, noarchive');
    expect(root.headers.get('Link')).toContain('mailto:abuse@vanish.sh');
    expect(await root.text()).toBe('<h1>ok</h1>');

    const asset = await request(env, `/s/${draft.id}/assets/app.js`);
    expect(asset.status).toBe(200);
    expect(asset.headers.get('Content-Type')).toContain('application/javascript');
    expect(await asset.text()).toBe('window.ok = true;');
  });

  it('serves site HTML unchanged for browser navigations', async () => {
    const draft = await createSite(env, {
      rootPath: 'index.html',
      fileCount: 1,
      totalBytes: 11,
    });
    await uploadSiteFile(env, draft.id, draft.token, 'index.html', '<h1>ok</h1>');
    await request(env, `/sites/${draft.id}/publish`, {
      method: 'POST',
      headers: { 'X-Site-Token': draft.token },
    });

    const response = await request(env, `/s/${draft.id}/`, {
      headers: browserHeaders(),
    });
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toContain('text/html');
    expect(response.headers.get('Vary')).toBeNull();
    expect(html).toBe('<h1>ok</h1>');
  });

  it('serves non-HTML site roots unchanged for browser navigations', async () => {
    const draft = await createSite(env, {
      rootPath: 'report.pdf',
      fileCount: 1,
      totalBytes: 6,
    });
    await uploadSiteFile(env, draft.id, draft.token, 'report.pdf', '%PDF-1');
    await request(env, `/sites/${draft.id}/publish`, {
      method: 'POST',
      headers: { 'X-Site-Token': draft.token },
    });

    const response = await request(env, `/s/${draft.id}/`, {
      headers: browserHeaders(),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toContain('application/pdf');
    expect(response.headers.get('Vary')).toBeNull();
    expect(await response.text()).toBe('%PDF-1');
  });

  it('refuses publish when the declared root was not uploaded', async () => {
    const draft = await createSite(env, {
      rootPath: 'index.html',
      fileCount: 1,
      totalBytes: 12,
    });
    await uploadSiteFile(env, draft.id, draft.token, 'assets/app.js', 'ok');

    const publish = await request(env, `/sites/${draft.id}/publish`, {
      method: 'POST',
      headers: { 'X-Site-Token': draft.token },
    });

    expect(publish.status).toBe(400);
    expect(await publish.json()).toMatchObject({ error: 'Root file not uploaded: index.html' });
  });

  it('rejects blocked extensions as site files', async () => {
    const draft = await createSite(env, {
      rootPath: 'index.html',
      fileCount: 1,
      totalBytes: 12,
    });

    const response = await request(env, `/sites/${draft.id}/files?path=${encodeURIComponent('deploy.sh')}`, {
      method: 'PUT',
      headers: { 'X-Site-Token': draft.token, 'Content-Type': 'application/octet-stream' },
      body: 'echo bad',
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'File type .sh is not allowed in sites' });
  });

  it('enforces the declared file count', async () => {
    const draft = await createSite(env, {
      rootPath: 'index.html',
      fileCount: 1,
      totalBytes: 12,
    });

    await uploadSiteFile(env, draft.id, draft.token, 'index.html', 'ok');
    const extra = await request(env, `/sites/${draft.id}/files?path=${encodeURIComponent('extra.css')}`, {
      method: 'PUT',
      headers: { 'X-Site-Token': draft.token, 'Content-Type': 'application/octet-stream' },
      body: 'body{}',
    });

    expect(extra.status).toBe(413);
    expect(await extra.json()).toMatchObject({ maxFiles: 1 });
  });

  it('rolls back an uploaded object when cleanup claims the draft mid-upload', async () => {
    const draft = await createSite(env, {
      rootPath: 'index.html',
      fileCount: 1,
      totalBytes: 12,
    });
    bucket.afterPut = () => {
      db.sites.get(draft.id)!.deleted_at = new Date().toISOString();
    };

    const response = await request(env, `/sites/${draft.id}/files?path=index.html`, {
      method: 'PUT',
      headers: { 'X-Site-Token': draft.token, 'Content-Type': 'text/html' },
      body: '<h1>late</h1>',
    });

    expect(response.status).toBe(410);
    expect(bucket.objects.size).toBe(0);
    expect(db.siteFiles.size).toBe(0);
  });

  it('keeps published content and quota metadata stable when an overwrite loses the publish race', async () => {
    const draft = await createSite(env, {
      rootPath: 'index.html',
      fileCount: 1,
      totalBytes: 32,
    });
    await uploadSiteFile(env, draft.id, draft.token, 'index.html', '<h1>stable</h1>');
    const originalSize = db.sites.get(draft.id)!.size_bytes;
    bucket.afterPut = () => {
      const site = db.sites.get(draft.id)!;
      site.published_at = new Date().toISOString();
      site.upload_token = null;
    };

    const response = await request(env, `/sites/${draft.id}/files?path=index.html`, {
      method: 'PUT',
      headers: { 'X-Site-Token': draft.token, 'Content-Type': 'text/html' },
      body: '<h1>late overwrite</h1>',
    });

    expect(response.status).toBe(409);
    expect(db.sites.get(draft.id)!.size_bytes).toBe(originalSize);
    expect(bucket.objects.size).toBe(1);
    expect(await (await request(env, `/s/${draft.id}/`)).text()).toBe('<h1>stable</h1>');
  });

  it('queues the version actually displaced by an overlapping same-path upload', async () => {
    const draft = await createSite(env, {
      rootPath: 'index.html',
      fileCount: 1,
      totalBytes: 64,
    });
    await uploadSiteFile(env, draft.id, draft.token, 'index.html', 'initial');

    let releaseSlowPut!: () => void;
    bucket.pauseNextPut = new Promise(resolve => {
      releaseSlowPut = resolve;
    });
    const slowUpload = request(env, `/sites/${draft.id}/files?path=index.html`, {
      method: 'PUT',
      headers: { 'X-Site-Token': draft.token, 'Content-Type': 'text/plain' },
      body: 'slow second writer',
    });
    await vi.waitFor(() => expect(bucket.objects.size).toBe(2));

    const fastUpload = await request(env, `/sites/${draft.id}/files?path=index.html`, {
      method: 'PUT',
      headers: { 'X-Site-Token': draft.token, 'Content-Type': 'text/plain' },
      body: 'fast first commit',
    });
    expect(fastUpload.status).toBe(200);
    const displacedKey = db.siteFiles.get(`${draft.id}:index.html`)!.r2_key;

    releaseSlowPut();
    expect((await slowUpload).status).toBe(200);
    const activeKey = db.siteFiles.get(`${draft.id}:index.html`)!.r2_key;

    expect(activeKey).not.toBe(displacedKey);
    expect(db.pendingR2Deletions.has(displacedKey)).toBe(true);
  });

  it('allows draft cleanup with the site token', async () => {
    const draft = await createSite(env, {
      rootPath: 'index.html',
      fileCount: 1,
      totalBytes: 12,
    });
    await uploadSiteFile(env, draft.id, draft.token, 'index.html', 'ok');

    const response = await request(env, `/sites/${draft.id}`, {
      method: 'DELETE',
      headers: { 'X-Site-Token': draft.token },
    });

    expect(response.status).toBe(200);
    expect(db.sites.get(draft.id)?.deleted_at).not.toBeNull();
    expect(bucket.objects.size).toBe(0);
  });

  it('lets an authenticated owner replace a published site at the same URL', async () => {
    env.ACCESS_SESSION_SECRET = 'test-access-secret-with-enough-entropy';
    const key = await addUser(db, 'user1', 'free');
    const draft = await createSite(env, {
      rootPath: 'index.html',
      fileCount: 2,
      totalBytes: 48,
    }, key);
    await uploadSiteFile(env, draft.id, draft.token, 'index.html', '<h1>old</h1>', key);
    await uploadSiteFile(env, draft.id, draft.token, 'old.js', 'old', key);
    for (let index = 0; index < 1001; index++) {
      const path = `legacy/file-${index}.txt`;
      const r2Key = `sites/${draft.id}/${path}`;
      db.siteFiles.set(`${draft.id}:${path}`, {
        site_id: draft.id,
        path,
        content_type: 'text/plain',
        size_bytes: 1,
        r2_key: r2Key,
        created_at: new Date().toISOString(),
      });
      bucket.objects.set(r2Key, {
        body: new TextEncoder().encode('x').buffer,
        contentType: 'text/plain',
      });
    }
    const oldKeys = Array.from(bucket.objects.keys());
    await request(env, `/sites/${draft.id}/publish`, {
      method: 'POST',
      headers: authHeaders(key, { 'X-Site-Token': draft.token }),
    });
    const initialAccess = await request(env, `/sites/${draft.id}/access`, {
      method: 'PATCH',
      headers: authHeaders(key, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ mode: 'password', password: 'initial-secret' }),
    });
    expect(initialAccess.status).toBe(200);
    expect(await initialAccess.json()).toMatchObject({ policyVersion: 1 });

    const replacement = await request(env, `/sites/${draft.id}/replacements`, {
      method: 'POST',
      headers: authHeaders(key, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ rootPath: 'index.html', fileCount: 2, totalBytes: 50 }),
    });
    expect(replacement.status).toBe(201);
    const replacementDraft = await replacement.json() as { id: string; token: string };
    await uploadSiteFile(env, replacementDraft.id, replacementDraft.token, 'index.html', '<h1>new</h1>', key);
    await uploadSiteFile(env, replacementDraft.id, replacementDraft.token, 'new.css', 'body{}', key);

    const publish = await request(env, `/sites/${draft.id}/replacements/${replacementDraft.id}/publish`, {
      method: 'POST',
      headers: authHeaders(key, { 'Content-Type': 'application/json', 'X-Site-Token': replacementDraft.token }),
      body: JSON.stringify({
        access: { mode: 'password', password: 'replacement-secret' },
      }),
    });
    expect(publish.status).toBe(200);
    expect(await publish.json()).toMatchObject({
      id: draft.id,
      url: draft.url,
      access: { mode: 'password', policyVersion: 2, passwordConfigured: true },
    });

    const gatedRoot = await request(env, `/s/${draft.id}/`);
    expect(await gatedRoot.text()).toContain('protected preview');
    const unlock = await request(env, '/.vanish/access', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        site: draft.id,
        password: 'replacement-secret',
        return: `/s/${draft.id}/`,
      }),
      redirect: 'manual',
    });
    const root = await request(env, `/s/${draft.id}/`, {
      headers: { Cookie: unlock.headers.get('Set-Cookie')!.split(';')[0] },
    });
    expect(await root.text()).toBe('<h1>new</h1>');
    const accessCookie = unlock.headers.get('Set-Cookie')!.split(';')[0];
    expect(await request(env, `/s/${draft.id}/old.js`, {
      headers: { Cookie: accessCookie },
    })).toHaveProperty('status', 404);
    expect(await request(env, `/s/${draft.id}/new.css`, {
      headers: { Cookie: accessCookie },
    })).toHaveProperty('status', 200);
    // Free tier retains up to 3 versions, so v1's objects remain in R2 for rollback until pruned or site deleted.
    for (const key of oldKeys) {
      expect(bucket.objects.has(key)).toBe(true);
    }
    expect(db.pendingR2Deletions.size).toBe(0);

    const remove = await request(env, `/sites/${draft.id}`, {
      method: 'DELETE',
      headers: authHeaders(key),
    });
    expect(remove.status).toBe(200);
    expect(bucket.objects.size).toBe(0);
  });

  it('records privacy-light publish start events without paths or tokens', async () => {
    env.PRODUCT_EVENTS = 'true';
    const draft = await createSite(env, {
      rootPath: 'index.html',
      fileCount: 1,
      totalBytes: 12,
    });

    expect(db.events.map(event => event.name)).toEqual(['site_publish_started']);
    expect(db.events[0].site_id).toBe(draft.id);
    expect(db.events[0].properties).not.toContain('index.html');
    expect(db.events[0].properties).not.toContain('rootPath');
    expect(db.events[0].properties).not.toContain('token');
  });

  it('records privacy-light publish success and first-serve events without paths or tokens', async () => {
    const draft = await createSite(env, {
      rootPath: 'index.html',
      fileCount: 1,
      totalBytes: 12,
    });
    await uploadSiteFile(env, draft.id, draft.token, 'index.html', '<h1>ok</h1>');
    env.PRODUCT_EVENTS = 'true';

    const publish = await request(env, `/sites/${draft.id}/publish`, {
      method: 'POST',
      headers: { 'X-Site-Token': draft.token },
    });
    expect(publish.status).toBe(200);

    await request(env, `/s/${draft.id}/`);
    await request(env, `/s/${draft.id}/`);

    expect(db.events.map(event => event.name)).toEqual([
      'site_publish_succeeded',
      'site_first_served',
    ]);
    for (const event of db.events) {
      expect(event.site_id).toBe(draft.id);
      expect(event.properties).not.toContain('index.html');
      expect(event.properties).not.toContain('rootPath');
      expect(event.properties).not.toContain('token');
    }
  });

  it('records update usage for replacement publishes', async () => {
    env.PRODUCT_EVENTS = 'true';
    const key = await addUser(db, 'user1', 'free');
    const draft = await createSite(env, { rootPath: 'index.html', fileCount: 1, totalBytes: 12 }, key);
    await uploadSiteFile(env, draft.id, draft.token, 'index.html', '<h1>old</h1>', key);
    await request(env, `/sites/${draft.id}/publish`, {
      method: 'POST',
      headers: authHeaders(key, { 'X-Site-Token': draft.token }),
    });

    const replacement = await request(env, `/sites/${draft.id}/replacements`, {
      method: 'POST',
      headers: authHeaders(key, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ rootPath: 'index.html', fileCount: 1, totalBytes: 12 }),
    });
    const replacementDraft = await replacement.json() as { id: string; token: string };
    await uploadSiteFile(env, replacementDraft.id, replacementDraft.token, 'index.html', '<h1>new</h1>', key);

    const publish = await request(env, `/sites/${draft.id}/replacements/${replacementDraft.id}/publish`, {
      method: 'POST',
      headers: authHeaders(key, { 'Content-Type': 'application/json', 'X-Site-Token': replacementDraft.token }),
      body: JSON.stringify({}),
    });

    expect(publish.status).toBe(200);
    expect(db.events.map(event => event.name)).toContain('site_update_used');
  });

  it('keeps failed old object deletes retryable after version pruning on replacement publish', async () => {
    const key = await addUser(db, 'user1', 'free');
    const draft = await createSite(env, { rootPath: 'index.html', fileCount: 1, totalBytes: 12 }, key);
    await uploadSiteFile(env, draft.id, draft.token, 'index.html', '<h1>v1</h1>', key);
    const [oldKey] = Array.from(bucket.objects.keys());
    await request(env, `/sites/${draft.id}/publish`, {
      method: 'POST',
      headers: authHeaders(key, { 'X-Site-Token': draft.token }),
    });
    bucket.failDeletes.add(oldKey);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    // Free tier keeps 3 versions, so v2 and v3 retain v1; v4 prunes v1 and attempts R2 deletion.
    for (const version of ['v2', 'v3', 'v4']) {
      const replacement = await request(env, `/sites/${draft.id}/replacements`, {
        method: 'POST',
        headers: authHeaders(key, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ rootPath: 'index.html', fileCount: 1, totalBytes: 12 }),
      });
      const replacementDraft = await replacement.json() as { id: string; token: string };
      await uploadSiteFile(env, replacementDraft.id, replacementDraft.token, 'index.html', `<h1>${version}</h1>`, key);

      const publish = await request(env, `/sites/${draft.id}/replacements/${replacementDraft.id}/publish`, {
        method: 'POST',
        headers: authHeaders(key, { 'Content-Type': 'application/json', 'X-Site-Token': replacementDraft.token }),
        body: JSON.stringify({}),
      });
      expect(publish.status).toBe(200);
    }

    expect(bucket.objects.has(oldKey)).toBe(true);
    expect(db.pendingR2Deletions.has(oldKey)).toBe(true);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Failed to delete 1 pending R2 object'), expect.any(Error));
    errorSpy.mockRestore();
  });

  it('rejects replacement updates from non-owners', async () => {
    const ownerKey = await addUser(db, 'owner', 'free');
    const otherKey = await addUser(db, 'other', 'free');
    const draft = await createSite(env, { rootPath: 'index.html', fileCount: 1, totalBytes: 12 }, ownerKey);
    await uploadSiteFile(env, draft.id, draft.token, 'index.html', 'ok', ownerKey);
    await request(env, `/sites/${draft.id}/publish`, {
      method: 'POST',
      headers: authHeaders(ownerKey, { 'X-Site-Token': draft.token }),
    });

    const response = await request(env, `/sites/${draft.id}/replacements`, {
      method: 'POST',
      headers: authHeaders(otherKey, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ rootPath: 'index.html', fileCount: 1, totalBytes: 12 }),
    });

    expect(response.status).toBe(403);
  });

  it('keeps custom slug and retention changes pro-only for updates', async () => {
    const key = await addUser(db, 'user1', 'free');
    const draft = await createSite(env, { rootPath: 'index.html', fileCount: 1, totalBytes: 12 }, key);
    await uploadSiteFile(env, draft.id, draft.token, 'index.html', 'ok', key);
    await request(env, `/sites/${draft.id}/publish`, {
      method: 'POST',
      headers: authHeaders(key, { 'X-Site-Token': draft.token }),
    });

    const response = await request(env, `/sites/${draft.id}/replacements`, {
      method: 'POST',
      headers: authHeaders(key, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ rootPath: 'index.html', fileCount: 1, totalBytes: 12, slug: 'custom-demo' }),
    });

    expect(response.status).toBe(403);
  });

  it('lets pro owners patch slug and retention and rejects slug conflicts', async () => {
    const key = await addUser(db, 'user1', 'pro');
    const first = await createSite(env, { rootPath: 'index.html', fileCount: 1, totalBytes: 12 }, key);
    await uploadSiteFile(env, first.id, first.token, 'index.html', 'one', key);
    await request(env, `/sites/${first.id}/publish`, {
      method: 'POST',
      headers: authHeaders(key, { 'X-Site-Token': first.token }),
    });
    const second = await createSite(env, { rootPath: 'index.html', fileCount: 1, totalBytes: 12 }, key);

    const patch = await request(env, `/sites/${first.id}`, {
      method: 'PATCH',
      headers: authHeaders(key, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ slug: 'custom-demo', days: 90 }),
    });
    expect(patch.status).toBe(200);
    expect(await patch.json()).toMatchObject({ slug: 'custom-demo' });

    const conflict = await request(env, `/sites/${second.id}`, {
      method: 'PATCH',
      headers: authHeaders(key, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ slug: 'custom-demo' }),
    });
    expect(conflict.status).toBe(409);
  });

  it('rejects custom slugs that collide with active site IDs', async () => {
    const key = await addUser(db, 'user1', 'pro');
    const first = await createSite(env, { rootPath: 'index.html', fileCount: 1, totalBytes: 12 }, key);
    const second = await createSite(env, { rootPath: 'index.html', fileCount: 1, totalBytes: 12 }, key);

    const response = await request(env, `/sites/${first.id}`, {
      method: 'PATCH',
      headers: authHeaders(key, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ slug: second.id }),
    });

    expect(response.status).toBe(409);
  });

  it('rejects custom slugs reserved as Vanish namespaces', async () => {
    db.domainReservations.add('studio');
    const key = await addUser(db, 'user1', 'pro');
    const response = await request(env, '/sites', {
      method: 'POST',
      headers: authHeaders(key, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        name: 'reserved namespace conflict',
        rootPath: 'index.html',
        fileCount: 1,
        totalBytes: 12,
        slug: 'studio',
      }),
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: 'Slug "studio" is already taken' });
  });

  it('maps a namespace claimed after site preflight to slug_already_taken', async () => {
    const key = await addUser(db, 'user1', 'pro');
    db.rejectNextNamespaceClaim = true;

    const response = await request(env, '/sites', {
      method: 'POST',
      headers: authHeaders(key, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        name: 'concurrent namespace conflict',
        rootPath: 'index.html',
        fileCount: 1,
        totalBytes: 12,
        slug: 'studio',
      }),
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      code: 'slug_already_taken',
      error: 'Slug "studio" is reserved as a Vanish namespace',
    });
  });

  it('rejects config-only root updates when the file is missing', async () => {
    const key = await addUser(db, 'user1', 'free');
    const draft = await createSite(env, { rootPath: 'index.html', fileCount: 1, totalBytes: 12 }, key);
    await uploadSiteFile(env, draft.id, draft.token, 'index.html', 'ok', key);
    await request(env, `/sites/${draft.id}/publish`, {
      method: 'POST',
      headers: authHeaders(key, { 'X-Site-Token': draft.token }),
    });

    const response = await request(env, `/sites/${draft.id}`, {
      method: 'PATCH',
      headers: authHeaders(key, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ rootPath: 'missing.html' }),
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'Root file not found: missing.html' });
  });

  it('protects every site path with a password and invalidates anonymous access', async () => {
    env.ACCESS_SESSION_SECRET = 'test-access-secret-with-enough-entropy';
    const key = await addUser(db, 'user1', 'free');
    const draft = await createSite(env, { rootPath: 'index.html', fileCount: 2, totalBytes: 32 }, key);
    await uploadSiteFile(env, draft.id, draft.token, 'index.html', '<h1>private</h1>', key);
    await uploadSiteFile(env, draft.id, draft.token, 'asset.js', 'private asset', key);
    const publish = await request(env, `/sites/${draft.id}/publish`, {
      method: 'POST',
      headers: authHeaders(key, {
        'Content-Type': 'application/json',
        'X-Site-Token': draft.token,
      }),
      body: JSON.stringify({
        access: { mode: 'password', password: 'client-secret' },
      }),
    });
    expect(publish.status).toBe(200);
    expect(await publish.json()).toMatchObject({
      access: { mode: 'password', policyVersion: 1, passwordConfigured: true },
    });

    const gate = await request(env, `/s/${draft.id}/asset.js`);
    expect(gate.status).toBe(200);
    expect(gate.headers.get('Cache-Control')).toBe('private, no-store');
    expect(gate.headers.get('X-Vanish-Access')).toBe('password-required');
    const gateHtml = await gate.text();
    expect(gateHtml).toContain('protected preview');
    expect(gateHtml).toContain(`value="/s/${draft.id}/asset.js"`);

    const rateLimitCountBeforeOversizedPassword = db.rateLimits.length;
    const invalidTypes = await request(env, '/.vanish/access', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ site: draft.id, password: 12345678, return: [] }),
    });
    expect(invalidTypes.status).toBe(400);
    expect(await invalidTypes.json()).toMatchObject({ code: 'invalid_request' });
    expect(db.rateLimits).toHaveLength(rateLimitCountBeforeOversizedPassword);

    const oversized = await request(env, '/.vanish/access', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ site: draft.id, password: 'x'.repeat(129), return: '/' }),
    });
    expect(oversized.status).toBe(400);
    expect(await oversized.json()).toMatchObject({ code: 'invalid_password' });
    expect(db.rateLimits).toHaveLength(rateLimitCountBeforeOversizedPassword);

    const denied = await request(env, '/.vanish/access', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ site: draft.id, password: 'wrong-pass', return: `/s/${draft.id}/asset.js` }),
    });
    expect(denied.status).toBe(401);
    const deniedHtml = await denied.text();
    expect(deniedHtml).toContain('id="password-error" role="alert"');
    expect(deniedHtml).toContain('aria-invalid="true" aria-describedby="password-error"');

    const accepted = await request(env, '/.vanish/access', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ site: draft.id, password: 'client-secret', return: `/s/${draft.id}/asset.js` }),
      redirect: 'manual',
    });
    expect(accepted.status).toBe(303);
    const passwordAttempts = () => db.rateLimits.filter(
      attempt => attempt.action === `site-password:${draft.id}`
    );
    expect(passwordAttempts()).toHaveLength(2);
    const cookie = accepted.headers.get('Set-Cookie');
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Lax');

    const asset = await request(env, `/s/${draft.id}/asset.js`, {
      headers: { Cookie: cookie!.split(';')[0] },
    });
    expect(asset.status).toBe(200);
    expect(asset.headers.get('Cache-Control')).toBe('private, no-store');
    expect(await asset.text()).toBe('private asset');

    const reservedAttempt = passwordAttempts()[0];
    while (passwordAttempts().length < 10) {
      db.rateLimits.push({ ...reservedAttempt });
    }
    const limited = await request(env, '/.vanish/access', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ site: draft.id, password: 'client-secret', return: '/' }),
    });
    expect(limited.status).toBe(429);
    expect(passwordAttempts()).toHaveLength(10);

    const linkPolicy = await request(env, `/sites/${draft.id}/access`, {
      method: 'PATCH',
      headers: authHeaders(key, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ mode: 'link' }),
    });
    expect(linkPolicy.status).toBe(200);
    expect(await linkPolicy.json()).toMatchObject({ policyVersion: 2 });

    const concurrentPolicies = await Promise.all([
      request(env, `/sites/${draft.id}/access`, {
        method: 'PATCH',
        headers: authHeaders(key, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ mode: 'link' }),
      }),
      request(env, `/sites/${draft.id}/access`, {
        method: 'PATCH',
        headers: authHeaders(key, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ mode: 'link' }),
      }),
    ]);
    expect(concurrentPolicies.map(response => response.status)).toEqual([200, 200]);
    const concurrentVersions = await Promise.all(
      concurrentPolicies.map(response => response.json().then(body => Number((body as { policyVersion: number }).policyVersion)))
    );
    expect(concurrentVersions.sort((a, b) => a - b)).toEqual([3, 4]);
    expect(db.siteAccess.get(draft.id)?.policy_version).toBe(4);
    expect(await (await request(env, `/s/${draft.id}/`)).text()).toBe('<h1>private</h1>');
  });

  it('rejects the reserved .vanish upload path', async () => {
    const draft = await createSite(env, { rootPath: 'index.html', fileCount: 1, totalBytes: 12 });
    const response = await request(env, `/sites/${draft.id}/files?path=.vanish/access`, {
      method: 'PUT',
      headers: { 'X-Site-Token': draft.token, 'Content-Type': 'text/html' },
      body: 'collision',
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'The .vanish path is reserved for access control' });
  });
});

async function createSite(env: Env, body: { rootPath: string; fileCount: number; totalBytes: number }, apiKey?: string) {
  const response = await request(env, '/sites', {
    method: 'POST',
    headers: authHeaders(apiKey, { 'Content-Type': 'application/json' }),
    body: JSON.stringify(body),
  });
  expect(response.status).toBe(201);
  return response.json() as Promise<{ id: string; token: string; slug: string; url: string }>;
}

async function uploadSiteFile(env: Env, siteId: string, token: string, path: string, body: string, apiKey?: string) {
  const response = await request(env, `/sites/${siteId}/files?path=${encodeURIComponent(path)}`, {
    method: 'PUT',
    headers: authHeaders(apiKey, { 'X-Site-Token': token, 'Content-Type': 'application/octet-stream' }),
    body,
  });
  expect(response.status).toBe(200);
}

async function addUser(db: FakeDB, id: string, tier: Tier): Promise<string> {
  const apiKey = `vnsh_${id}`;
  const keyHash = await hashApiKey(apiKey);
  const user: User = {
    id,
    github_id: null,
    email: null,
    github_username: id,
    tier,
    stripe_customer_id: null,
    stripe_subscription_id: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  db.users.set(id, user);
  db.apiKeys.set(keyHash, user);
  return apiKey;
}

function authHeaders(apiKey: string | undefined, headers: Record<string, string> = {}): Record<string, string> {
  return apiKey ? { ...headers, Authorization: `Bearer ${apiKey}` } : headers;
}

function browserHeaders(headers: Record<string, string> = {}): Record<string, string> {
  return {
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    ...headers,
  };
}

async function request(env: Env, path: string, init?: RequestInit) {
  const waitUntilPromises: Promise<unknown>[] = [];
  const response = await worker.fetch(new Request(`http://localhost:8787${path}`, withContentLength(init)), env, {
    waitUntil: promise => {
      waitUntilPromises.push(Promise.resolve(promise));
    },
    passThroughOnException: () => undefined,
  } as unknown as ExecutionContext);
  await Promise.all(waitUntilPromises);
  return response;
}

function withContentLength(init?: RequestInit): RequestInit | undefined {
  if (init?.body === null || init?.body === undefined) return init;

  let size: number | null = null;
  if (typeof init.body === 'string') {
    size = new TextEncoder().encode(init.body).byteLength;
  } else if (init.body instanceof URLSearchParams) {
    size = new TextEncoder().encode(init.body.toString()).byteLength;
  } else if (init.body instanceof ArrayBuffer) {
    size = init.body.byteLength;
  } else if (ArrayBuffer.isView(init.body)) {
    size = init.body.byteLength;
  }

  if (size === null) return init;
  const headers = new Headers(init.headers);
  if (!headers.has('Content-Length')) {
    headers.set('Content-Length', String(size));
  }
  return { ...init, headers };
}

class FakeBucket {
  objects = new Map<string, { body: ArrayBuffer; contentType?: string }>();
  failDeletes = new Set<string>();
  putBodiesWereStreams: boolean[] = [];
  afterPut?: () => void;
  pauseNextPut?: Promise<void>;

  async put(key: string, body: ArrayBuffer | ReadableStream<Uint8Array>, options?: R2PutOptions): Promise<void> {
    this.putBodiesWereStreams.push(body instanceof ReadableStream);
    this.objects.set(key, {
      body: await new Response(body).arrayBuffer(),
      contentType: options?.httpMetadata?.contentType,
    });
    this.afterPut?.();
    const pause = this.pauseNextPut;
    this.pauseNextPut = undefined;
    await pause;
  }

  async get(key: string): Promise<{ body: ReadableStream | null } | null> {
    const object = this.objects.get(key);
    if (!object) return null;
    return { body: new Response(object.body).body };
  }

  async delete(keyOrKeys: string | string[]): Promise<void> {
    const keys = Array.isArray(keyOrKeys) ? keyOrKeys : [keyOrKeys];
    const failedKey = keys.find(key => this.failDeletes.has(key));
    if (failedKey) {
      throw new Error(`delete failed: ${failedKey}`);
    }
    for (const key of keys) {
      this.objects.delete(key);
    }
  }
}

class FakeDB {
  sites = new Map<string, Site>();
  siteFiles = new Map<string, SiteFile>();
  siteVersions = new Map<string, SiteVersion>();
  siteVersionFiles: SiteVersionFile[] = [];
  siteAccess = new Map<string, SiteAccess>();
  siteSettings = new Map<string, SiteSettingsRow>();
  users = new Map<string, User>();
  apiKeys = new Map<string, User>();
  pendingR2Deletions = new Set<string>();
  rateLimits: Array<{ identifier: string; action: string }> = [];
  events: Array<{ id: string; name: string; user_id: string | null; site_id: string | null; upload_id: string | null; properties: string }> = [];
  domainReservations = new Set<string>();
  rejectNextNamespaceClaim = false;

  prepare(sql: string): FakeStatement {
    return new FakeStatement(this, sql);
  }

  async batch(statements: FakeStatement[]): Promise<unknown[]> {
    const results: unknown[] = [];
    for (const statement of statements) {
      results.push(await statement.run());
    }
    return results;
  }
}

class FakeStatement {
  private args: unknown[] = [];

  constructor(private db: FakeDB, private sql: string) {}

  bind(...args: unknown[]): FakeStatement {
    this.args = args;
    return this;
  }

  async first<T>(): Promise<T | null> {
    const sql = normalizeSql(this.sql);

    if (sql.includes('INSERT INTO site_access') && sql.includes('RETURNING policy_version')) {
      const [siteId, passwordHash, passwordSalt] = this.args as [
        string,
        string | undefined,
        string | undefined,
      ];
      const isLink = sql.includes("VALUES (?, 'link'");
      const previous = this.db.siteAccess.get(siteId);
      const policyVersion = (previous?.policy_version || 0) + 1;
      this.db.siteAccess.set(siteId, {
        site_id: siteId,
        mode: isLink ? 'link' : 'password',
        password_hash: isLink ? null : String(passwordHash),
        password_salt: isLink ? null : String(passwordSalt),
        policy_version: policyVersion,
        created_at: previous?.created_at || new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      return { policy_version: policyVersion } as T;
    }

    if (sql.includes('FROM api_keys ak JOIN users u')) {
      const [keyHash] = this.args as [string];
      return (this.db.apiKeys.get(keyHash) || null) as T | null;
    }

    if (sql.includes('FROM site_access')) {
      const [siteId] = this.args as [string];
      return (this.db.siteAccess.get(siteId) || null) as T | null;
    }

    if (sql.includes('FROM site_settings')) {
      return (this.db.siteSettings.get(String(this.args[0])) || null) as T | null;
    }

    if (sql.includes('FROM site_version_files svf') && sql.includes('SUM(size_bytes)')) {
      return { total_bytes: 0 } as T;
    }

    if (sql.includes('SELECT COUNT(*) AS count FROM site_versions WHERE site_id = ?')) {
      const [siteId] = this.args as [string];
      const count = Array.from(this.db.siteVersions.values()).filter(v => v.site_id === siteId).length;
      return { count } as T;
    }

    if (sql.includes('SELECT 1 AS ok FROM site_versions WHERE site_id = ? LIMIT 1')) {
      const [siteId] = this.args as [string];
      const has = Array.from(this.db.siteVersions.values()).some(v => v.site_id === siteId);
      return (has ? { ok: 1 } : null) as T | null;
    }

    if (sql.includes('FROM site_versions WHERE id = ?')) {
      const [id] = this.args as [string];
      return (this.db.siteVersions.get(id) || null) as T | null;
    }

    if (sql.includes('SELECT COUNT(*) as count FROM rate_limits')) {
      const [identifier, action] = this.args as [string, string];
      return { count: this.db.rateLimits.filter(r => r.identifier === identifier && r.action === action).length } as T;
    }

    if (sql.includes('SELECT COUNT(*) as count FROM sites') && sql.includes('published_at IS NOT NULL')) {
      const [userId] = this.args as [string];
      return {
        count: Array.from(this.db.sites.values()).filter(site =>
          site.user_id === userId && site.deleted_at === null && site.published_at !== null
        ).length,
      } as T;
    }

    if (sql.includes('SELECT id FROM events')) {
      const [name, siteId] = this.args as [string, string];
      const event = this.db.events.find(e => e.name === name && e.site_id === siteId);
      return (event ? { id: event.id } : null) as T | null;
    }

    if (sql.includes('SELECT id FROM sites WHERE slug = ?')) {
      const [slug] = this.args as [string];
      return (Array.from(this.db.sites.values()).find(site => site.slug === slug && site.deleted_at === null) || null) as T | null;
    }

    if (sql.includes('SELECT hostname FROM domain_reservations WHERE slug = ?')) {
      const slug = String(this.args[0]);
      return (this.db.domainReservations.has(slug) ? { hostname: `${slug}.vanish.sh` } : null) as T | null;
    }

    if (sql.includes('FROM sites WHERE slug = ? AND deleted_at IS NULL')) {
      const [slug] = this.args as [string];
      return (Array.from(this.db.sites.values()).find(site => site.slug === slug && site.deleted_at === null) || null) as T | null;
    }

    if (sql.includes('FROM sites WHERE id = ?') && sql.includes('published_at IS NOT NULL')) {
      const [id] = this.args as [string];
      const site = this.db.sites.get(id);
      return (site && site.deleted_at === null && site.published_at !== null ? site : null) as T | null;
    }

    if (sql.includes('FROM sites WHERE slug = ?') && sql.includes('published_at IS NOT NULL')) {
      const [slug] = this.args as [string];
      return (Array.from(this.db.sites.values()).find(site =>
        site.slug === slug && site.deleted_at === null && site.published_at !== null
      ) || null) as T | null;
    }

    if (sql.includes('FROM sites WHERE id = ? AND deleted_at IS NULL')) {
      const [id] = this.args as [string];
      const site = this.db.sites.get(id);
      return (site && site.deleted_at === null ? site : null) as T | null;
    }

    if (sql.includes('FROM sites WHERE (id = ? OR slug = ?)')) {
      const [id, slug] = this.args as [string, string];
      const site = Array.from(this.db.sites.values()).find(s =>
        (s.id === id || s.slug === slug) && s.deleted_at === null &&
        (!sql.includes('published_at IS NOT NULL') || s.published_at !== null)
      );
      return (site || null) as T | null;
    }

    if (sql.includes('SELECT COALESCE(SUM(size_bytes), 0) as total_bytes FROM uploads')) {
      return { total_bytes: 0 } as T;
    }

    if (sql.includes('SELECT COALESCE(SUM(size_bytes), 0) as total_bytes FROM sites')) {
      const [userId] = this.args as [string];
      const total = Array.from(this.db.sites.values())
        .filter(site => site.user_id === userId && site.deleted_at === null)
        .reduce((sum, site) => sum + site.size_bytes, 0);
      return { total_bytes: total } as T;
    }

    if (sql.includes('SELECT COALESCE(size_bytes, 0) as size_bytes FROM sites')) {
      const [siteId, userId] = this.args as [string, string];
      const site = this.db.sites.get(siteId);
      return { size_bytes: site && site.user_id === userId && site.deleted_at === null ? site.size_bytes : 0 } as T;
    }

    if (sql.includes('SELECT COALESCE(size_bytes, 0) as size_bytes FROM bundles')) {
      return { size_bytes: 0 } as T;
    }

    if (sql.includes('SELECT COALESCE(SUM(size_bytes), 0) as total_bytes FROM bundles')) {
      return { total_bytes: 0 } as T;
    }

    if (sql.includes('SELECT size_bytes, r2_key FROM site_files')) {
      const [siteId, path] = this.args as [string, string];
      const file = this.db.siteFiles.get(`${siteId}:${path}`);
      return (file ? { size_bytes: file.size_bytes, r2_key: file.r2_key } : null) as T | null;
    }

    if (sql.includes('SELECT r2_key FROM site_files') && sql.includes('path = ?')) {
      const [siteId, path] = this.args as [string, string];
      const file = this.db.siteFiles.get(`${siteId}:${path}`);
      return (file ? { r2_key: file.r2_key } : null) as T | null;
    }

    if (sql.includes('SELECT path FROM site_files')) {
      const [siteId, path] = this.args as [string, string];
      const file = this.db.siteFiles.get(`${siteId}:${path}`);
      return (file ? { path: file.path } : null) as T | null;
    }

    if (sql.includes('SELECT site_id, path, content_type, size_bytes, r2_key, created_at FROM site_files')) {
      const [siteId, path] = this.args as [string, string];
      return (this.db.siteFiles.get(`${siteId}:${path}`) || null) as T | null;
    }

    throw new Error(`Unhandled first query: ${sql}`);
  }

  async all<T>(): Promise<{ results: T[] }> {
    const sql = normalizeSql(this.sql);

    if (sql.includes('SELECT r2_key FROM site_files WHERE site_id = ?')) {
      const [siteId, after = '', limit = Number.MAX_SAFE_INTEGER] = this.args as [string, string?, number?];
      return {
        results: Array.from(this.db.siteFiles.values())
          .filter(file => file.site_id === siteId && file.r2_key > after)
          .sort((a, b) => a.r2_key.localeCompare(b.r2_key))
          .slice(0, limit) as T[],
      };
    }

    if (sql.includes('SELECT DISTINCT svf.r2_key AS r2_key FROM site_version_files svf JOIN site_versions sv')) {
      const [siteId, , after, limit] = this.args as [string, string, string, number];
      const versionIds = new Set(
        Array.from(this.db.siteVersions.values())
          .filter(v => v.site_id === siteId)
          .map(v => v.id),
      );
      const liveKeys = new Set(
        Array.from(this.db.siteFiles.values())
          .filter(f => f.site_id === siteId)
          .map(f => f.r2_key),
      );
      const keys = Array.from(new Set(
        this.db.siteVersionFiles
          .filter(f => versionIds.has(f.version_id) && !liveKeys.has(f.r2_key) && f.r2_key > after)
          .map(f => f.r2_key),
      )).sort().slice(0, limit);
      return { results: keys.map(r2_key => ({ r2_key })) as T[] };
    }

    if (sql.includes('SELECT DISTINCT svf.r2_key AS r2_key FROM site_version_files svf')) {
      const [siteId, offset, after, limit] = this.args as [string, number, string, number];
      const prunableIds = new Set(
        Array.from(this.db.siteVersions.values())
          .filter(v => v.site_id === siteId)
          .sort((a, b) => b.number - a.number)
          .slice(offset)
          .map(v => v.id),
      );
      const keys = Array.from(new Set(
        this.db.siteVersionFiles
          .filter(f => prunableIds.has(f.version_id) && f.r2_key > after)
          .map(f => f.r2_key),
      )).sort().slice(0, limit);
      return { results: keys.map(r2_key => ({ r2_key })) as T[] };
    }

    if (sql.includes('SELECT id FROM site_versions WHERE site_id = ? LIMIT ?')) {
      const [siteId, limit] = this.args as [string, number];
      const rows = Array.from(this.db.siteVersions.values())
        .filter(v => v.site_id === siteId)
        .slice(0, limit)
        .map(v => ({ id: v.id }));
      return { results: rows as T[] };
    }

    if (sql.includes('SELECT DISTINCT r2_key FROM site_version_files WHERE version_id = ?')) {
      const [versionId, limit] = this.args as [string, number];
      const keys = Array.from(new Set(
        this.db.siteVersionFiles.filter(f => f.version_id === versionId).map(f => f.r2_key),
      )).slice(0, limit);
      return { results: keys.map(r2_key => ({ r2_key })) as T[] };
    }

    if (sql.includes('SELECT r2_key FROM pending_r2_deletions WHERE r2_key IN')) {
      const candidates = this.args as string[];
      const matched = candidates.filter(key => this.db.pendingR2Deletions.has(key));
      return { results: matched.map(r2_key => ({ r2_key })) as T[] };
    }

    if (sql.includes('SELECT r2_key FROM pending_r2_deletions')) {
      return {
        results: Array.from(this.db.pendingR2Deletions).map(r2_key => ({ r2_key })).slice(0, 100) as T[],
      };
    }

    throw new Error(`Unhandled all query: ${sql}`);
  }

  async run(): Promise<unknown> {
    const sql = normalizeSql(this.sql);

    if (sql.startsWith('SELECT CASE WHEN ((SELECT rewrites_json FROM site_settings')) {
      const settings = this.db.siteSettings.get(String(this.args[0]));
      if ((this.args[2] && (settings?.rewrites_json ?? null) !== this.args[1]) ||
        (this.args[5] && (settings?.not_found_path ?? null) !== this.args[4])) {
        throw new Error("JSON path error near 'vanish_rewrites_changed'");
      }
      return;
    }

    if (sql.includes('INSERT INTO site_settings')) {
      const [id, presentation, clean, spa, rewrites, notFound, keepUntil, hasPresentation, hasClean, hasSpa,
        hasRewrites, hasNotFound, hasKeepUntil] = this.args as [
        string, SiteSettingsRow['presentation'], number, number, string | null, string | null, string | null,
        number, number, number, number, number, number,
      ];
      const existing = this.db.siteSettings.get(id);
      this.db.siteSettings.set(id, {
        site_id: id,
        presentation: !existing || hasPresentation ? presentation : existing.presentation,
        clean_urls: !existing || hasClean ? clean : existing.clean_urls,
        spa_fallback: !existing || hasSpa ? spa : existing.spa_fallback,
        rewrites_json: !existing || hasRewrites ? rewrites
          : rewrites === null ? existing.rewrites_json : ` ${existing.rewrites_json?.trimStart() ?? '[]'}`,
        not_found_path: !existing || hasNotFound ? notFound : existing.not_found_path,
        keep_until: !existing || hasKeepUntil ? keepUntil : existing.keep_until,
        updated_at: new Date().toISOString(),
      });
      return;
    }

    if (sql.includes('INSERT INTO rate_limits')) {
      const [identifier, action] = this.args as [string, string];
      if (sql.includes('SELECT ?, ?')) {
        const recentAttempts = this.db.rateLimits.filter(
          record => record.identifier === identifier && record.action === action
        ).length;
        if (recentAttempts >= 10) {
          return { meta: { changes: 0 } };
        }
      }
      this.db.rateLimits.push({ identifier, action });
      return { meta: { changes: 1 } };
    }

    if (sql.includes('INSERT INTO site_access')) {
      const [siteId, mode, passwordHash, passwordSalt, allowedEmails] = this.args as [
        string,
        'link' | 'password' | 'email',
        string | null,
        string | null,
        string | null,
      ];
      const previous = this.db.siteAccess.get(siteId);
      this.db.siteAccess.set(siteId, {
        site_id: siteId,
        mode,
        password_hash: passwordHash,
        password_salt: passwordSalt,
        allowed_emails: allowedEmails,
        policy_version: previous ? previous.policy_version + 1 : 1,
        created_at: previous?.created_at || new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      return;
    }

    if (sql.includes('DELETE FROM access_codes')) {
      return;
    }

    if (sql.includes('INSERT INTO events')) {
      const [id, name, userId, siteId, uploadId, properties] = this.args as [
        string,
        string,
        string | null,
        string | null,
        string | null,
        string,
      ];
      this.db.events.push({
        id,
        name,
        user_id: userId,
        site_id: siteId,
        upload_id: uploadId,
        properties,
      });
      return;
    }

    if (sql.includes('UPDATE api_keys SET last_used_at')) {
      return;
    }

    if (sql.includes('INSERT INTO site_versions')) {
      if (sql.includes('COALESCE((SELECT MAX(number)')) {
        const [id, siteId, , rootPath, sizeBytes, fileCount, createdAt, createdBy, label] = this.args as [
          string, string, string, string, number, number, string, string | null, string | null,
        ];
        const maxNum = Array.from(this.db.siteVersions.values())
          .filter(v => v.site_id === siteId)
          .reduce((max, v) => Math.max(max, v.number), 0);
        this.db.siteVersions.set(id, {
          id,
          site_id: siteId,
          number: maxNum + 1,
          root_path: rootPath,
          size_bytes: sizeBytes,
          file_count: fileCount,
          created_at: createdAt,
          created_by: createdBy,
          label,
        });
      } else {
        const [id, siteId, rootPath, sizeBytes, fileCount, createdAt, createdBy, maybeLabel] = this.args as [
          string, string, string, number, number, string, string | null, string | null,
        ];
        const hasExisting = Array.from(this.db.siteVersions.values()).some(v => v.site_id === siteId);
        if (!hasExisting) {
          const label = sql.includes('NULL WHERE NOT EXISTS') ? null : (maybeLabel ?? null);
          this.db.siteVersions.set(id, {
            id,
            site_id: siteId,
            number: 1,
            root_path: rootPath,
            size_bytes: sizeBytes,
            file_count: fileCount,
            created_at: createdAt,
            created_by: createdBy,
            label,
          });
        }
      }
      return;
    }

    if (sql.includes('INSERT INTO site_version_files')) {
      const [versionId, siteId] = this.args as [string, string];
      if (sql.includes('EXISTS ( SELECT 1 FROM site_versions WHERE id = ? )') && !this.db.siteVersions.has(versionId)) {
        return;
      }
      for (const file of this.db.siteFiles.values()) {
        if (file.site_id === siteId) {
          this.db.siteVersionFiles.push({
            version_id: versionId,
            path: file.path,
            r2_key: file.r2_key,
            size_bytes: file.size_bytes,
            content_type: file.content_type,
          });
        }
      }
      return;
    }

    if (sql.includes('INSERT OR IGNORE INTO pending_r2_deletions') && sql.includes('FROM site_version_files svf JOIN site_versions sv')) {
      const [siteId] = this.args as [string];
      const versionIds = new Set(
        Array.from(this.db.siteVersions.values())
          .filter(v => v.site_id === siteId)
          .map(v => v.id),
      );
      const liveKeys = new Set(
        Array.from(this.db.siteFiles.values())
          .filter(f => f.site_id === siteId)
          .map(f => f.r2_key),
      );
      for (const f of this.db.siteVersionFiles) {
        if (versionIds.has(f.version_id) && !liveKeys.has(f.r2_key)) {
          this.db.pendingR2Deletions.add(f.r2_key);
        }
      }
      return;
    }

    if (sql.includes('INSERT OR IGNORE INTO pending_r2_deletions') && sql.includes('FROM site_version_files svf')) {
      const [siteId, keep] = this.args as [string, number];
      const prunableIds = new Set(
        Array.from(this.db.siteVersions.values())
          .filter(v => v.site_id === siteId)
          .sort((a, b) => b.number - a.number)
          .slice(keep)
          .map(v => v.id),
      );
      const liveKeys = new Set(
        Array.from(this.db.siteFiles.values()).filter(f => f.site_id === siteId).map(f => f.r2_key),
      );
      const keptVersionKeys = new Set(
        this.db.siteVersionFiles.filter(f => !prunableIds.has(f.version_id)).map(f => f.r2_key),
      );
      for (const f of this.db.siteVersionFiles) {
        if (prunableIds.has(f.version_id) && !liveKeys.has(f.r2_key) && !keptVersionKeys.has(f.r2_key)) {
          this.db.pendingR2Deletions.add(f.r2_key);
        }
      }
      return;
    }

    if (sql.includes('DELETE FROM site_version_files WHERE version_id IN ( SELECT id FROM site_versions WHERE site_id = ? )')) {
      const [siteId] = this.args as [string];
      const versionIds = new Set(
        Array.from(this.db.siteVersions.values())
          .filter(v => v.site_id === siteId)
          .map(v => v.id),
      );
      this.db.siteVersionFiles = this.db.siteVersionFiles.filter(f => !versionIds.has(f.version_id));
      return;
    }

    if (sql === 'DELETE FROM site_versions WHERE site_id = ?') {
      const [siteId] = this.args as [string];
      for (const v of Array.from(this.db.siteVersions.values())) {
        if (v.site_id === siteId) {
          this.db.siteVersions.delete(v.id);
        }
      }
      return;
    }

    if (sql.includes('DELETE FROM site_version_files WHERE version_id IN')) {
      const [siteId, keep] = this.args as [string, number];
      const prunableIds = new Set(
        Array.from(this.db.siteVersions.values())
          .filter(v => v.site_id === siteId)
          .sort((a, b) => b.number - a.number)
          .slice(keep)
          .map(v => v.id),
      );
      this.db.siteVersionFiles = this.db.siteVersionFiles.filter(f => !prunableIds.has(f.version_id));
      return;
    }

    if (sql.includes('DELETE FROM site_versions WHERE id IN')) {
      const [siteId, keep] = this.args as [string, number];
      const prunableIds = Array.from(this.db.siteVersions.values())
        .filter(v => v.site_id === siteId)
        .sort((a, b) => b.number - a.number)
        .slice(keep)
        .map(v => v.id);
      for (const id of prunableIds) {
        this.db.siteVersions.delete(id);
      }
      return;
    }

    if (sql.includes('DELETE FROM site_version_files WHERE version_id = ? AND r2_key IN')) {
      const [versionId, ...keys] = this.args as string[];
      const keySet = new Set(keys);
      this.db.siteVersionFiles = this.db.siteVersionFiles.filter(
        f => !(f.version_id === versionId && keySet.has(f.r2_key)),
      );
      return;
    }

    if (sql === 'DELETE FROM site_versions WHERE id = ?') {
      const [versionId] = this.args as [string];
      this.db.siteVersions.delete(versionId);
      return;
    }

    if (sql.includes('INSERT OR IGNORE INTO pending_r2_deletions') &&
        sql.includes('SELECT site_files.r2_key') &&
        sql.includes('site_files.path = ?')) {
      const [siteId, path, guardSiteId] = this.args as [string, string, string];
      const site = this.db.sites.get(guardSiteId);
      const file = this.db.siteFiles.get(`${siteId}:${path}`);
      if (site && site.deleted_at === null && site.published_at === null && file) {
        this.db.pendingR2Deletions.add(file.r2_key);
      }
      return;
    }

    if (sql.includes('INSERT OR IGNORE INTO pending_r2_deletions') && sql.includes('SELECT r2_key FROM site_files')) {
      const [siteId] = this.args as [string];
      for (const file of this.db.siteFiles.values()) {
        if (file.site_id === siteId) {
          this.db.pendingR2Deletions.add(file.r2_key);
        }
      }
      return;
    }

    if (sql.includes('INSERT OR IGNORE INTO pending_r2_deletions')) {
      const [key] = this.args as [string];
      const siteId = this.args[2] as string | undefined;
      const site = siteId ? this.db.sites.get(siteId) : null;
      if (key && (!sql.includes('published_at IS NULL') || (site && site.deleted_at === null && site.published_at === null))) {
        this.db.pendingR2Deletions.add(key);
      }
      return;
    }

    if (sql.includes('INSERT INTO sites')) {
      const [id, userId, name, rootPath, slug, uploadToken, expectedFileCount, expiresAt] = this.args as [
        string,
        string | null,
        string,
        string,
        string | null,
        string,
        number,
        string,
      ];
      if (this.db.rejectNextNamespaceClaim) {
        this.db.rejectNextNamespaceClaim = false;
        throw new Error('site_namespace_claim_conflict');
      }
      this.assertUniqueSlug(slug);
      this.db.sites.set(id, {
        id,
        user_id: userId,
        name,
        root_path: rootPath,
        slug,
        upload_token: uploadToken,
        size_bytes: 0,
        file_count: 0,
        expected_file_count: expectedFileCount,
        expires_at: expiresAt,
        published_at: null,
        created_at: new Date().toISOString(),
        deleted_at: null,
      });
      return;
    }

    if (sql.includes('INSERT OR REPLACE INTO site_files') && sql.includes('SELECT ?, path')) {
      const [targetId, draftId] = this.args as [string, string];
      for (const file of Array.from(this.db.siteFiles.values()).filter(f => f.site_id === draftId)) {
        this.db.siteFiles.set(`${targetId}:${file.path}`, {
          ...file,
          site_id: targetId,
        });
      }
      return;
    }

    if (sql.includes('INSERT OR REPLACE INTO site_files')) {
      const [siteId, path, contentType, sizeBytes, r2Key] = this.args as [string, string, string, number, string];
      const site = this.db.sites.get(siteId);
      if (sql.includes('WHERE EXISTS') && (!site || site.deleted_at !== null || site.published_at !== null)) {
        return;
      }
      this.db.siteFiles.set(`${siteId}:${path}`, {
        site_id: siteId,
        path,
        content_type: contentType,
        size_bytes: sizeBytes,
        r2_key: r2Key,
        created_at: new Date().toISOString(),
      });
      return;
    }

    if (sql.includes('UPDATE sites SET size_bytes =')) {
      const [siteId] = this.args as [string];
      const site = this.db.sites.get(siteId);
      if (!site ||
          (sql.includes('deleted_at IS NULL') && site.deleted_at !== null) ||
          (sql.includes('published_at IS NULL') && site.published_at !== null)) return;
      const files = Array.from(this.db.siteFiles.values()).filter(file => file.site_id === siteId);
      site.size_bytes = files.reduce((sum, file) => sum + file.size_bytes, 0);
      site.file_count = files.length;
      return;
    }

    if (sql.includes("UPDATE sites SET last_activity_at = datetime('now')")) {
      const [siteId] = this.args as [string];
      const site = this.db.sites.get(siteId);
      if (site && site.deleted_at === null && site.published_at === null) {
        site.last_activity_at = new Date().toISOString();
      }
      return;
    }

    if (sql.includes('UPDATE sites SET published_at = ?')) {
      const [publishedAt, siteId] = this.args as [string, string];
      const site = this.db.sites.get(siteId);
      if (site) {
        site.published_at = publishedAt;
        site.upload_token = null;
      }
      return;
    }

    if (sql.includes('UPDATE sites SET root_path = ?, slug = ?, expires_at = ?')) {
      const [rootPath, slug, expiresAt, siteId] = this.args as [string, string | null, string | null, string];
      const site = this.db.sites.get(siteId);
      if (site) {
        this.assertUniqueSlug(slug, siteId);
        site.root_path = rootPath;
        site.slug = slug;
        site.expires_at = expiresAt;
      }
      return;
    }

    if (sql === 'DELETE FROM site_files WHERE site_id = ?') {
      const [siteId] = this.args as [string];
      for (const file of Array.from(this.db.siteFiles.values())) {
        if (file.site_id === siteId) {
          this.db.siteFiles.delete(`${siteId}:${file.path}`);
        }
      }
      return;
    }

    if (sql === 'DELETE FROM site_files WHERE site_id = ? AND path = ?') {
      const [siteId, path] = this.args as [string, string];
      this.db.siteFiles.delete(`${siteId}:${path}`);
      return;
    }

    if (sql.includes('DELETE FROM site_files WHERE site_id = ? AND path NOT IN')) {
      const [targetId, draftId] = this.args as [string, string];
      const draftPaths = new Set(
        Array.from(this.db.siteFiles.values())
          .filter(file => file.site_id === draftId)
          .map(file => file.path)
      );
      for (const file of Array.from(this.db.siteFiles.values()).filter(f => f.site_id === targetId)) {
        if (!draftPaths.has(file.path)) {
          this.db.siteFiles.delete(`${targetId}:${file.path}`);
        }
      }
      return;
    }

    if (sql === 'UPDATE site_files SET site_id = ? WHERE site_id = ?') {
      const [targetId, draftId] = this.args as [string, string];
      for (const file of Array.from(this.db.siteFiles.values()).filter(f => f.site_id === draftId)) {
        this.db.siteFiles.delete(`${draftId}:${file.path}`);
        this.db.siteFiles.set(`${targetId}:${file.path}`, {
          ...file,
          site_id: targetId,
        });
      }
      return;
    }

    if (sql.includes('UPDATE sites SET name = ?, root_path = ?, slug = ?, size_bytes = ?')) {
      const [name, rootPath, slug, sizeBytes, fileCount, expectedFileCount, expiresAt, siteId] = this.args as [
        string,
        string,
        string | null,
        number,
        number,
        number,
        string | null,
        string,
      ];
      const site = this.db.sites.get(siteId);
      if (site) {
        this.assertUniqueSlug(slug, siteId);
        site.name = name;
        site.root_path = rootPath;
        site.slug = slug;
        site.size_bytes = sizeBytes;
        site.file_count = fileCount;
        site.expected_file_count = expectedFileCount;
        site.expires_at = expiresAt;
        site.upload_token = null;
      }
      return;
    }

    if (sql.includes('DELETE FROM pending_r2_deletions WHERE r2_key IN')) {
      for (const key of this.args as string[]) {
        this.db.pendingR2Deletions.delete(key);
      }
      return;
    }

    if (sql.includes('DELETE FROM pending_r2_deletions WHERE r2_key = ?')) {
      const [key] = this.args as [string];
      this.db.pendingR2Deletions.delete(key);
      return;
    }

    if (sql.includes('UPDATE sites SET upload_token = NULL, size_bytes = 0')) {
      const [siteId] = this.args as [string];
      const site = this.db.sites.get(siteId);
      if (site) {
        site.upload_token = null;
        site.size_bytes = 0;
        site.file_count = 0;
        site.deleted_at = new Date().toISOString();
      }
      return;
    }

    if (sql.includes('UPDATE sites SET deleted_at = datetime')) {
      const [siteId] = this.args as [string];
      const site = this.db.sites.get(siteId);
      if (site) site.deleted_at = new Date().toISOString();
      return;
    }

    if (sql.includes('DELETE FROM site_files WHERE site_id = ? AND r2_key IN')) {
      const [siteId, ...keys] = this.args as string[];
      for (const key of keys) {
        const file = Array.from(this.db.siteFiles.values()).find(f => f.site_id === siteId && f.r2_key === key);
        if (file) this.db.siteFiles.delete(`${siteId}:${file.path}`);
      }
      return;
    }

    throw new Error(`Unhandled run query: ${sql}`);
  }

  private assertUniqueSlug(slug: string | null, currentSiteId?: string): void {
    if (!slug) return;

    const idMatch = this.db.sites.get(slug);
    if (idMatch && idMatch.deleted_at === null) {
      throw new Error(`UNIQUE constraint failed: sites.slug conflicts with site id ${slug}`);
    }

    const slugMatch = Array.from(this.db.sites.values()).find(site =>
      site.slug === slug && site.deleted_at === null && site.id !== currentSiteId
    );
    if (slugMatch) {
      throw new Error(`UNIQUE constraint failed: sites.slug ${slug}`);
    }
  }
}

function normalizeSql(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim();
}
