import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index.js';
import { handleCleanup } from '../src/cron/cleanup.js';
import { hashApiKey } from '../src/middleware/auth.js';
import { clearSiteCache } from '../src/lib/site-cache.js';
import type { Env } from '../src/types.js';
import { migratedSqlite, wrapSqliteD1 } from './helpers/sqlite-d1.js';

/**
 * D1 bills (and limits) rows read, so a statement on a hot path or in the
 * hourly cleanup must not walk a table that grows with usage (issue #114).
 * These tests replay the real request paths on a database built from the
 * migrations and check every executed statement's query plan.
 */
// Left out on purpose:
// - site_visit_marks: the visit cleanup walks it (one row per site with visits)
//   instead of every site ever created;
// - rate_limits: it only holds the last two hours. Its hourly cleanup scan is
//   cheaper than an index, which would add a written row to every insert
//   (D1 allows far fewer rows written than read per day).
const GROWING_TABLES = new Set([
  'sites', 'site_files', 'site_versions', 'site_version_files', 'site_visits',
  'events', 'uploads', 'idempotency_keys',
]);
const KEY = 'vnsh_query_plan_owner';

interface Executed { sql: string; args: unknown[] }

describe('D1 query plans', () => {
  let sqlite: DatabaseSync;
  let env: Env;
  let executed: Executed[];

  beforeEach(async () => {
    clearSiteCache();
    sqlite = migratedSqlite();
    executed = [];
    env = {
      DB: recording(wrapSqliteD1(sqlite), executed),
      BUCKET: new MemoryBucket() as unknown as R2Bucket,
      BASE_URL: 'https://vanish.sh',
      SELF_HOSTED: 'false',
      DEFAULT_TIER: 'free',
      RESEND_API_KEY: 're_test',
      ACCESS_EMAIL_FROM: 'Vanish <access@vanish.sh>',
    };
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ id: 'email' })));
    seed(sqlite);
    sqlite.prepare("INSERT INTO api_keys (key_hash, user_id, key_prefix) VALUES (?, 'owner', 'vnsh_query_p')")
      .run(await hashApiKey(KEY));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function call(url: string, init: RequestInit = {}) {
    const pending: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: (promise: Promise<unknown>) => { pending.push(promise.catch(() => undefined)); },
      passThroughOnException() {},
    } as unknown as ExecutionContext;
    const response = await worker.fetch(new Request(url, init), env, ctx);
    await Promise.all(pending);
    return response;
  }

  function fullScans(): string[] {
    const scans = new Set<string>();
    for (const { sql, args } of executed) {
      const aliases = tableAliases(sql);
      const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(args as never[])) as Array<{ detail: string }>;
      for (const { detail } of plan) {
        const match = /^SCAN (\w+)/.exec(detail);
        const table = match && aliases.get(match[1]);
        if (table && GROWING_TABLES.has(table)) scans.add(`${detail} :: ${sql.replace(/\s+/g, ' ').trim().slice(0, 120)}`);
      }
    }
    return [...scans];
  }

  it('publishes a site without walking growing tables', async () => {
    const headers = { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.0.0.1' };
    const created = await call('https://vanish.sh/sites', {
      method: 'POST', headers, body: JSON.stringify({ rootPath: 'index.html', fileCount: 1, totalBytes: 10, slug: 'fresh-demo' }),
    });
    expect(created.status).toBe(201);
    const site = await created.json() as { id: string; token: string };
    const uploaded = await call(`https://vanish.sh/sites/${site.id}/files?path=index.html`, {
      method: 'PUT',
      headers: { ...headers, 'X-Site-Token': site.token, 'Content-Type': 'application/octet-stream', 'Content-Length': '10' },
      body: '0123456789',
    });
    expect(uploaded.status).toBe(200);
    const published = await call(`https://vanish.sh/sites/${site.id}/publish`, {
      method: 'POST', headers: { ...headers, 'X-Site-Token': site.token }, body: '{}',
    });
    expect(published.status).toBe(200);

    expect(fullScans()).toEqual([]);
    // "Is this object still live?" probes search the org's live files read once, not every file of the site.
    const versionBytes = executed.find(({ sql }) => sql.includes('WITH live AS MATERIALIZED'));
    expect(versionBytes).toBeDefined();
    expect(planOf(versionBytes!)).toContain('SEARCH live USING AUTOMATIC COVERING INDEX');
  });

  it('serves pages, link checks and site health without walking growing tables', async () => {
    expect((await call('https://live-demo.vanish.sh/', { headers: { 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate', 'User-Agent': 'Mozilla/5.0 Safari' } })).status).toBe(200);
    expect((await call('https://live.vanish.sh/missing', { method: 'HEAD' })).status).toBe(404);
    expect((await call('https://live-demo.vanish.sh/.vanish/health')).status).toBe(200);
    expect((await call('https://vanish.sh/sites/gone-demo/health')).status).toBe(410);
    expect((await call('https://vanish.sh/health/ready')).status).toBe(200);

    expect(fullScans()).toEqual([]);
  });

  it('runs the hourly cleanup without walking growing tables', async () => {
    await handleCleanup(env, Date.parse('2026-12-23T23:00:00.000Z'));

    expect(fullScans()).toEqual([]);
  });

  function planOf({ sql, args }: Executed): string {
    return (sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(args as never[])) as Array<{ detail: string }>)
      .map(row => row.detail).join(' | ');
  }
});

/** Maps each FROM/JOIN alias (or bare table name) of a statement to its table. */
function tableAliases(sql: string): Map<string, string> {
  const aliases = new Map<string, string>();
  const keywords = new Set(['WHERE', 'JOIN', 'LEFT', 'INNER', 'CROSS', 'ON', 'GROUP', 'ORDER', 'LIMIT', 'SET', 'AND', 'OR', 'USING', 'WHEN', 'UNION', 'SELECT', 'VALUES']);
  for (const match of sql.matchAll(/\b(?:FROM|JOIN|UPDATE|INTO)\s+(\w+)(?:\s+(?:AS\s+)?(\w+))?/gi)) {
    const [, table, alias] = match;
    aliases.set(table, table);
    if (alias && !keywords.has(alias.toUpperCase())) aliases.set(alias, table);
  }
  return aliases;
}

function recording(db: D1Database, executed: Executed[]): D1Database {
  const wrap = (statement: D1PreparedStatement, sql: string, args: unknown[] = []): D1PreparedStatement => {
    const log = () => executed.push({ sql, args: args.map(arg => arg === undefined ? null : typeof arg === 'boolean' ? Number(arg) : arg) });
    return {
      bind: (...values: unknown[]) => wrap(statement.bind(...values), sql, values),
      first: async (column?: string) => { log(); return statement.first(column as string); },
      all: async () => { log(); return statement.all(); },
      run: async () => { log(); return statement.run(); },
      raw: async () => { log(); return statement.raw(); },
      inner: statement,
      log,
    } as unknown as D1PreparedStatement;
  };
  return {
    prepare: (sql: string) => wrap(db.prepare(sql), sql),
    batch: async (statements: D1PreparedStatement[]) => {
      for (const statement of statements) (statement as unknown as { log(): void }).log();
      return db.batch(statements.map(statement => (statement as unknown as { inner: D1PreparedStatement }).inner));
    },
    exec: (sql: string) => db.exec(sql),
  } as unknown as D1Database;
}

function seed(sqlite: DatabaseSync) {
  sqlite.exec(`
    INSERT INTO users (id, github_username, email, tier) VALUES ('owner', 'owner', 'owner@example.com', 'pro');
    UPDATE orgs SET plan = 'pro' WHERE id = 'porg_owner';
    INSERT INTO sites (id, user_id, org_id, name, root_path, slug, size_bytes, file_count, expected_file_count, expires_at, published_at, deleted_at)
    VALUES
      ('live', 'owner', 'porg_owner', 'Live', 'index.html', 'live-demo', 10, 1, 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+3 days'), datetime('now', '-1 day'), NULL),
      ('gone', 'owner', 'porg_owner', 'Gone', 'index.html', 'gone-demo', 10, 1, 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 day'), datetime('now', '-3 days'), datetime('now', '-1 day')),
      ('anon', NULL, NULL, 'Anon', 'index.html', 'anon-demo', 10, 1, 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+1 day'), datetime('now'), NULL);
    INSERT INTO site_files (site_id, path, content_type, size_bytes, r2_key) VALUES
      ('live', 'index.html', 'text/html', 10, 'sites/live/objects/index'),
      ('anon', 'index.html', 'text/html', 10, 'sites/anon/objects/index');
    INSERT INTO site_versions (id, site_id, number, root_path, size_bytes, file_count) VALUES ('v1', 'live', 1, 'index.html', 10, 1);
    INSERT INTO site_version_files (version_id, path, r2_key, size_bytes) VALUES ('v1', 'index.html', 'sites/live/objects/old', 10);
    INSERT INTO site_channels (user_id, org_id, channel, site_id) VALUES ('owner', 'porg_owner', 'preview', 'live');
    INSERT INTO site_visits (site_id, day, device, visits) VALUES ('live', date('now'), 'desktop', 3), ('gone', '2020-01-01', 'mobile', 1);
    INSERT INTO site_visit_marks (site_id) VALUES ('live'), ('gone');
    INSERT INTO events (id, name, user_id, site_id) VALUES ('e1', 'site_first_served', 'owner', 'live');
    INSERT INTO rate_limits (identifier, action, created_at) VALUES ('ip', 'upload', datetime('now', '-3 hours'));
    INSERT INTO uploads (id, user_id, org_id, filename, size_bytes, expires_at) VALUES ('u1', 'owner', 'porg_owner', 'a.pdf', 10, '2000-01-01T00:00:00.000Z');
  `);
}

class MemoryBucket {
  objects = new Map<string, string>([
    ['sites/live/objects/index', '<h1>live</h1>'],
    ['sites/anon/objects/index', '<h1>anon</h1>'],
  ]);

  async put(key: string, body: unknown) {
    this.objects.set(key, body ? await new Response(body as BodyInit).text() : '');
    return { key };
  }

  async get(key: string) {
    const body = this.objects.get(key);
    return body === undefined ? null : { body: new Response(body).body };
  }

  async head(key: string) {
    return this.objects.has(key) ? { key, uploaded: new Date() } : null;
  }

  async delete(keys: string | string[]) {
    for (const key of Array.isArray(keys) ? keys : [keys]) this.objects.delete(key);
  }

  async list() {
    return { objects: [], truncated: false };
  }
}
