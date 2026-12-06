import { describe, it, expect, beforeEach } from 'vitest';
import worker from '../src/index.js';
import { hashApiKey } from '../src/middleware/auth.js';
import type { Env, Tier } from '../src/types.js';
import { createSqliteD1 } from './helpers/sqlite-d1.js';

class FakeR2Bucket {
  objects = new Map<string, Uint8Array>();

  async put(key: string, value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob | null): Promise<void> {
    if (typeof value === 'string') {
      this.objects.set(key, new TextEncoder().encode(value));
    } else if (value instanceof Uint8Array) {
      this.objects.set(key, new Uint8Array(value));
    } else if (value instanceof ArrayBuffer) {
      this.objects.set(key, new Uint8Array(value));
    } else if (value && typeof (value as ReadableStream).getReader === 'function') {
      const reader = (value as ReadableStream<Uint8Array>).getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (true) {
        const { done, value: chunk } = await reader.read();
        if (done) break;
        if (chunk) {
          chunks.push(chunk);
          total += chunk.byteLength;
        }
      }
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      this.objects.set(key, merged);
    } else {
      this.objects.set(key, new Uint8Array());
    }
  }

  async get(key: string): Promise<{ body: ReadableStream<Uint8Array> } | null> {
    const data = this.objects.get(key);
    if (!data) return null;
    return {
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(data);
          controller.close();
        },
      }),
    };
  }

  async delete(keys: string | string[]): Promise<void> {
    const list = Array.isArray(keys) ? keys : [keys];
    for (const key of list) {
      this.objects.delete(key);
    }
  }
}

describe('collections routes and host gallery', () => {
  let env: Env;
  let sqlite: ReturnType<typeof createSqliteD1>['sqlite'];
  let bucket: FakeR2Bucket;
  let pending: Promise<unknown>[];
  let ctx: ExecutionContext;

  beforeEach(() => {
    const created = createSqliteD1();
    sqlite = created.sqlite;
    bucket = new FakeR2Bucket();
    pending = [];
    ctx = {
      waitUntil: (promise: Promise<unknown>) => {
        pending.push(promise);
      },
      passThroughOnException: () => {},
      props: {},
    } as unknown as ExecutionContext;
    env = {
      DB: created.d1,
      BUCKET: bucket as unknown as R2Bucket,
      BASE_URL: 'https://vanish.sh',
      SELF_HOSTED: 'false',
      DEFAULT_TIER: 'free',
      ACCESS_SESSION_SECRET: 'test-access-session-secret-with-32-chars-minimum',
    };
  });

  async function seedUser(id: string, tier: Tier, apiKey: string): Promise<void> {
    const hash = await hashApiKey(apiKey);
    sqlite.prepare(`
      INSERT INTO users (id, github_username, tier)
      VALUES (?, ?, ?)
    `).run(id, `${id}-user`, tier);
    sqlite.prepare(`
      INSERT INTO api_keys (key_hash, user_id, key_prefix, name, source)
      VALUES (?, ?, ?, 'test', 'manual')
    `).run(hash, id, apiKey.slice(0, 12));
  }

  async function fetchWorker(input: string, init?: RequestInit, customEnv = env): Promise<Response> {
    const url = input.startsWith('http') ? input : `https://vanish.sh${input}`;
    const response = await worker.fetch(new Request(url, init), customEnv, ctx);
    await Promise.all(pending.splice(0));
    return response;
  }

  async function publishSite(options: {
    apiKey?: string;
    name?: string;
    slug?: string;
    html?: string;
    presentation?: 'none' | 'mobile' | 'tablet' | 'desktop';
    days?: number;
    password?: string;
  } = {}): Promise<{ id: string; slug: string; url: string; expires: string | null }> {
    const html = options.html || '<!doctype html><html><body><h1>Demo</h1></body></html>';
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (options.apiKey) headers['Authorization'] = `Bearer ${options.apiKey}`;

    const createBody: Record<string, unknown> = {
      name: options.name || 'demo-site',
      rootPath: 'index.html',
      fileCount: 1,
      totalBytes: new TextEncoder().encode(html).byteLength,
    };
    if (options.slug) createBody.slug = options.slug;
    if (options.days) createBody.days = options.days;
    if (options.presentation) createBody.settings = { presentation: options.presentation };

    const createRes = await fetchWorker('/sites', {
      method: 'POST',
      headers,
      body: JSON.stringify(createBody),
    });
    expect(createRes.status).toBe(201);
    const draft = await createRes.json() as { id: string; token: string; slug: string; url: string; expires: string | null };

    const uploadHeaders: Record<string, string> = {
      'Content-Type': 'text/html',
      'Content-Length': String(new TextEncoder().encode(html).byteLength),
    };
    if (options.apiKey) {
      uploadHeaders['Authorization'] = `Bearer ${options.apiKey}`;
    } else {
      uploadHeaders['X-Site-Token'] = draft.token;
    }

    const putRes = await fetchWorker(`/sites/${draft.id}/files?path=index.html`, {
      method: 'PUT',
      headers: uploadHeaders,
      body: html,
    });
    expect(putRes.status).toBe(200);

    const publishHeaders: Record<string, string> = {};
    if (options.apiKey) {
      publishHeaders['Authorization'] = `Bearer ${options.apiKey}`;
    } else {
      publishHeaders['X-Site-Token'] = draft.token;
    }
    const publishInit: RequestInit = { method: 'POST', headers: publishHeaders };
    if (options.password) {
      publishHeaders['Content-Type'] = 'application/json';
      publishInit.body = JSON.stringify({ access: { mode: 'password', password: options.password } });
    }

    const pubRes = await fetchWorker(`/sites/${draft.id}/publish`, publishInit);
    expect(pubRes.status).toBe(200);
    return { id: draft.id, slug: draft.slug, url: draft.url, expires: draft.expires };
  }

  it('creates a collection with 3 sites, serves the gallery on subdomain host, reorders, relabels, adds and removes', async () => {
    const proKey = 'vnsh_pro_key_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    await seedUser('user-pro', 'pro', proKey);

    const siteA = await publishSite({ apiKey: proKey, name: 'Editorial', slug: 'dir-editorial', presentation: 'desktop', days: 10 });
    const siteB = await publishSite({ apiKey: proKey, name: 'Mobile First', slug: 'dir-mobile', presentation: 'mobile', days: 30 });
    const siteC = await publishSite({ apiKey: proKey, name: 'Tablet Flow', slug: 'dir-tablet', presentation: 'tablet', days: 20 });

    const createRes = await fetchWorker('/collections', {
      method: 'POST',
      headers: { Authorization: `Bearer ${proKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Directions FT',
        slug: 'directions-ft',
        sites: [
          { site: siteA.slug, label: 'Direction A — Editorial' },
          { site: siteB.id, label: 'Direction B — Mobile' },
          siteC.url,
        ],
      }),
    });

    expect(createRes.status).toBe(201);
    const created = await createRes.json() as {
      id: string;
      slug: string;
      title: string;
      url: string;
      expiresAt: string;
      expired: boolean;
      siteCount: number;
      liveSiteCount: number;
      sites: Array<{ siteId: string; label: string | null; position: number; presentation: string; url: string }>;
    };

    expect(created.slug).toBe('directions-ft');
    expect(created.url).toBe('https://directions-ft.vanish.sh/');
    expect(created.title).toBe('Directions FT');
    expect(created.siteCount).toBe(3);
    expect(created.liveSiteCount).toBe(3);
    expect(created.expired).toBe(false);
    // Collection expires when its last site (siteB, 30 days) expires.
    expect(created.expiresAt).toBe(siteB.expires);
    expect(created.sites.map(s => [s.siteId, s.position, s.label, s.presentation])).toEqual([
      [siteA.id, 0, 'Direction A — Editorial', 'desktop'],
      [siteB.id, 1, 'Direction B — Mobile', 'mobile'],
      [siteC.id, 2, null, 'tablet'],
    ]);

    // GET /collections lists it.
    const listRes = await fetchWorker('/collections', {
      headers: { Authorization: `Bearer ${proKey}` },
    });
    expect(listRes.status).toBe(200);
    const listJson = await listRes.json() as { collections: Array<{ id: string }> };
    expect(listJson.collections.map(c => c.id)).toEqual([created.id]);

    // GET /collections/:slug returns it.
    const getRes = await fetchWorker('/collections/directions-ft', {
      headers: { Authorization: `Bearer ${proKey}` },
    });
    expect(getRes.status).toBe(200);
    expect((await getRes.json() as { id: string }).id).toBe(created.id);

    // Public host middleware serves the gallery page.
    const pageRes = await fetchWorker('https://directions-ft.vanish.sh/', {
      headers: { Host: 'directions-ft.vanish.sh' },
    });
    expect(pageRes.status).toBe(200);
    expect(pageRes.headers.get('Content-Type')).toContain('text/html');
    expect(pageRes.headers.get('X-Robots-Tag')).toBe('noindex, nofollow, noarchive');
    const html = await pageRes.text();
    expect(html).toContain('<meta name="robots" content="noindex, nofollow, noarchive">');
    expect(html).toContain('Directions FT');
    expect(html).toContain('Direction A — Editorial');
    expect(html).toContain('https://dir-editorial.vanish.sh/?vanish-raw=1');
    expect(html).toContain('https://dir-mobile.vanish.sh/?vanish-raw=1');
    expect(html).toContain('https://dir-tablet.vanish.sh/?vanish-raw=1');
    expect(html).toContain('loading="lazy"');
    expect(html).toContain('data-device="mobile"');
    expect(html).toContain('data-device="tablet"');
    // No third-party scripts
    expect(html).not.toMatch(/<script[^>]+src=/i);

    // Non-root path on collection host returns 404 (never leaks landing/dashboard).
    const subPathRes = await fetchWorker('https://directions-ft.vanish.sh/dashboard', {
      headers: { Host: 'directions-ft.vanish.sh' },
    });
    expect(subPathRes.status).toBe(404);

    // HEAD on collection host returns 200 with noindex headers and empty body.
    const headRes = await fetchWorker('https://directions-ft.vanish.sh/', {
      method: 'HEAD',
      headers: { Host: 'directions-ft.vanish.sh' },
    });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get('X-Robots-Tag')).toBe('noindex, nofollow, noarchive');
    expect(await headRes.text()).toBe('');

    // Reorder + relabel via PATCH
    const patchRes = await fetchWorker(`/collections/${created.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${proKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reorder: [siteC.slug, siteA.id, siteB.slug],
        labels: { [siteC.slug]: 'Direction C — Tablet' },
      }),
    });
    expect(patchRes.status).toBe(200);
    const patched = await patchRes.json() as typeof created;
    expect(patched.sites.map(s => [s.siteId, s.position, s.label])).toEqual([
      [siteC.id, 0, 'Direction C — Tablet'],
      [siteA.id, 1, 'Direction A — Editorial'],
      [siteB.id, 2, 'Direction B — Mobile'],
    ]);

    // Remove a site via PATCH
    const rmRes = await fetchWorker(`/collections/${created.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${proKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ remove: [siteA.slug] }),
    });
    expect(rmRes.status).toBe(200);
    const afterRm = await rmRes.json() as typeof created;
    expect(afterRm.sites.map(s => [s.siteId, s.position])).toEqual([
      [siteC.id, 0],
      [siteB.id, 1],
    ]);

    // Add a site back via PATCH
    const addRes = await fetchWorker(`/collections/${created.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${proKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ add: [{ site: siteA.id, label: 'Re-added A' }] }),
    });
    expect(addRes.status).toBe(200);
    const afterAdd = await addRes.json() as typeof created;
    expect(afterAdd.sites.map(s => [s.siteId, s.position, s.label])).toEqual([
      [siteC.id, 0, 'Direction C — Tablet'],
      [siteB.id, 1, 'Direction B — Mobile'],
      [siteA.id, 2, 'Re-added A'],
    ]);

    // Duplicate add is rejected with 409
    const dupAdd = await fetchWorker(`/collections/${created.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${proKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ add: [siteA.id] }),
    });
    expect(dupAdd.status).toBe(409);
    expect(await dupAdd.json()).toMatchObject({ code: 'site_already_in_collection' });
  });

  it('refuses unauthenticated callers, foreign sites, anonymous sites, and unauthorized mutations', async () => {
    const ownerKey = 'vnsh_owner_key_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const otherKey = 'vnsh_other_key_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    await seedUser('user-owner', 'free', ownerKey);
    await seedUser('user-other', 'free', otherKey);

    const ownerSite = await publishSite({ apiKey: ownerKey, name: 'Owner Site' });
    const otherSite = await publishSite({ apiKey: otherKey, name: 'Other Site' });
    const anonSite = await publishSite({ name: 'Anon Site' });

    // Unauthenticated POST refused
    const unauth = await fetchWorker('/collections', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'No Auth', sites: [ownerSite.id] }),
    });
    expect(unauth.status).toBe(401);
    expect(await unauth.json()).toMatchObject({ code: 'auth_required' });

    // Foreign site refused on create
    const foreignCreate = await fetchWorker('/collections', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Sneaky', sites: [ownerSite.id, otherSite.id] }),
    });
    expect(foreignCreate.status).toBe(403);
    expect(await foreignCreate.json()).toMatchObject({ code: 'site_not_owned' });

    // Anonymous site refused on create
    const anonCreate = await fetchWorker('/collections', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Anon', sites: [anonSite.id] }),
    });
    expect(anonCreate.status).toBe(403);
    expect(await anonCreate.json()).toMatchObject({ code: 'site_not_owned' });

    // Owner creates valid collection
    const createdRes = await fetchWorker('/collections', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Mine', sites: [ownerSite.id] }),
    });
    expect(createdRes.status).toBe(201);
    const created = await createdRes.json() as { id: string };

    // Foreign site refused on PATCH add
    const foreignAdd = await fetchWorker(`/collections/${created.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${ownerKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ add: [otherSite.id] }),
    });
    expect(foreignAdd.status).toBe(403);
    expect(await foreignAdd.json()).toMatchObject({ code: 'site_not_owned' });

    // Foreign user cannot read, patch, or delete owner's collection
    expect((await fetchWorker(`/collections/${created.id}`, { headers: { Authorization: `Bearer ${otherKey}` } })).status).toBe(403);
    expect((await fetchWorker(`/collections/${created.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${otherKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Hijacked' }),
    })).status).toBe(403);
    expect((await fetchWorker(`/collections/${created.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${otherKey}` },
    })).status).toBe(403);
  });

  it('enforces shared slug namespace across sites and collections, tier gating, and slug release on delete', async () => {
    const freeKey = 'vnsh_free_key_ccccccccccccccccccccccccccccccccccccc';
    const proKey = 'vnsh_pro_key_dddddddddddddddddddddddddddddddddddddd';
    await seedUser('user-free', 'free', freeKey);
    await seedUser('user-pro', 'pro', proKey);

    const proSite = await publishSite({ apiKey: proKey, slug: 'taken-by-site', name: 'Existing Site' });

    // Free user cannot use custom slug
    const freeSlug = await fetchWorker('/collections', {
      method: 'POST',
      headers: { Authorization: `Bearer ${freeKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Free', slug: 'my-custom' }),
    });
    expect(freeSlug.status).toBe(403);
    expect(await freeSlug.json()).toMatchObject({ code: 'custom_slug_requires_pro' });

    // Collection slug colliding with a site slug is refused
    const collideSite = await fetchWorker('/collections', {
      method: 'POST',
      headers: { Authorization: `Bearer ${proKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Collision', slug: 'taken-by-site', sites: [proSite.id] }),
    });
    expect(collideSite.status).toBe(409);
    expect(await collideSite.json()).toMatchObject({ code: 'slug_already_taken' });

    // Create collection with custom slug
    const colRes = await fetchWorker('/collections', {
      method: 'POST',
      headers: { Authorization: `Bearer ${proKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Gallery', slug: 'taken-by-collection', sites: [proSite.id] }),
    });
    expect(colRes.status).toBe(201);
    const col = await colRes.json() as { id: string };

    // Site slug colliding with an active collection slug is refused
    const siteCollide = await fetchWorker('/sites', {
      method: 'POST',
      headers: { Authorization: `Bearer ${proKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Collide',
        rootPath: 'index.html',
        fileCount: 1,
        totalBytes: 20,
        slug: 'taken-by-collection',
      }),
    });
    expect(siteCollide.status).toBe(409);

    // Deleting the collection frees the slug and makes host return 404
    const delRes = await fetchWorker(`/collections/${col.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${proKey}` },
    });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ ok: true, id: col.id });

    const goneRes = await fetchWorker('https://taken-by-collection.vanish.sh/', {
      headers: { Host: 'taken-by-collection.vanish.sh' },
    });
    expect(goneRes.status).toBe(404);

    // Now a site can claim the freed slug
    const reclaimSite = await fetchWorker('/sites', {
      method: 'POST',
      headers: { Authorization: `Bearer ${proKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Reclaimed',
        rootPath: 'index.html',
        fileCount: 1,
        totalBytes: 20,
        slug: 'taken-by-collection',
      }),
    });
    expect(reclaimSite.status).toBe(201);
  });

  it('shows expired member card while others are live, and expires the whole collection (410) when the last site expires', async () => {
    const proKey = 'vnsh_pro_key_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
    await seedUser('user-exp', 'pro', proKey);

    const siteLive = await publishSite({ apiKey: proKey, slug: 'exp-live', name: 'Live Dir' });
    const siteOld = await publishSite({ apiKey: proKey, slug: 'exp-old', name: 'Old Dir' });

    const colRes = await fetchWorker('/collections', {
      method: 'POST',
      headers: { Authorization: `Bearer ${proKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Mixed Expiry',
        slug: 'mixed-expiry',
        sites: [
          { site: siteLive.id, label: 'Still Alive' },
          { site: siteOld.id, label: 'Expired Direction' },
        ],
      }),
    });
    expect(colRes.status).toBe(201);
    const col = await colRes.json() as { id: string };

    // Expire siteOld in DB
    sqlite.prepare(`UPDATE sites SET expires_at = ? WHERE id = ?`)
      .run('2020-01-01T00:00:00.000Z', siteOld.id);

    // Collection is still live (1 live, 1 expired)
    const getPartial = await fetchWorker(`/collections/${col.id}`, {
      headers: { Authorization: `Bearer ${proKey}` },
    });
    expect(getPartial.status).toBe(200);
    const partialJson = await getPartial.json() as {
      expired: boolean;
      liveSiteCount: number;
      sites: Array<{ siteId: string; expired: boolean }>;
    };
    expect(partialJson.expired).toBe(false);
    expect(partialJson.liveSiteCount).toBe(1);
    expect(partialJson.sites).toMatchObject([
      { siteId: siteLive.id, expired: false },
      { siteId: siteOld.id, expired: true },
    ]);

    // Gallery renders expired card for siteOld and live iframe for siteLive
    const partialHtmlRes = await fetchWorker('https://mixed-expiry.vanish.sh/', {
      headers: { Host: 'mixed-expiry.vanish.sh' },
    });
    expect(partialHtmlRes.status).toBe(200);
    const partialHtml = await partialHtmlRes.text();
    expect(partialHtml).toContain('card-expired');
    expect(partialHtml).toContain('Expired Direction');
    expect(partialHtml).toContain('This site is no longer available');
    expect(partialHtml).toContain('https://exp-live.vanish.sh/?vanish-raw=1');
    expect(partialHtml).not.toContain('src="https://exp-old.vanish.sh/?vanish-raw=1"');

    // Now expire the last live site
    sqlite.prepare(`UPDATE sites SET expires_at = ? WHERE id = ?`)
      .run('2020-01-02T00:00:00.000Z', siteLive.id);

    // Active listing omits expired collection, ?active=false includes it
    const activeList = await fetchWorker('/collections', { headers: { Authorization: `Bearer ${proKey}` } });
    expect((await activeList.json() as { collections: unknown[] }).collections).toHaveLength(0);

    const allList = await fetchWorker('/collections?active=false', { headers: { Authorization: `Bearer ${proKey}` } });
    const allJson = await allList.json() as { collections: Array<{ id: string; expired: boolean }> };
    expect(allJson.collections).toMatchObject([{ id: col.id, expired: true }]);

    // Public gallery returns 410 Gone
    const goneRes = await fetchWorker('https://mixed-expiry.vanish.sh/', {
      headers: { Host: 'mixed-expiry.vanish.sh' },
    });
    expect(goneRes.status).toBe(410);
    expect(goneRes.headers.get('X-Robots-Tag')).toBe('noindex, nofollow, noarchive');
    expect(await goneRes.text()).toContain('This collection has expired');
  });

  it('renders locked state for password-protected member sites and escapes HTML safely', async () => {
    const proKey = 'vnsh_pro_key_ffffffffffffffffffffffffffffffffffffff';
    await seedUser('user-lock', 'pro', proKey);

    const openSite = await publishSite({ apiKey: proKey, slug: 'open-dir', name: 'Open' });
    const lockedSite = await publishSite({
      apiKey: proKey,
      slug: 'locked-dir',
      name: 'Secret',
      password: 'super-secret-password',
    });

    const colRes = await fetchWorker('/collections', {
      method: 'POST',
      headers: { Authorization: `Bearer ${proKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Review <script>alert(1)</script>',
        slug: 'locked-review',
        sites: [
          { site: openSite.id, label: '<b>Public</b>' },
          { site: lockedSite.id, label: 'Protected Direction' },
        ],
      }),
    });
    expect(colRes.status).toBe(201);

    const pageRes = await fetchWorker('https://locked-review.vanish.sh/', {
      headers: { Host: 'locked-review.vanish.sh' },
    });
    expect(pageRes.status).toBe(200);
    const html = await pageRes.text();
    expect(html).toContain('card-locked');
    expect(html).toContain('Password protected');
    expect(html).toContain('Unlock &amp; open');
    expect(html).toContain('href="https://locked-dir.vanish.sh/"');
    expect(html).not.toContain('src="https://locked-dir.vanish.sh/?vanish-raw=1"');
    // XSS safely escaped
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('&lt;b&gt;Public&lt;/b&gt;');
  });

  it('renders empty state for empty collection and resolves via /s/<slug>/ on localhost', async () => {
    const localEnv: Env = { ...env, BASE_URL: 'http://localhost:8787' };
    const freeKey = 'vnsh_free_key_ggggggggggggggggggggggggggggggggggggg';
    await seedUser('user-local', 'free', freeKey);

    const createRes = await fetchWorker('http://localhost:8787/collections', {
      method: 'POST',
      headers: { Authorization: `Bearer ${freeKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Empty Board' }),
    }, localEnv);
    expect(createRes.status).toBe(201);
    const col = await createRes.json() as { slug: string; url: string; siteCount: number; expired: boolean };
    expect(col.url).toBe(`http://localhost:8787/s/${col.slug}/`);
    expect(col.siteCount).toBe(0);
    expect(col.expired).toBe(false);

    const pageRes = await fetchWorker(col.url, undefined, localEnv);
    expect(pageRes.status).toBe(200);
    const html = await pageRes.text();
    expect(html).toContain('Empty Board');
    expect(html).toContain('No sites in this collection yet');

    const missingRes = await fetchWorker('http://localhost:8787/s/does-not-exist/', undefined, localEnv);
    expect(missingRes.status).toBe(404);
  });
});
