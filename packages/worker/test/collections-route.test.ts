import { describe, it, expect, beforeEach, vi } from 'vitest';
import worker from '../src/index.js';
import { hashApiKey } from '../src/middleware/auth.js';
import { handleCleanup } from '../src/cron/cleanup.js';
import {
  MAX_COLLECTION_SITES,
  buildGuardedCollectionInsertStatements,
  maxCollectionsForTier,
} from '../src/lib/collections.js';
import {
  checkSlugAvailability,
  isSlugClaimConflictError,
  type SlugTombstoneChecker,
} from '../src/lib/slug-namespace.js';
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

  async function seedUser(id: string, tier: Tier, apiKey: string, orgId?: string): Promise<void> {
    const hash = await hashApiKey(apiKey);
    const userTier = tier === 'unlimited' ? 'pro' : tier;
    sqlite.prepare(`
      INSERT INTO users (id, github_username, tier)
      VALUES (?, ?, ?)
    `).run(id, `${id}-user`, userTier);
    if (tier === 'unlimited') {
      sqlite.prepare(`UPDATE orgs SET plan = 'unlimited' WHERE id = ?`).run(`porg_${id}`);
    }
    sqlite.prepare(`
      INSERT INTO api_keys (key_hash, user_id, org_id, key_prefix, name, source)
      VALUES (?, ?, ?, ?, 'test', 'manual')
    `).run(hash, id, orgId ?? `porg_${id}`, apiKey.slice(0, 12));
  }

  async function seedOrg(id: string, slug: string, name: string, plan: 'free' | 'pro' | 'unlimited'): Promise<void> {
    sqlite.prepare(`
      INSERT INTO orgs (id, slug, name, plan, personal)
      VALUES (?, ?, ?, ?, 0)
    `).run(id, slug, name, plan);
  }

  async function addOrgMember(orgId: string, userId: string, role: 'owner' | 'admin' | 'member'): Promise<void> {
    sqlite.prepare(`
      INSERT INTO org_members (org_id, user_id, role)
      VALUES (?, ?, ?)
    `).run(orgId, userId, role);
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
      body: JSON.stringify({ add: [{ site: siteA.slug, label: 'Re-added A' }] }),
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
      body: JSON.stringify({ title: 'Sneaky', sites: [ownerSite.id, otherSite.slug] }),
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
      body: JSON.stringify({ add: [otherSite.slug] }),
    });
    expect(foreignAdd.status).toBe(403);
    expect(await foreignAdd.json()).toMatchObject({ code: 'site_not_owned' });

    for (const [path, method, body] of [
      ['/collections', 'POST', { title: 'Missing site', sites: ['missing-site'] }],
      [`/collections/${created.id}`, 'PATCH', { add: ['missing-site'] }],
    ] as const) {
      const missing = await fetchWorker(path, {
        method,
        headers: { Authorization: `Bearer ${ownerKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(missing.status).toBe(404);
      expect(await missing.json()).toMatchObject({ code: 'site_not_found', message: 'Site not found: missing-site' });
    }

    // Foreign user (outsider in another org) gets 404 (matching routes/sites.ts on main)
    expect((await fetchWorker(`/collections/${created.id}`, { headers: { Authorization: `Bearer ${otherKey}` } })).status).toBe(404);
    expect((await fetchWorker(`/collections/${created.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${otherKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Hijacked' }),
    })).status).toBe(404);
    expect((await fetchWorker(`/collections/${created.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${otherKey}` },
    })).status).toBe(404);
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

  it('enforces one shared namespace across collections, sites, reservations, child labels, and reserved words in both orders', async () => {
    const userMKey = 'vnsh_pro_m_11111111111111111111111111111111111111';
    const userAKey = 'vnsh_pro_a_22222222222222222222222222222222222222';
    await seedUser('user-m', 'pro', userMKey);
    await seedUser('user-a', 'pro', userAKey);

    const envWithDomains: Env = {
      ...env,
      CLOUDFLARE_API_TOKEN: 'cf-token',
      CLOUDFLARE_ZONE_ID: 'cf-zone',
      CUSTOM_DOMAIN_FALLBACK_HOST: 'fallback.vanish.sh',
    };

    // Direction 1: collection 'studio' first -> domain reservation 'studio' refused (reproduces review HIGH bug)
    const colStudio = await fetchWorker('/collections', {
      method: 'POST',
      headers: { Authorization: `Bearer ${userMKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'M Gallery', slug: 'studio' }),
    }, envWithDomains);
    expect(colStudio.status).toBe(201);

    const resOnCol = await fetchWorker('/domains/reservation', {
      method: 'POST',
      headers: { Authorization: `Bearer ${userAKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug: 'studio' }),
    }, envWithDomains);
    expect(resOnCol.status).toBe(409);
    expect(await resOnCol.json()).toMatchObject({ code: 'namespace_already_exists' });

    // Direction 2: domain reservation 'agency' first -> collection 'agency' refused
    const resAgency = await fetchWorker('/domains/reservation', {
      method: 'POST',
      headers: { Authorization: `Bearer ${userAKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug: 'agency' }),
    }, envWithDomains);
    expect(resAgency.status).toBe(201);

    const colOnRes = await fetchWorker('/collections', {
      method: 'POST',
      headers: { Authorization: `Bearer ${userMKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Overlap', slug: 'agency' }),
    }, envWithDomains);
    expect(colOnRes.status).toBe(409);
    expect(await colOnRes.json()).toMatchObject({ code: 'slug_already_taken' });

    // Direction 3: reserved words rejected across collections, sites, reservations, and child domain labels
    for (const word of ['api', 'collections', 'www', 'dashboard']) {
      const colReserved = await fetchWorker('/collections', {
        method: 'POST',
        headers: { Authorization: `Bearer ${userMKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Reserved', slug: word }),
      }, envWithDomains);
      expect(colReserved.status).toBe(400);
      expect(await colReserved.json()).toMatchObject({ code: 'invalid_slug' });

      const resReserved = await fetchWorker('/domains/reservation', {
        method: 'POST',
        headers: { Authorization: `Bearer ${userMKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ slug: word }),
      }, envWithDomains);
      expect(resReserved.status).toBe(400);
      expect(await resReserved.json()).toMatchObject({ code: 'invalid_namespace' });

      const siteReserved = await fetchWorker('/sites', {
        method: 'POST',
        headers: { Authorization: `Bearer ${userMKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'R', rootPath: 'index.html', fileCount: 1, totalBytes: 10, slug: word }),
      }, envWithDomains);
      expect(siteReserved.status).toBe(400);
    }

    // Custom-domain child label with reserved word under owned namespace is rejected
    const siteA = await publishSite({ apiKey: userAKey, name: 'Agency Site' });
    sqlite.prepare(`INSERT INTO site_channels (user_id, channel, site_id) VALUES (?, ?, ?)`)
      .run('user-a', 'main', siteA.id);
    const badChild = await fetchWorker('/domains', {
      method: 'POST',
      headers: { Authorization: `Bearer ${userAKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ hostname: 'www.agency.vanish.sh', channel: 'main' }),
    }, envWithDomains);
    expect(badChild.status).toBe(400);
    expect(await badChild.json()).toMatchObject({ code: 'invalid_hostname' });

    // PATCH /sites/:id cannot claim an active collection's slug either
    const patchSiteOnCol = await fetchWorker(`/sites/${siteA.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${userAKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug: 'studio' }),
    }, envWithDomains);
    expect(patchSiteOnCol.status).toBe(409);
  });

  it('guards batch inserts against concurrent cross-table claims and resolves site ahead of collection deterministically', async () => {
    const proKey = 'vnsh_pro_race_33333333333333333333333333333333333';
    await seedUser('user-race', 'pro', proKey);

    const liveSite = await publishSite({ apiKey: proKey, slug: 'race-slug', name: 'Winner Site', html: '<h1>SITE WINS</h1>' });

    // Simulate concurrent race after preflight: guarded batch aborts the whole transaction with zero rows written
    const guarded = buildGuardedCollectionInsertStatements(env.DB, {
      id: 'colrace12345',
      userId: 'user-race',
      orgId: 'porg_user-race',
      slug: 'race-slug',
      title: 'Lost Race',
      members: [{ siteId: liveSite.id, label: 'Should Not Insert' }],
    });
    let batchErr: unknown = null;
    try {
      await env.DB.batch(guarded);
    } catch (err) {
      batchErr = err;
    }
    expect(isSlugClaimConflictError(batchErr)).toBe(true);
    const colCount = sqlite.prepare(`SELECT COUNT(*) AS count FROM collections WHERE id = ?`).get('colrace12345') as { count: number };
    expect(colCount.count).toBe(0);
    const orphanMembers = sqlite.prepare(`SELECT COUNT(*) AS count FROM collection_sites WHERE collection_id = ?`).get('colrace12345') as { count: number };
    expect(orphanMembers.count).toBe(0);

    // DB-level trigger refuses direct cross-table duplicate inserts even when app checks are bypassed
    expect(() => sqlite.prepare(`INSERT INTO collections (id, user_id, slug, title) VALUES (?, ?, ?, ?)`)
      .run('colforced123', 'user-race', 'race-slug', 'Should Never Win')).toThrow(/vanish_slug_claim_conflict/);

    // Deterministic host precedence: even if a pre-existing duplicate existed before migration 0007, site ALWAYS wins (root AND 404 sub-path)
    sqlite.exec('DROP TRIGGER trg_collections_slug_claim_insert');
    sqlite.prepare(`INSERT INTO collections (id, user_id, slug, title) VALUES (?, ?, ?, ?)`)
      .run('colforced123', 'user-race', 'race-slug', 'Should Never Win');

    const rootRes = await fetchWorker('https://race-slug.vanish.sh/', {
      headers: { Host: 'race-slug.vanish.sh' },
    });
    expect(rootRes.status).toBe(200);
    expect(await rootRes.text()).toBe('<h1>SITE WINS</h1>');

    const sub404 = await fetchWorker('https://race-slug.vanish.sh/missing.js', {
      headers: { Host: 'race-slug.vanish.sh' },
    });
    expect(sub404.status).toBe(404);
    expect(await sub404.text()).not.toContain('Should Never Win');
  });

  it('enforces per-owner tier caps, max 24 sites per collection, and rate limiting on POST /collections', async () => {
    expect(maxCollectionsForTier('free')).toBe(3);
    expect(maxCollectionsForTier('pro')).toBe(50);
    expect(maxCollectionsForTier('unlimited')).toBe(1000);
    expect(MAX_COLLECTION_SITES).toBe(24);

    const freeKey = 'vnsh_free_cap_44444444444444444444444444444444444';
    await seedUser('user-cap', 'free', freeKey);

    // Free user can create 3 active collections; 4th is refused with 403
    const createdIds: string[] = [];
    for (let i = 1; i <= 3; i++) {
      const res = await fetchWorker('/collections', {
        method: 'POST',
        headers: { Authorization: `Bearer ${freeKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: `Board ${i}` }),
      });
      expect(res.status).toBe(201);
      expect(res.headers.get('X-RateLimit-Limit')).toBe('50');
      createdIds.push((await res.json() as { id: string }).id);
    }

    const fourth = await fetchWorker('/collections', {
      method: 'POST',
      headers: { Authorization: `Bearer ${freeKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Board 4' }),
    });
    expect(fourth.status).toBe(403);
    expect(await fourth.json()).toMatchObject({
      code: 'collection_limit_exceeded',
      upgradeRequired: true,
      limits: { maxCollections: 3, currentCollections: 3 },
    });

    // Deleting 1 frees a slot
    const del = await fetchWorker(`/collections/${createdIds[0]}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${freeKey}` },
    });
    expect(del.status).toBe(200);

    // Max 24 sites per collection enforced
    const tooMany = await fetchWorker('/collections', {
      method: 'POST',
      headers: { Authorization: `Bearer ${freeKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Too Big',
        sites: Array.from({ length: 25 }, (_, idx) => `site-${idx}`),
      }),
    });
    expect(tooMany.status).toBe(400);
    expect(await tooMany.json()).toMatchObject({ code: 'too_many_sites' });

    // Rate limit (50/hr for free, keyed by org_id) returns 429 once reached
    for (let i = 0; i < 50; i++) {
      sqlite.prepare(`INSERT INTO rate_limits (identifier, action) VALUES (?, 'upload')`).run('porg_user-cap');
    }
    const limited = await fetchWorker('/collections', {
      method: 'POST',
      headers: { Authorization: `Bearer ${freeKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Rate Limited' }),
    });
    expect(limited.status).toBe(429);
    expect(await limited.json()).toMatchObject({ error: 'Rate limit exceeded' });
  });

  it('expires empty collections after 24h, cleans them up in cron, and enforces 30-day different-owner slug tombstone', async () => {
    const ownerAKey = 'vnsh_pro_tomb_a_555555555555555555555555555555555';
    const ownerBKey = 'vnsh_pro_tomb_b_666666666666666666666666666666666';
    await seedUser('user-tomb-a', 'pro', ownerAKey);
    await seedUser('user-tomb-b', 'pro', ownerBKey);

    // Fresh empty collection is live and has a 24h expiresAt
    const emptyRes = await fetchWorker('/collections', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerAKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Empty Fresh', slug: 'ephemeral-empty' }),
    });
    expect(emptyRes.status).toBe(201);
    const emptyCol = await emptyRes.json() as { id: string; expiresAt: string | null; expired: boolean };
    expect(emptyCol.expired).toBe(false);
    expect(emptyCol.expiresAt).not.toBeNull();

    // Backdate created_at by 25 hours -> empty collection is now expired (410) and cleaned up by cron
    sqlite.prepare(`UPDATE collections SET created_at = datetime('now', '-25 hours') WHERE id = ?`)
      .run(emptyCol.id);

    const expiredEmptyHost = await fetchWorker('https://ephemeral-empty.vanish.sh/', {
      headers: { Host: 'ephemeral-empty.vanish.sh' },
    });
    expect(expiredEmptyHost.status).toBe(410);

    // Create a live collection with a live site to prove cleanup preserves it
    const liveSite = await publishSite({ apiKey: ownerAKey, slug: 'keep-me-site', name: 'Keep' });
    const liveColRes = await fetchWorker('/collections', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerAKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Keep Me', slug: 'keep-me-col', sites: [liveSite.id] }),
    });
    expect(liveColRes.status).toBe(201);

    // Run cleanup cron: soft-deletes expired empty collection, keeps live collection
    await handleCleanup(env);
    const emptyRow = sqlite.prepare(`SELECT deleted_at FROM collections WHERE id = ?`).get(emptyCol.id) as { deleted_at: string | null };
    expect(emptyRow.deleted_at).not.toBeNull();
    const keepRow = sqlite.prepare(`SELECT deleted_at FROM collections WHERE slug = ?`).get('keep-me-col') as { deleted_at: string | null };
    expect(keepRow.deleted_at).toBeNull();

    // Tombstone active (< 30 days): DIFFERENT owner (B) cannot claim 'ephemeral-empty' as collection, site, or reservation
    const bCol = await fetchWorker('/collections', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerBKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Snipe', slug: 'ephemeral-empty' }),
    });
    expect(bCol.status).toBe(409);

    const bSite = await fetchWorker('/sites', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerBKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Snipe', rootPath: 'index.html', fileCount: 1, totalBytes: 10, slug: 'ephemeral-empty' }),
    });
    expect(bSite.status).toBe(409);

    const bRes = await fetchWorker('/domains/reservation', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerBKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug: 'ephemeral-empty' }),
    });
    expect(bRes.status).toBe(409);

    // SAME owner (A) CAN reclaim it within 30 days (then delete it again to test 30-day purge)
    const aReclaim = await fetchWorker('/collections', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerAKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Reclaimed', slug: 'ephemeral-empty' }),
    });
    expect(aReclaim.status).toBe(201);
    const reclaimed = await aReclaim.json() as { id: string };
    await fetchWorker(`/collections/${reclaimed.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${ownerAKey}` },
    });

    // Age all deleted_at tombstones past 30 days -> cleanup purges them and releases slug to user B
    sqlite.prepare(`UPDATE collections SET deleted_at = datetime('now', '-31 days') WHERE slug = 'ephemeral-empty'`).run();
    await handleCleanup(env);

    const purgedCount = sqlite.prepare(`SELECT COUNT(*) AS count FROM collections WHERE slug = 'ephemeral-empty'`).get() as { count: number };
    expect(purgedCount.count).toBe(0);

    const bAfterPurge = await fetchWorker('/collections', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerBKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Now Free', slug: 'ephemeral-empty' }),
    });
    expect(bAfterPurge.status).toBe(201);
  });

  it('adds zero D1 reads on existing site hot path (200 and 404) and at most one collection query on host miss', async () => {
    const proKey = 'vnsh_pro_perf_77777777777777777777777777777777777';
    await seedUser('user-perf', 'pro', proKey);
    const site = await publishSite({ apiKey: proKey, slug: 'fast-site', name: 'Fast' });

    const observedSql: string[] = [];
    const countingDb = {
      ...env.DB,
      prepare(sql: string) {
        observedSql.push(sql);
        return env.DB.prepare(sql);
      },
      batch: env.DB.batch.bind(env.DB),
    } as unknown as D1Database;
    const countingEnv: Env = { ...env, DB: countingDb };

    // 1. Existing site 200 hit -> 0 queries touching collections
    observedSql.length = 0;
    const hit = await fetchWorker(`https://${site.slug}.vanish.sh/`, {
      headers: { Host: `${site.slug}.vanish.sh` },
    }, countingEnv);
    expect(hit.status).toBe(200);
    expect(observedSql.filter(s => /collections/i.test(s))).toHaveLength(0);

    // 2. Existing site missing file 404 -> 0 queries touching collections
    observedSql.length = 0;
    const missFile = await fetchWorker(`https://${site.slug}.vanish.sh/favicon.ico`, {
      headers: { Host: `${site.slug}.vanish.sh` },
    }, countingEnv);
    expect(missFile.status).toBe(404);
    expect(observedSql.filter(s => /collections/i.test(s))).toHaveLength(0);

    // 3. Unknown host (no site matched) -> at most 1 query touching collections
    observedSql.length = 0;
    const missHost = await fetchWorker('https://unknown-host-xyz.vanish.sh/', {
      headers: { Host: 'unknown-host-xyz.vanish.sh' },
    }, countingEnv);
    expect(missHost.status).toBe(404);
    expect(observedSql.filter(s => /collections/i.test(s))).toHaveLength(1);
  });

  it('sends strict nonce Content-Security-Policy on live (200) and expired (410) collection pages and handles HEAD', async () => {
    const proKey = 'vnsh_pro_csp_888888888888888888888888888888888888';
    await seedUser('user-csp', 'pro', proKey);
    const site = await publishSite({ apiKey: proKey, slug: 'csp-site', name: 'CSP Site' });

    const createRes = await fetchWorker('/collections', {
      method: 'POST',
      headers: { Authorization: `Bearer ${proKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'CSP Board', slug: 'csp-board', sites: [site.id] }),
    });
    expect(createRes.status).toBe(201);

    const res = await fetchWorker('https://csp-board.vanish.sh/', {
      headers: { Host: 'csp-board.vanish.sh' },
    });
    expect(res.status).toBe(200);
    const csp = res.headers.get('Content-Security-Policy') || '';
    const nonceMatch = /style-src 'nonce-([A-Za-z0-9_-]+)'/.exec(csp);
    expect(nonceMatch).not.toBeNull();
    const nonce = nonceMatch![1];
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain(`script-src 'nonce-${nonce}'`);
    expect(csp).toContain('frame-src https://*.vanish.sh');
    expect(csp).toContain("img-src 'self' data:");
    expect(csp).not.toContain('unsafe-inline');

    const html = await res.text();
    expect(html).toContain(`<style nonce="${nonce}">`);
    expect(html).toContain(`<script nonce="${nonce}">`);

    // Expired collection GET & HEAD also carry strict CSP and empty HEAD body
    sqlite.prepare(`UPDATE sites SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?`).run(site.id);
    const expHead = await fetchWorker('https://csp-board.vanish.sh/', {
      method: 'HEAD',
      headers: { Host: 'csp-board.vanish.sh' },
    });
    expect(expHead.status).toBe(410);
    expect(expHead.headers.get('Content-Security-Policy')).toContain("default-src 'none'");
    expect(await expHead.text()).toBe('');
  });

  it('scopes collections, sites, caps, and tombstones by organization (two members + outsider + unlimited tier)', async () => {
    await seedOrg('org_tvc_team', 'tvc-team', 'TVC Team', 'unlimited');
    await seedOrg('org_free_team', 'free-team', 'Free Team', 'free');

    const aliceKey = 'vnsh_org_alice_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const bobKey = 'vnsh_org_bob_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const outsiderKey = 'vnsh_org_out_cccccccccccccccccccccccccccccccccccccc';
    const freeM1Key = 'vnsh_org_fm1_dddddddddddddddddddddddddddddddddddddd';
    const freeM2Key = 'vnsh_org_fm2_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';

    // Alice and Bob are both members of the unlimited org_tvc_team (even with personal tier 'free')
    await seedUser('alice', 'free', aliceKey, 'org_tvc_team');
    await seedUser('bob', 'free', bobKey, 'org_tvc_team');
    await addOrgMember('org_tvc_team', 'alice', 'owner');
    await addOrgMember('org_tvc_team', 'bob', 'member');

    // Outsider belongs only to their own personal org
    await seedUser('outsider', 'pro', outsiderKey);

    // Free team org shared by two members (cap = 3 per org)
    await seedUser('fm1', 'free', freeM1Key, 'org_free_team');
    await seedUser('fm2', 'free', freeM2Key, 'org_free_team');
    await addOrgMember('org_free_team', 'fm1', 'owner');
    await addOrgMember('org_free_team', 'fm2', 'member');

    // Alice and Bob each publish a site in org_tvc_team (unlimited plan -> expires_at is NULL)
    const aliceSite = await publishSite({ apiKey: aliceKey, name: 'Alice Dir', slug: 'tvc-dir-alice' });
    const bobSite = await publishSite({ apiKey: bobKey, name: 'Bob Dir', slug: 'tvc-dir-bob' });
    const outsiderSite = await publishSite({ apiKey: outsiderKey, name: 'Outsider Dir', slug: 'outsider-dir' });
    expect(aliceSite.expires).toBeNull();

    // Alice creates a collection with a custom slug (paid/unlimited org plan) including Bob's site
    const createRes = await fetchWorker('/collections', {
      method: 'POST',
      headers: { Authorization: `Bearer ${aliceKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Tender Directions',
        slug: 'tender-directions',
        sites: [
          { site: aliceSite.id, label: 'Direction 1' },
          { site: bobSite.slug, label: 'Direction 2' },
        ],
      }),
    });
    expect(createRes.status).toBe(201);
    const created = await createRes.json() as {
      id: string;
      slug: string;
      expiresAt: string | null;
      expired: boolean;
      siteCount: number;
      sites: Array<{ siteId: string; label: string | null }>;
    };
    expect(created.siteCount).toBe(2);
    expect(created.expiresAt).toBeNull();
    expect(created.expired).toBe(false);

    // Stored org_id matches the team org
    const storedRow = sqlite.prepare(`SELECT org_id, user_id FROM collections WHERE id = ?`).get(created.id) as {
      org_id: string | null;
      user_id: string;
    };
    expect(storedRow).toEqual({ org_id: 'org_tvc_team', user_id: 'alice' });

    // Alice cannot include outsider's site in the org's collection
    const addOutsiderSite = await fetchWorker(`/collections/${created.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${aliceKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ add: [outsiderSite.id] }),
    });
    expect(addOutsiderSite.status).toBe(403);
    expect(await addOutsiderSite.json()).toMatchObject({ code: 'site_not_owned' });

    // Bob (colleague in the same org) sees the collection in GET /collections, reads it, patches it, and deletes it
    const bobList = await fetchWorker('/collections', { headers: { Authorization: `Bearer ${bobKey}` } });
    expect(bobList.status).toBe(200);
    expect(((await bobList.json()) as { collections: Array<{ id: string }> }).collections.map(c => c.id)).toEqual([created.id]);

    const bobGet = await fetchWorker(`/collections/${created.id}`, { headers: { Authorization: `Bearer ${bobKey}` } });
    expect(bobGet.status).toBe(200);

    const bobPatch = await fetchWorker(`/collections/${created.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${bobKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Tender Directions v2',
        reorder: [bobSite.id, aliceSite.id],
      }),
    });
    expect(bobPatch.status).toBe(200);
    const patched = await bobPatch.json() as typeof created;
    expect(patched.sites.map(s => s.siteId)).toEqual([bobSite.id, aliceSite.id]);

    // Outsider gets 404 on GET/PATCH/DELETE, sees nothing in GET /collections, and cannot include org's sites
    const outsiderList = await fetchWorker('/collections', { headers: { Authorization: `Bearer ${outsiderKey}` } });
    expect(((await outsiderList.json()) as { collections: unknown[] }).collections).toHaveLength(0);
    expect((await fetchWorker(`/collections/${created.id}`, { headers: { Authorization: `Bearer ${outsiderKey}` } })).status).toBe(404);
    expect((await fetchWorker(`/collections/${created.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${outsiderKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Nope' }),
    })).status).toBe(404);
    expect((await fetchWorker(`/collections/${created.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${outsiderKey}` },
    })).status).toBe(404);
    expect((await fetchWorker('/collections', {
      method: 'POST',
      headers: { Authorization: `Bearer ${outsiderKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Steal', sites: [aliceSite.id] }),
    })).status).toBe(403);

    // Bob deletes the org's collection -> within 30d tombstone, outsider is blocked (409) while Alice (same org!) can reclaim it
    expect((await fetchWorker(`/collections/${created.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${bobKey}` },
    })).status).toBe(200);

    const outsiderSnipe = await fetchWorker('/collections', {
      method: 'POST',
      headers: { Authorization: `Bearer ${outsiderKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Snipe', slug: 'tender-directions' }),
    });
    expect(outsiderSnipe.status).toBe(409);

    const aliceReclaim = await fetchWorker('/collections', {
      method: 'POST',
      headers: { Authorization: `Bearer ${aliceKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Reclaimed by Org', slug: 'tender-directions', sites: [bobSite.id] }),
    });
    expect(aliceReclaim.status).toBe(201);

    // Free team org cap (3 active collections) is shared across org members (fm1 creates 2, fm2 creates 1 -> fm2's 2nd fails 403)
    for (let i = 1; i <= 2; i++) {
      expect((await fetchWorker('/collections', {
        method: 'POST',
        headers: { Authorization: `Bearer ${freeM1Key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: `FM1-${i}` }),
      })).status).toBe(201);
    }
    expect((await fetchWorker('/collections', {
      method: 'POST',
      headers: { Authorization: `Bearer ${freeM2Key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'FM2-1' }),
    })).status).toBe(201);

    const fourthOrgCol = await fetchWorker('/collections', {
      method: 'POST',
      headers: { Authorization: `Bearer ${freeM2Key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'FM2-2' }),
    });
    expect(fourthOrgCol.status).toBe(403);
    expect(await fourthOrgCol.json()).toMatchObject({
      code: 'collection_limit_exceeded',
      limits: { maxCollections: 3, currentCollections: 3 },
    });
  });

  it('rolls back entire replacement publish batch (files, draft, versions, metadata) on mid-flight collection slug race', async () => {
    const proKey = 'vnsh_pro_rep_99999999999999999999999999999999999';
    await seedUser('user-rep', 'pro', proKey);

    const site = await publishSite({ apiKey: proKey, name: 'V1 Name', slug: 'orig-slug', html: '<h1>V1</h1>' });
    const versionsBefore = (sqlite.prepare(`SELECT COUNT(*) AS count FROM site_versions WHERE site_id = ?`).get(site.id) as { count: number }).count;

    // Create replacement draft and upload V2
    const v2Html = '<h1>V2 UPDATED</h1>';
    const repCreate = await fetchWorker(`/sites/${site.id}/replacements`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${proKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'V2 Name',
        rootPath: 'index.html',
        fileCount: 1,
        totalBytes: new TextEncoder().encode(v2Html).byteLength,
      }),
    });
    expect(repCreate.status).toBe(201);
    const draft = await repCreate.json() as { id: string; token: string };

    const putV2 = await fetchWorker(`/sites/${draft.id}/files?path=index.html`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${proKey}`,
        'Content-Type': 'text/html',
        'Content-Length': String(new TextEncoder().encode(v2Html).byteLength),
      },
      body: v2Html,
    });
    expect(putV2.status).toBe(200);

    // Inject competing collection claim between preflight check and DB.batch
    let injected = false;
    const racingEnv: Env = {
      ...env,
      DB: {
        ...env.DB,
        prepare: env.DB.prepare.bind(env.DB),
        async batch(statements: D1PreparedStatement[]) {
          if (!injected) {
            injected = true;
            sqlite.prepare(`INSERT INTO collections (id, user_id, org_id, slug, title) VALUES (?, ?, ?, ?, ?)`)
              .run('colmidflight1', 'user-rep', 'porg_user-rep', 'claimed-mid-flight', 'Mid-flight Winner');
          }
          return env.DB.batch(statements);
        },
      } as unknown as D1Database,
    };

    const repPublish = await fetchWorker(`/sites/${site.id}/replacements/${draft.id}/publish`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${proKey}`,
        'X-Site-Token': draft.token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ slug: 'claimed-mid-flight' }),
    }, racingEnv);
    expect(repPublish.status).toBe(409);
    expect(await repPublish.json()).toMatchObject({ code: 'slug_already_taken' });

    // Nothing changed: site still serves V1 with original metadata, draft is still live for retry, no new version row
    const liveHtml = await fetchWorker('https://orig-slug.vanish.sh/', {
      headers: { Host: 'orig-slug.vanish.sh' },
    });
    expect(liveHtml.status).toBe(200);
    expect(await liveHtml.text()).toBe('<h1>V1</h1>');

    const siteRow = sqlite.prepare(`SELECT name, slug, deleted_at FROM sites WHERE id = ?`).get(site.id) as {
      name: string;
      slug: string;
      deleted_at: string | null;
    };
    expect(siteRow).toEqual({ name: 'V1 Name', slug: 'orig-slug', deleted_at: null });

    const draftRow = sqlite.prepare(`SELECT deleted_at FROM sites WHERE id = ?`).get(draft.id) as { deleted_at: string | null };
    expect(draftRow.deleted_at).toBeNull();
    const draftFiles = (sqlite.prepare(`SELECT COUNT(*) AS count FROM site_files WHERE site_id = ?`).get(draft.id) as { count: number }).count;
    expect(draftFiles).toBe(1);

    const versionsAfter = (sqlite.prepare(`SELECT COUNT(*) AS count FROM site_versions WHERE site_id = ?`).get(site.id) as { count: number }).count;
    expect(versionsAfter).toBe(versionsBefore);
  });

  it('returns 409 (not 500 FK error) when POST /sites with settings loses a mid-flight slug race under PRAGMA foreign_keys=ON', async () => {
    const proKey = 'vnsh_pro_fk_000000000000000000000000000000000000';
    await seedUser('user-fk', 'pro', proKey);

    const fkRow = sqlite.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number };
    expect(fkRow.foreign_keys).toBe(1);

    let injected = false;
    const racingEnv: Env = {
      ...env,
      DB: {
        ...env.DB,
        prepare: env.DB.prepare.bind(env.DB),
        async batch(statements: D1PreparedStatement[]) {
          if (!injected) {
            injected = true;
            sqlite.prepare(`INSERT INTO collections (id, user_id, org_id, slug, title) VALUES (?, ?, ?, ?, ?)`)
              .run('colfkrace123', 'user-fk', 'porg_user-fk', 'fk-race-slug', 'FK Race');
          }
          return env.DB.batch(statements);
        },
      } as unknown as D1Database,
    };

    const res = await fetchWorker('/sites', {
      method: 'POST',
      headers: { Authorization: `Bearer ${proKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'With Settings',
        rootPath: 'index.html',
        fileCount: 1,
        totalBytes: 24,
        slug: 'fk-race-slug',
        settings: { presentation: 'mobile' },
      }),
    }, racingEnv);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'slug_already_taken' });

    const insertedSites = (sqlite.prepare(`SELECT COUNT(*) AS count FROM sites WHERE slug = 'fk-race-slug'`).get() as { count: number }).count;
    expect(insertedSites).toBe(0);
    const insertedSettings = (sqlite.prepare(`SELECT COUNT(*) AS count FROM site_settings`).get() as { count: number }).count;
    expect(insertedSettings).toBe(0);
  });

  it('catches and logs unexpected collection cleanup errors so remaining cleanup jobs still run', async () => {
    sqlite.prepare(`INSERT INTO auth_sessions (session_id, expires_at) VALUES ('expired-sess', '2020-01-01T00:00:00.000Z')`).run();

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const faultyEnv: Env = {
        ...env,
        DB: {
          ...env.DB,
          batch: env.DB.batch.bind(env.DB),
          prepare(sql: string) {
            if (/UPDATE collections/i.test(sql)) {
              return {
                bind() { return this; },
                async run() { throw new Error('simulated transient collections db failure'); },
              } as unknown as D1PreparedStatement;
            }
            return env.DB.prepare(sql);
          },
        } as unknown as D1Database,
      };

      await expect(handleCleanup(faultyEnv)).resolves.toBeUndefined();
      expect(errorSpy).toHaveBeenCalledWith('Failed to clean up expired collections:', expect.any(Error));

      // Remaining cleanup jobs after the collections block still ran
      const remaining = (sqlite.prepare(`SELECT COUNT(*) AS count FROM auth_sessions WHERE session_id = 'expired-sess'`).get() as { count: number }).count;
      expect(remaining).toBe(0);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('blocks extended reserved slugs for new site/collection/reservation claims while continuing to serve already-published sites', async () => {
    const proKey = 'vnsh_pro_res_12345678901234567890123456789012345';
    await seedUser('user-res', 'pro', proKey);

    const newReserved = [
      'app', 'admin', 'tvc', 'mail', 'status', 'docs', 'help', 'login',
      'auth', 'billing', 'cdn', 'assets', 'support', 'blog', 'demo',
      'staging', 'dev', 'test', 'vanish', 'f', 's',
    ];

    for (const word of newReserved) {
      const col = await fetchWorker('/collections', {
        method: 'POST',
        headers: { Authorization: `Bearer ${proKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Reserved', slug: word }),
      });
      expect(col.status).toBe(400);

      const site = await fetchWorker('/sites', {
        method: 'POST',
        headers: { Authorization: `Bearer ${proKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'R', rootPath: 'index.html', fileCount: 1, totalBytes: 10, slug: word }),
      });
      expect(site.status).toBe(400);

      const res = await fetchWorker('/domains/reservation', {
        method: 'POST',
        headers: { Authorization: `Bearer ${proKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ slug: word }),
      });
      expect(res.status).toBe(400);
    }

    // Pre-existing published site with a now-reserved slug (e.g. 'demo') still serves normally
    sqlite.prepare(`
      INSERT INTO sites (id, user_id, org_id, name, root_path, slug, size_bytes, file_count, expected_file_count, published_at)
      VALUES ('legacy000001', 'user-res', 'porg_user-res', 'Legacy Demo', 'index.html', 'demo', 18, 1, 1, datetime('now'))
    `).run();
    await bucket.put('sites/legacy000001/index.html', '<h1>Legacy OK</h1>');
    sqlite.prepare(`
      INSERT INTO site_files (site_id, path, content_type, size_bytes, r2_key)
      VALUES ('legacy000001', 'index.html', 'text/html', 18, 'sites/legacy000001/index.html')
    `).run();

    const served = await fetchWorker('https://demo.vanish.sh/', {
      headers: { Host: 'demo.vanish.sh' },
    });
    expect(served.status).toBe(200);
    expect(await served.text()).toBe('<h1>Legacy OK</h1>');

    // Legacy site can PATCH and replacement-publish while sending its own current reserved slug ('demo')
    const patchSameSlug = await fetchWorker('/sites/legacy000001', {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${proKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug: 'demo' }),
    });
    expect(patchSameSlug.status).toBe(200);

    // Switching the legacy site to a DIFFERENT reserved slug ('blog') is still rejected
    const patchOtherReserved = await fetchWorker('/sites/legacy000001', {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${proKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug: 'blog' }),
    });
    expect(patchOtherReserved.status).toBe(400);

    const legacyV2 = '<h1>Legacy V2 OK</h1>';
    const repCreate = await fetchWorker('/sites/legacy000001/replacements', {
      method: 'POST',
      headers: { Authorization: `Bearer ${proKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Legacy Demo V2',
        rootPath: 'index.html',
        fileCount: 1,
        totalBytes: legacyV2.length,
        slug: 'demo',
      }),
    });
    expect(repCreate.status).toBe(201);
    const repDraft = await repCreate.json() as { id: string; token: string };

    const repUpload = await fetchWorker(`/sites/${repDraft.id}/files?path=index.html`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${proKey}`,
        'X-Site-Token': repDraft.token,
        'Content-Type': 'text/html',
        'Content-Length': String(legacyV2.length),
      },
      body: legacyV2,
    });
    expect(repUpload.status).toBe(200);

    const repPublish = await fetchWorker(`/sites/legacy000001/replacements/${repDraft.id}/publish`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${proKey}`,
        'X-Site-Token': repDraft.token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ slug: 'demo' }),
    });
    expect(repPublish.status).toBe(200);

    const servedV2 = await fetchWorker('https://demo.vanish.sh/', {
      headers: { Host: 'demo.vanish.sh' },
    });
    expect(servedV2.status).toBe(200);
    expect(await servedV2.text()).toBe(legacyV2);
  });

  it('supports pluggable tombstone checkers (PR #93 site slug tombstone extension point) in checkSlugAvailability', async () => {
    const ownerKey = 'vnsh_pro_tomb_owner_123456789012345678901234567';
    await seedUser('user-tomb-owner', 'pro', ownerKey);

    // Seed a recently deleted site owned by org_owner (simulating PR #93 retired site slug)
    sqlite.prepare(`
      INSERT INTO sites (id, user_id, org_id, name, root_path, slug, size_bytes, file_count, expected_file_count, published_at, deleted_at)
      VALUES ('retiredsite1', 'user-tomb-owner', 'org_owner', 'Retired', 'index.html', 'retired-demo', 10, 1, 1, datetime('now', '-10 days'), datetime('now', '-5 days'))
    `).run();

    // Pluggable checker matching PR #93 `isSiteSlugTombstoned(env, slug, ownerId)` signature
    const siteSlugTombstoneChecker: SlugTombstoneChecker = async (checkEnv, slug, actorOrgId) => {
      const row = await checkEnv.DB.prepare(`
        SELECT EXISTS (
          SELECT 1 FROM sites AS retired
          WHERE (retired.slug = ?1 OR retired.id = ?1)
            AND datetime(retired.deleted_at) > datetime('now', '-400 days')
            AND (retired.org_id IS NULL OR retired.org_id IS NOT ?2)
        ) AS reserved
      `).bind(slug, actorOrgId).first<{ reserved: number }>();
      return row?.reserved === 1;
    };

    // Another org is blocked with reason: 'tombstone'
    const otherOrgResult = await checkSlugAvailability(env, 'retired-demo', {
      actorOrgId: 'org_other',
      tombstoneCheckers: [siteSlugTombstoneChecker],
    });
    expect(otherOrgResult).toEqual({ available: false, slug: 'retired-demo', reason: 'tombstone' });

    // Unauthenticated / null actorOrgId is also blocked
    const anonResult = await checkSlugAvailability(env, 'retired-demo', {
      actorOrgId: null,
      tombstoneCheckers: [siteSlugTombstoneChecker],
    });
    expect(anonResult).toEqual({ available: false, slug: 'retired-demo', reason: 'tombstone' });

    // Owning org may reclaim its own retired slug
    const sameOrgResult = await checkSlugAvailability(env, 'retired-demo', {
      actorOrgId: 'org_owner',
      tombstoneCheckers: [siteSlugTombstoneChecker],
    });
    expect(sameOrgResult).toEqual({ available: true, slug: 'retired-demo' });
  });
});
