import type { DatabaseSync } from 'node:sqlite';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { clearSiteCache, siteRevocationKey } from '../src/lib/site-cache.js';
import worker from '../src/index.js';
import { hashApiKey } from '../src/middleware/auth.js';
import type { Env, Tier } from '../src/types.js';
import { createSqliteD1 } from './helpers/sqlite-d1.js';

type StatementHook = (sql: string) => void;

describe('site routes', () => {
  let env: Env;
  let sqlite: DatabaseSync;
  let bucket: FakeBucket;
  let beforeStatement: StatementHook | undefined;

  beforeEach(() => {
    // Fixtures reuse identifiers across tests; start each one with an empty site cache.
    clearSiteCache();
    const db = createSqliteD1();
    sqlite = db.sqlite;
    beforeStatement = undefined;
    bucket = new FakeBucket();
    env = {
      DB: withStatementHook(db.d1, sql => beforeStatement?.(sql)),
      BUCKET: bucket as unknown as R2Bucket,
      BASE_URL: 'http://localhost:8787',
      SELF_HOSTED: 'false',
      DEFAULT_TIER: 'free',
    };
  });

  function siteRow(id: string) {
    return sqlite.prepare('SELECT * FROM sites WHERE id = ?').get(id) as
      | { size_bytes: number; deleted_at: string | null; published_at: string | null }
      | undefined;
  }

  function siteFileKey(siteId: string, path: string): string | undefined {
    const row = sqlite.prepare('SELECT r2_key FROM site_files WHERE site_id = ? AND path = ?').get(siteId, path) as
      | { r2_key: string }
      | undefined;
    return row?.r2_key;
  }

  function countRows(table: 'site_files' | 'pending_r2_deletions' | 'rate_limits'): number {
    return Number((sqlite.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count);
  }

  function hasPendingR2Deletion(r2Key: string): boolean {
    return sqlite.prepare('SELECT 1 FROM pending_r2_deletions WHERE r2_key = ?').get(r2Key) !== undefined;
  }

  function events() {
    return sqlite.prepare('SELECT id, name, user_id, site_id, upload_id, properties FROM events ORDER BY rowid').all() as Array<{
      id: string;
      name: string;
      user_id: string | null;
      site_id: string | null;
      upload_id: string | null;
      properties: string;
    }>;
  }

  function reserveNamespace(slug: string) {
    const ownerId = `namespace-owner-${slug}`;
    sqlite.prepare('INSERT OR IGNORE INTO users (id, github_username, tier) VALUES (?, ?, ?)').run(ownerId, ownerId, 'pro');
    sqlite.prepare('INSERT INTO domain_reservations (hostname, slug, user_id) VALUES (?, ?, ?)')
      .run(`${slug}.vanish.sh`, slug, ownerId);
  }

  function addUser(id: string, tier: Tier): Promise<string> {
    return insertUser(sqlite, id, tier);
  }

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
      sqlite.prepare("UPDATE sites SET deleted_at = datetime('now') WHERE id = ?").run(draft.id);
    };

    const response = await request(env, `/sites/${draft.id}/files?path=index.html`, {
      method: 'PUT',
      headers: { 'X-Site-Token': draft.token, 'Content-Type': 'text/html' },
      body: '<h1>late</h1>',
    });

    expect(response.status).toBe(410);
    expect(bucket.objects.size).toBe(0);
    expect(countRows('site_files')).toBe(0);
  });

  it('keeps published content and quota metadata stable when an overwrite loses the publish race', async () => {
    const draft = await createSite(env, {
      rootPath: 'index.html',
      fileCount: 1,
      totalBytes: 32,
    });
    await uploadSiteFile(env, draft.id, draft.token, 'index.html', '<h1>stable</h1>');
    const originalSize = siteRow(draft.id)!.size_bytes;
    bucket.afterPut = () => {
      sqlite.prepare("UPDATE sites SET published_at = datetime('now'), upload_token = NULL WHERE id = ?").run(draft.id);
    };

    const response = await request(env, `/sites/${draft.id}/files?path=index.html`, {
      method: 'PUT',
      headers: { 'X-Site-Token': draft.token, 'Content-Type': 'text/html' },
      body: '<h1>late overwrite</h1>',
    });

    expect(response.status).toBe(409);
    expect(siteRow(draft.id)!.size_bytes).toBe(originalSize);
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
    const displacedKey = siteFileKey(draft.id, 'index.html')!;

    releaseSlowPut();
    expect((await slowUpload).status).toBe(200);
    const activeKey = siteFileKey(draft.id, 'index.html')!;

    expect(activeKey).not.toBe(displacedKey);
    expect(hasPendingR2Deletion(displacedKey)).toBe(true);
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
    expect(siteRow(draft.id)?.deleted_at).not.toBeNull();
    expect(bucket.objects.size).toBe(0);
  });

  it('lets an authenticated owner replace a published site at the same URL', async () => {
    env.ACCESS_SESSION_SECRET = 'test-access-secret-with-enough-entropy';
    const key = await addUser('user1', 'free');
    const draft = await createSite(env, {
      rootPath: 'index.html',
      fileCount: 2,
      totalBytes: 48,
    }, key);
    await uploadSiteFile(env, draft.id, draft.token, 'index.html', '<h1>old</h1>', key);
    await uploadSiteFile(env, draft.id, draft.token, 'old.js', 'old', key);
    const insertLegacyFile = sqlite.prepare(`
      INSERT INTO site_files (site_id, path, content_type, size_bytes, r2_key)
      VALUES (?, ?, 'text/plain', 1, ?)
    `);
    for (let index = 0; index < 1001; index++) {
      const path = `legacy/file-${index}.txt`;
      const r2Key = `sites/${draft.id}/${path}`;
      insertLegacyFile.run(draft.id, path, r2Key);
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
    expect(await gatedRoot.text()).toContain('<title>Protected page</title>');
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
    expect(countRows('pending_r2_deletions')).toBe(0);

    const remove = await request(env, `/sites/${draft.id}`, {
      method: 'DELETE',
      headers: authHeaders(key),
    });
    expect(remove.status).toBe(200);
    // Only the cache revocation marker written by the access change remains.
    expect([...bucket.objects.keys()]).toEqual([siteRevocationKey(draft.id)]);
  });

  it('records privacy-light publish start events without paths or tokens', async () => {
    env.PRODUCT_EVENTS = 'true';
    const draft = await createSite(env, {
      rootPath: 'index.html',
      fileCount: 1,
      totalBytes: 12,
    });

    const recorded = events();
    expect(recorded.map(event => event.name)).toEqual(['site_publish_started']);
    expect(recorded[0].site_id).toBe(draft.id);
    expect(recorded[0].properties).not.toContain('index.html');
    expect(recorded[0].properties).not.toContain('rootPath');
    expect(recorded[0].properties).not.toContain('token');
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

    const recorded = events();
    expect(recorded.map(event => event.name)).toEqual([
      'site_publish_succeeded',
      'site_first_served',
    ]);
    for (const event of recorded) {
      expect(event.site_id).toBe(draft.id);
      expect(event.properties).not.toContain('index.html');
      expect(event.properties).not.toContain('rootPath');
      expect(event.properties).not.toContain('token');
    }
  });

  it('records update usage for replacement publishes', async () => {
    env.PRODUCT_EVENTS = 'true';
    const key = await addUser('user1', 'free');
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
    expect(events().map(event => event.name)).toContain('site_update_used');
  });

  it('keeps failed old object deletes retryable after version pruning on replacement publish', async () => {
    const key = await addUser('user1', 'free');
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
    expect(hasPendingR2Deletion(oldKey)).toBe(true);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Failed to delete 1 pending R2 object'), expect.any(Error));
    errorSpy.mockRestore();
  });

  it('rejects replacement updates from users outside the owning org', async () => {
    const ownerKey = await addUser('owner', 'free');
    const otherKey = await addUser('other', 'free');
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

    expect(response.status).toBe(404);
  });

  it('keeps custom slug and retention changes pro-only for updates', async () => {
    const key = await addUser('user1', 'free');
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
    const key = await addUser('user1', 'pro');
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
    const key = await addUser('user1', 'pro');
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
    reserveNamespace('studio');
    const key = await addUser('user1', 'pro');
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
    const key = await addUser('user1', 'pro');
    // Simulate a namespace claim that commits after the slug preflight read
    // but before the site INSERT: the real schema trigger must reject it.
    beforeStatement = sql => {
      if (!/INSERT INTO sites\b/.test(sql)) return;
      beforeStatement = undefined;
      reserveNamespace('studio');
    };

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
    const key = await addUser('user1', 'free');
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
    const key = await addUser('user1', 'free');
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
    expect(gate.status).toBe(401);
    expect(gate.headers.get('Cache-Control')).toBe('private, no-store');
    expect(gate.headers.get('X-Vanish-Access')).toBe('required');
    const gateHtml = await gate.text();
    expect(gateHtml).toContain('<title>Protected page</title>');
    expect(gateHtml).toContain(`value="/s/${draft.id}/asset.js"`);

    const rateLimitCountBeforeOversizedPassword = countRows('rate_limits');
    const invalidTypes = await request(env, '/.vanish/access', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ site: draft.id, password: 12345678, return: [] }),
    });
    expect(invalidTypes.status).toBe(400);
    expect(await invalidTypes.json()).toMatchObject({ code: 'invalid_request' });
    expect(countRows('rate_limits')).toBe(rateLimitCountBeforeOversizedPassword);

    const oversized = await request(env, '/.vanish/access', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ site: draft.id, password: 'x'.repeat(129), return: '/' }),
    });
    expect(oversized.status).toBe(400);
    expect(await oversized.json()).toMatchObject({ code: 'invalid_password' });
    expect(countRows('rate_limits')).toBe(rateLimitCountBeforeOversizedPassword);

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
    const passwordAttempts = () => sqlite.prepare(
      'SELECT identifier, action FROM rate_limits WHERE action = ? ORDER BY id'
    ).all(`site-password:${draft.id}`) as Array<{ identifier: string; action: string }>;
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
      sqlite.prepare('INSERT INTO rate_limits (identifier, action) VALUES (?, ?)')
        .run(reservedAttempt.identifier, reservedAttempt.action);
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
    expect((sqlite.prepare('SELECT policy_version FROM site_access WHERE site_id = ?').get(draft.id) as
      | { policy_version: number }
      | undefined)?.policy_version).toBe(4);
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

async function insertUser(sqlite: DatabaseSync, id: string, tier: Tier): Promise<string> {
  const apiKey = `vnsh_${id}`;
  const keyHash = await hashApiKey(apiKey);
  sqlite.prepare('INSERT INTO users (id, github_username, tier) VALUES (?, ?, ?)').run(id, id, tier);
  sqlite.prepare(`
    INSERT INTO api_keys (key_hash, user_id, key_prefix, name, source)
    VALUES (?, ?, ?, 'default', 'manual')
  `).run(keyHash, id, apiKey.slice(0, 12));
  return apiKey;
}

/**
 * Wraps a D1 database so a test hook runs right before each statement executes
 * (first/all/run, including statements executed through batch). Used to
 * simulate concurrent writers committing between a route's reads and writes.
 */
function withStatementHook(d1: D1Database, hook: StatementHook): D1Database {
  return {
    prepare(sql: string) {
      const statement = d1.prepare(sql) as unknown as Record<'first' | 'all' | 'run', (...args: unknown[]) => unknown>;
      for (const method of ['first', 'all', 'run'] as const) {
        const original = statement[method].bind(statement);
        statement[method] = (...args: unknown[]) => {
          hook(sql);
          return original(...args);
        };
      }
      return statement;
    },
    batch: (statements: D1PreparedStatement[]) => d1.batch(statements),
    exec: (sql: string) => d1.exec(sql),
  } as unknown as D1Database;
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
