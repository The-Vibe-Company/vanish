import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index.js';
import { hashApiKey } from '../src/middleware/auth.js';
import { createAccessCookie } from '../src/lib/site-access.js';
import { isD1UnavailableError } from '../src/lib/d1-availability.js';
import {
  clearSiteCache,
  hostRevocationKey,
  pruneCacheRevocations,
  siteRevocationKey,
  SITE_CACHE_STALE_MAX_MS,
  SITE_CACHE_TTL_MS,
} from '../src/lib/site-cache.js';
import type { Env } from '../src/types.js';
import { createSqliteD1 } from './helpers/sqlite-d1.js';

// The message D1 returns once a daily limit is reached is not documented; any
// D1-prefixed failure must be handled the same way.
const D1_REFUSED = 'D1_ERROR: Exceeded daily row read limit';
const KEY = 'vnsh_availability_owner';
const SECRET = 'availability-test-secret-0123456789abcdef';
const BROWSER = {
  Accept: 'text/html,application/xhtml+xml',
  'Sec-Fetch-Dest': 'document',
  'Sec-Fetch-Mode': 'navigate',
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 Safari/605.1.15',
};

describe('site availability while D1 refuses queries', () => {
  let sqlite: DatabaseSync;
  let env: Env;
  let bucket: MemoryBucket;
  let d1: SwitchableD1;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-23T22:50:00.000Z'));
    clearSiteCache();
    const db = createSqliteD1();
    sqlite = db.sqlite;
    d1 = new SwitchableD1(db.d1);
    bucket = new MemoryBucket();
    env = {
      DB: d1.binding(),
      BUCKET: bucket as unknown as R2Bucket,
      BASE_URL: 'https://vanish.sh',
      SELF_HOSTED: 'false',
      DEFAULT_TIER: 'free',
      ACCESS_SESSION_SECRET: SECRET,
      CUSTOM_DOMAIN_FALLBACK_HOST: 'fallback.vanish.sh',
    };
    sqlite.prepare("INSERT INTO users (id, github_username, tier) VALUES ('owner', 'owner', 'pro')").run();
    sqlite.prepare("UPDATE orgs SET plan = 'pro' WHERE id = 'porg_owner'").run();
    sqlite.prepare("INSERT INTO api_keys (key_hash, user_id, key_prefix) VALUES (?, 'owner', 'vnsh_availab')")
      .run(await hashApiKey(KEY));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function seedSite(id: string, options: { slug?: string; expiresAt?: string | null; body?: string } = {}) {
    sqlite.prepare(`
      INSERT INTO sites (id, user_id, org_id, name, root_path, slug, size_bytes, file_count, expected_file_count, expires_at, published_at)
      VALUES (?, 'owner', 'porg_owner', ?, 'index.html', ?, 10, 1, 1, ?, datetime('now'))
    `).run(id, id, options.slug ?? null, options.expiresAt === undefined ? '2027-02-01T00:00:00.000Z' : options.expiresAt);
    const key = `sites/${id}/objects/index`;
    sqlite.prepare(`
      INSERT INTO site_files (site_id, path, content_type, size_bytes, r2_key) VALUES (?, 'index.html', 'text/html', 10, ?)
    `).run(id, key);
    bucket.objects.set(key, { body: options.body ?? `<h1>${id}</h1>`, uploaded: new Date() });
  }

  function protect(id: string) {
    sqlite.prepare(`
      INSERT INTO site_access (site_id, mode, password_hash, password_salt) VALUES (?, 'password', 'hash', 'salt')
      ON CONFLICT(site_id) DO UPDATE SET mode = 'password', password_hash = 'hash', password_salt = 'salt',
        policy_version = policy_version + 1
    `).run(id);
  }

  async function visit(host: string, path = '/', headers: Record<string, string> = BROWSER) {
    const pending: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: (promise: Promise<unknown>) => { pending.push(promise.catch(() => undefined)); },
      passThroughOnException() {},
    } as unknown as ExecutionContext;
    const response = await worker.fetch(new Request(`https://${host}${path}`, { headers }), env, ctx);
    await Promise.all(pending);
    return response;
  }

  async function api(path: string, init: RequestInit & { body?: string } = {}) {
    const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
    return worker.fetch(new Request(`https://vanish.sh${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json', ...(init.headers || {}) },
    }), env, ctx);
  }

  function advance(ms: number) {
    vi.setSystemTime(new Date(Date.now() + ms));
  }

  async function expectUnavailable(response: Response) {
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('60');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const body = await response.text();
    expect(body).toContain('Temporarily unavailable');
    expect(body).not.toContain('<h1>demo</h1>');
  }

  it('serves a public site visited a moment ago without reading D1', async () => {
    seedSite('demo', { slug: 'demo-slug' });
    expect(await (await visit('demo-slug.vanish.sh')).text()).toBe('<h1>demo</h1>');
    const before = d1.reads;

    const again = await visit('demo-slug.vanish.sh');
    const asset = await visit('demo-slug.vanish.sh', '/', { 'User-Agent': 'curl/8.5.0' });

    expect(again.status).toBe(200);
    expect(await again.text()).toBe('<h1>demo</h1>');
    expect(asset.status).toBe(200);
    // Only the visit counter writes run; no lookup reads D1.
    expect(d1.lookupsSince(before)).toEqual([]);
  });

  it('keeps serving a recently served public site while D1 refuses queries', async () => {
    seedSite('demo', { slug: 'demo-slug' });
    expect((await visit('demo-slug.vanish.sh')).status).toBe(200);

    advance(SITE_CACHE_TTL_MS + 60_000);
    d1.failing = true;
    const head = await worker.fetch(new Request('https://demo-slug.vanish.sh/', { method: 'HEAD' }), env, {
      waitUntil() {}, passThroughOnException() {},
    } as unknown as ExecutionContext);
    const served = await visit('demo-slug.vanish.sh');

    expect(served.status).toBe(200);
    expect(await served.text()).toBe('<h1>demo</h1>');
    expect(head.status).toBe(200);
  });

  it('answers 503 with Retry-After, not 500, for a site it has not served while D1 refuses', async () => {
    seedSite('demo', { slug: 'demo-slug' });
    d1.failing = true;

    await expectUnavailable(await visit('demo-slug.vanish.sh'));
    const json = await visit('demo-slug.vanish.sh', '/', { Accept: 'application/json' });
    expect(json.status).toBe(503);
    expect(json.headers.get('Retry-After')).toBe('60');
    expect(await json.json()).toMatchObject({ code: 'temporarily_unavailable', status: 503, retryable: true });
  });

  it('never serves a protected site from the cache, even to a visitor with a valid session', async () => {
    seedSite('demo');
    protect('demo');
    const cookie = (await createAccessCookie('demo', 1, SECRET)).split(';')[0];

    expect((await visit('demo.vanish.sh')).status).toBe(401);
    const unlocked = await visit('demo.vanish.sh', '/', { ...BROWSER, Cookie: cookie });
    expect(unlocked.status).toBe(200);
    expect(await unlocked.text()).toBe('<h1>demo</h1>');

    // Within the TTL as well: protected resolutions are never remembered.
    d1.failing = true;
    await expectUnavailable(await visit('demo.vanish.sh', '/', { ...BROWSER, Cookie: cookie }));
    await expectUnavailable(await visit('demo.vanish.sh'));
  });

  it('stops serving a cached site once its access changes to protected', async () => {
    seedSite('demo');
    expect((await visit('demo.vanish.sh')).status).toBe(200);

    const changed = await api('/sites/demo/access', {
      method: 'PATCH',
      body: JSON.stringify({ mode: 'password', password: 'correct horse battery' }),
    });
    expect(changed.status).toBe(200);
    expect(bucket.objects.has(siteRevocationKey('demo'))).toBe(true);

    // This isolate forgot the site at once.
    expect((await visit('demo.vanish.sh')).status).toBe(401);
    d1.failing = true;
    await expectUnavailable(await visit('demo.vanish.sh'));
  });

  it('does not serve a stale entry for a site whose access changed in another isolate', async () => {
    seedSite('demo');
    expect((await visit('demo.vanish.sh')).status).toBe(200);

    // Another isolate: writes the marker, then the policy. This isolate's memory is untouched.
    advance(1_000);
    bucket.objects.set(siteRevocationKey('demo'), { body: '', uploaded: new Date() });
    protect('demo');

    advance(SITE_CACHE_TTL_MS);
    d1.failing = true;
    await expectUnavailable(await visit('demo.vanish.sh'));
    d1.failing = false;
    expect((await visit('demo.vanish.sh')).status).toBe(401);
  });

  it('serves a stale entry fetched after the latest revocation marker', async () => {
    bucket.objects.set(siteRevocationKey('demo'), { body: '', uploaded: new Date(Date.now() - 60 * 60_000) });
    seedSite('demo');
    expect((await visit('demo.vanish.sh')).status).toBe(200);

    advance(SITE_CACHE_TTL_MS + 1_000);
    d1.failing = true;
    expect(await (await visit('demo.vanish.sh')).text()).toBe('<h1>demo</h1>');
  });

  it('never serves a deleted site from the cache', async () => {
    seedSite('demo');
    seedSite('other');
    expect((await visit('demo.vanish.sh')).status).toBe(200);
    expect((await visit('other.vanish.sh')).status).toBe(200);
    // Also remember the routing and 404 lookups, so only the missing object can tell.
    expect((await visit('other.vanish.sh', '/missing')).status).toBe(404);

    // Deleted here through the API.
    expect((await api('/sites/demo', { method: 'DELETE' })).status).toBe(200);
    // Deleted by another isolate: live objects first, then the row.
    bucket.objects.delete('sites/other/objects/index');
    sqlite.prepare("UPDATE sites SET deleted_at = datetime('now') WHERE id = 'other'").run();

    advance(SITE_CACHE_TTL_MS + 1_000);
    d1.failing = true;
    await expectUnavailable(await visit('demo.vanish.sh'));
    await expectUnavailable(await visit('other.vanish.sh'));
  });

  it('never serves an expired site from the cache', async () => {
    seedSite('demo', { expiresAt: new Date(Date.now() + 10_000).toISOString() });
    expect((await visit('demo.vanish.sh')).status).toBe(200);

    // Expired, though the entry is still within its TTL.
    advance(11_000);
    expect((await visit('demo.vanish.sh')).status).toBe(410);

    seedSite('later', { expiresAt: new Date(Date.now() + SITE_CACHE_TTL_MS * 2).toISOString() });
    expect((await visit('later.vanish.sh')).status).toBe(200);
    advance(SITE_CACHE_TTL_MS * 2 + 1_000);
    d1.failing = true;
    await expectUnavailable(await visit('later.vanish.sh'));
  });

  it('does not serve an old slug after the site was renamed', async () => {
    seedSite('demo', { slug: 'old-name' });
    expect((await visit('old-name.vanish.sh')).status).toBe(200);

    const renamed = await api('/sites/demo', { method: 'PATCH', body: JSON.stringify({ slug: 'new-name' }) });
    expect(renamed.status).toBe(200);
    expect(await (await visit('old-name.vanish.sh')).text()).not.toBe('<h1>demo</h1>');
    expect(await (await visit('new-name.vanish.sh')).text()).toBe('<h1>demo</h1>');

    d1.failing = true;
    await expectUnavailable(await visit('old-name.vanish.sh'));
  });

  it('stops serving stale entries after a day', async () => {
    seedSite('demo', { expiresAt: null });
    expect((await visit('demo.vanish.sh')).status).toBe(200);

    advance(SITE_CACHE_STALE_MAX_MS - 60_000);
    d1.failing = true;
    expect((await visit('demo.vanish.sh')).status).toBe(200);
    advance(120_000);
    await expectUnavailable(await visit('demo.vanish.sh'));
  });

  it('keeps a custom domain up while D1 refuses, unless its route changed', async () => {
    // Two root domains need the unlimited plan.
    sqlite.prepare("UPDATE orgs SET plan = 'unlimited' WHERE id = 'porg_owner'").run();
    seedSite('demo');
    sqlite.prepare("INSERT INTO site_channels (user_id, org_id, channel, site_id) VALUES ('owner', 'porg_owner', 'preview', 'demo')").run();
    sqlite.prepare(`
      INSERT INTO custom_domains (hostname, user_id, org_id, channel, status) VALUES
        ('demo.example.com', 'owner', 'porg_owner', 'preview', 'active'),
        ('moved.example.com', 'owner', 'porg_owner', 'preview', 'active')
    `).run();
    expect(await (await visit('demo.example.com')).text()).toBe('<h1>demo</h1>');
    expect(await (await visit('moved.example.com')).text()).toBe('<h1>demo</h1>');
    // Another isolate re-points moved.example.com.
    advance(1_000);
    bucket.objects.set(hostRevocationKey('moved.example.com'), { body: '', uploaded: new Date() });

    advance(SITE_CACHE_TTL_MS + 1_000);
    d1.failing = true;
    expect(await (await visit('demo.example.com')).text()).toBe('<h1>demo</h1>');
    await expectUnavailable(await visit('moved.example.com'));
    await expectUnavailable(await visit('never-seen.example.com'));
  });

  it('writes a revocation marker before re-pointing or removing a custom domain', async () => {
    seedSite('demo');
    sqlite.prepare("INSERT INTO site_channels (user_id, org_id, channel, site_id) VALUES ('owner', 'porg_owner', 'preview', 'demo')").run();
    sqlite.prepare(`
      INSERT INTO custom_domains (hostname, user_id, org_id, channel, status) VALUES
        ('demo.example.com', 'owner', 'porg_owner', 'preview', 'active')
    `).run();
    expect((await visit('demo.example.com')).status).toBe(200);

    expect((await api('/domains/demo.example.com', { method: 'DELETE' })).status).toBe(202);
    expect(bucket.objects.has(hostRevocationKey('demo.example.com'))).toBe(true);
    expect((await visit('demo.example.com')).status).toBe(404);
  });

  it('keeps /health free of D1 and checks D1 on /health/ready', async () => {
    const before = d1.reads;
    expect((await visit('vanish.sh', '/health')).status).toBe(200);
    expect(d1.reads).toBe(before);

    const ready = await visit('vanish.sh', '/health/ready');
    expect(ready.status).toBe(200);
    expect(await ready.json()).toMatchObject({ status: 'ok', checks: { d1: 'ok' } });
    expect(d1.reads).toBe(before + 1);

    d1.failing = true;
    expect((await visit('vanish.sh', '/health')).status).toBe(200);
    const down = await visit('vanish.sh', '/health/ready');
    expect(down.status).toBe(503);
    expect(down.headers.get('Retry-After')).toBe('60');
    expect(down.headers.get('Cache-Control')).toBe('no-store');
    expect(await down.json()).toMatchObject({ status: 'unavailable', checks: { d1: 'unavailable' } });
  });

  it('answers API requests with 503 and Retry-After when D1 refuses', async () => {
    d1.failing = true;
    const listed = await api('/sites');
    expect(listed.status).toBe(503);
    expect(listed.headers.get('Retry-After')).toBe('60');
    expect(await listed.json()).toMatchObject({ code: 'temporarily_unavailable', retryable: true });
  });

  it('prunes revocation markers older than the stale window', async () => {
    bucket.objects.set(siteRevocationKey('old'), { body: '', uploaded: new Date(Date.now() - SITE_CACHE_STALE_MAX_MS - 60 * 60_000) });
    bucket.objects.set(siteRevocationKey('recent'), { body: '', uploaded: new Date() });
    bucket.objects.set('sites/x/objects/y', { body: 'x', uploaded: new Date(0) });

    expect(await pruneCacheRevocations(env)).toBe(1);
    expect([...bucket.objects.keys()].sort()).toEqual([siteRevocationKey('recent'), 'sites/x/objects/y']);
  });
});

describe('isD1UnavailableError', () => {
  it('recognizes D1 refusals and leaves statement errors alone', () => {
    expect(isD1UnavailableError(new Error('D1_ERROR: Exceeded daily row read limit'))).toBe(true);
    expect(isD1UnavailableError(new Error('D1 DB is overloaded. Too many requests queued.'))).toBe(true);
    expect(isD1UnavailableError(new Error('wrapped', { cause: new Error('D1_EXEC_ERROR: Network connection lost.') }))).toBe(true);
    expect(isD1UnavailableError(new Error('D1_ERROR: UNIQUE constraint failed: sites.slug: SQLITE_CONSTRAINT'))).toBe(false);
    expect(isD1UnavailableError(new Error('D1_ERROR: vanish_slug_claim_conflict'))).toBe(false);
    expect(isD1UnavailableError(new Error('D1_ERROR: no such table: bundles'))).toBe(false);
    expect(isD1UnavailableError(new Error('Stripe request failed'))).toBe(false);
  });
});

/** D1 binding over SQLite that can be told to refuse every query, and counts reads. */
class SwitchableD1 {
  failing = false;
  reads = 0;
  log: string[] = [];

  constructor(private readonly inner: D1Database) {}

  lookupsSince(index: number): string[] {
    return this.log.slice(index).filter(sql => !/^\s*INSERT INTO site_visit/.test(sql));
  }

  binding(): D1Database {
    const self = this;
    const guard = (sql: string) => {
      if (self.failing) throw new Error(D1_REFUSED);
      self.reads++;
      self.log.push(sql.trim());
    };
    const wrap = (statement: D1PreparedStatement, sql: string): D1PreparedStatement => ({
      bind: (...values: unknown[]) => wrap(statement.bind(...values), sql),
      first: async (column?: string) => { guard(sql); return statement.first(column as string); },
      all: async () => { guard(sql); return statement.all(); },
      run: async () => { guard(sql); return statement.run(); },
      raw: async () => { guard(sql); return statement.raw(); },
      inner: statement,
    }) as unknown as D1PreparedStatement;
    return {
      prepare: (sql: string) => wrap(self.inner.prepare(sql), sql),
      batch: async (statements: D1PreparedStatement[]) => {
        if (self.failing) throw new Error(D1_REFUSED);
        return self.inner.batch(statements.map(statement => (statement as unknown as { inner: D1PreparedStatement }).inner));
      },
      exec: async (sql: string) => { guard(sql); return self.inner.exec(sql); },
    } as unknown as D1Database;
  }
}

class MemoryBucket {
  objects = new Map<string, { body: string; uploaded: Date }>();

  async put(key: string, body: unknown) {
    this.objects.set(key, { body: body ? await new Response(body as BodyInit).text() : '', uploaded: new Date() });
    return { key };
  }

  async get(key: string) {
    const object = this.objects.get(key);
    return object ? { body: new Response(object.body).body, uploaded: object.uploaded } : null;
  }

  async head(key: string) {
    const object = this.objects.get(key);
    return object ? { key, uploaded: object.uploaded, size: object.body.length } : null;
  }

  async delete(keys: string | string[]) {
    for (const key of Array.isArray(keys) ? keys : [keys]) this.objects.delete(key);
  }

  async list(options: { prefix?: string } = {}) {
    const objects = [...this.objects.entries()]
      .filter(([key]) => key.startsWith(options.prefix ?? ''))
      .map(([key, object]) => ({ key, uploaded: object.uploaded }));
    return { objects, truncated: false };
  }
}
