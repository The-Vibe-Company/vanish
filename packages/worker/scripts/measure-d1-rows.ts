/**
 * Measures D1 rows read and written per request type against a local D1
 * (Miniflare, the same SQLite engine and row counters as production) loaded
 * with src/db/schema.sql and a realistic data set.
 *
 *   npx tsx packages/worker/scripts/measure-d1-rows.ts [--top=8] [--plans]
 *
 * Every scenario goes through the real Worker (`worker.fetch`, `handleCleanup`).
 * Counts come from D1's own `meta.rows_read` / `meta.rows_written`.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import worker from '../src/index.js';
import { handleCleanup } from '../src/cron/cleanup.js';
import { hashApiKey } from '../src/lib/api-key.js';
import type { Env } from '../src/types.js';

const require = createRequire(import.meta.url);
const wranglerDir = dirname(require.resolve('wrangler/package.json'));
const { Miniflare } = await import(require.resolve('miniflare', { paths: [wranglerDir] })) as typeof import('miniflare');

const args = new Map(process.argv.slice(2).map(arg => {
  const [key, value = 'true'] = arg.replace(/^--/, '').split('=');
  return [key, value];
}));
const TOP = Number(args.get('top') ?? 8);
const SCALE = {
  users: 400,
  liveSites: 1_400,
  deletedSites: 500,
  draftSites: 100,
  filesPerSite: 50, // 2,000 sites x 50 = 100,000 site_files
  versionsPerSite: 10, // 20,000 site_versions
  versionFilesPerVersion: 5, // 100,000 site_version_files
  visitDays: 30,
  events: 50_000,
  uploads: 5_000,
  rateLimits: 3_000,
};

const SCHEMA = readFileSync(new URL('../src/db/schema.sql', import.meta.url), 'utf8');

const mf = new Miniflare({
  modules: true,
  script: 'export default { fetch() { return new Response(null, { status: 404 }) } }',
  d1Databases: ['DB'],
});
const rawDb = await mf.getD1Database('DB') as unknown as D1Database;

type SqlStats = { calls: number; read: number; written: number; sql: string; args: unknown[] };
type Counter = { queries: number; read: number; written: number; bySql: Map<string, SqlStats> };
let counter: Counter = newCounter();

function newCounter(): Counter {
  return { queries: 0, read: 0, written: 0, bySql: new Map() };
}

function record(sql: string, args: unknown[], meta: { rows_read?: number; rows_written?: number } | undefined) {
  const read = meta?.rows_read ?? 0;
  const written = meta?.rows_written ?? 0;
  counter.queries++;
  counter.read += read;
  counter.written += written;
  const key = sql.replace(/\s+/g, ' ').trim().slice(0, 140);
  const entry = counter.bySql.get(key) ?? { calls: 0, read: 0, written: 0, sql, args };
  entry.calls++;
  entry.read += read;
  entry.written += written;
  counter.bySql.set(key, entry);
}

const INNER = Symbol('inner');
const SQL = Symbol('sql');
const ARGS = Symbol('args');

/** D1 view that records each statement's rows_read / rows_written. */
function countingD1(db: D1Database): D1Database {
  const wrap = (statement: D1PreparedStatement, sql: string, args: unknown[] = []): D1PreparedStatement => ({
    [INNER]: statement,
    [SQL]: sql,
    [ARGS]: args,
    bind: (...values: unknown[]) => wrap(statement.bind(...values), sql, values),
    // D1 first() runs the whole statement; all() exposes the same counters.
    async first(column?: string) {
      const result = await statement.all();
      record(sql, args, result.meta);
      const row = result.results[0] as Record<string, unknown> | undefined;
      if (!row) return null;
      return column ? row[column] : row;
    },
    async all() {
      const result = await statement.all();
      record(sql, args, result.meta);
      return result;
    },
    async run() {
      const result = await statement.run();
      record(sql, args, result.meta);
      return result;
    },
    async raw(options?: { columnNames?: boolean }) {
      return statement.raw(options as { columnNames: true });
    },
  }) as unknown as D1PreparedStatement;

  return {
    prepare: (sql: string) => wrap(db.prepare(sql), sql),
    async batch(statements: D1PreparedStatement[]) {
      const inner = statements.map(statement => (statement as unknown as { [INNER]: D1PreparedStatement })[INNER]);
      const results = await db.batch(inner);
      results.forEach((result, index) => {
        const statement = statements[index] as unknown as { [SQL]: string; [ARGS]: unknown[] };
        record(statement[SQL], statement[ARGS], result.meta);
      });
      return results;
    },
    exec: (sql: string) => db.exec(sql),
    dump: () => db.dump(),
    withSession: () => { throw new Error('not supported'); },
  } as unknown as D1Database;
}

class MemoryBucket {
  objects = new Map<string, ArrayBuffer>();
  async put(key: string, body: BodyInit | null) {
    this.objects.set(key, await new Response(body).arrayBuffer());
    return { key, uploaded: new Date() };
  }
  async get(key: string) {
    const body = this.objects.get(key) ?? new TextEncoder().encode('<!doctype html><title>x</title>').buffer;
    return { body: new Response(body).body, size: body.byteLength, uploaded: new Date() };
  }
  async head(key: string) {
    return this.objects.has(key) || key.startsWith('sites/') ? { key, uploaded: new Date(0), size: 1 } : null;
  }
  async delete(keys: string | string[]) {
    for (const key of Array.isArray(keys) ? keys : [keys]) this.objects.delete(key);
  }
  async list() {
    return { objects: [], truncated: false };
  }
}

async function exec(sql: string) {
  await rawDb.prepare(sql).run();
}

async function seed() {
  for (const statement of SCHEMA.split(/;\s*\n(?=CREATE|--|\s*$)/)) {
    const sql = statement.split('\n').filter(line => !line.trim().startsWith('--')).join('\n').trim();
    if (!sql) continue;
    await rawDb.prepare(sql.endsWith('END') ? `${sql};` : sql).run();
  }
  const range = (count: number) => `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count})`;
  const total = SCALE.liveSites + SCALE.deletedSites + SCALE.draftSites;

  await exec(`${range(SCALE.users)} INSERT INTO users (id, github_username, email, tier)
    SELECT 'user' || i, 'user' || i, 'user' || i || '@example.com', CASE WHEN i % 8 = 0 THEN 'pro' ELSE 'free' END FROM n`);
  await exec(`UPDATE orgs SET plan = 'pro' WHERE id IN (SELECT 'porg_' || id FROM users WHERE tier = 'pro')`);
  // Sites: live published (some never expire), soft-deleted history, and drafts.
  await exec(`${range(total)} INSERT INTO sites (id, user_id, org_id, name, root_path, slug, size_bytes, file_count,
      expected_file_count, expires_at, published_at, created_at, last_activity_at, deleted_at)
    SELECT 'site' || i,
      CASE WHEN i % 10 = 0 THEN NULL ELSE 'user' || (i % ${SCALE.users} + 1) END,
      CASE WHEN i % 10 = 0 THEN NULL ELSE 'porg_user' || (i % ${SCALE.users} + 1) END,
      'Site ' || i, 'index.html', 'slug-' || i, 50000, ${SCALE.filesPerSite}, ${SCALE.filesPerSite},
      CASE
        WHEN i % 7 = 0 THEN NULL
        WHEN i <= ${SCALE.liveSites} THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+' || (i % 60 + 1) || ' days')
        ELSE strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-' || (i % 90 + 1) || ' days')
      END,
      CASE WHEN i > ${SCALE.liveSites + SCALE.deletedSites} THEN NULL ELSE datetime('now', '-' || (i % 90 + 1) || ' days') END,
      datetime('now', '-' || (i % 90 + 2) || ' days'),
      CASE WHEN i > ${SCALE.liveSites + SCALE.deletedSites} THEN datetime('now', '-1 hours') ELSE datetime('now', '-' || (i % 90 + 1) || ' days') END,
      CASE WHEN i > ${SCALE.liveSites} AND i <= ${SCALE.liveSites + SCALE.deletedSites} THEN datetime('now', '-' || (i % 90) || ' days') ELSE NULL END
    FROM n`);
  await exec(`${range(total * SCALE.filesPerSite)} INSERT INTO site_files (site_id, path, content_type, size_bytes, r2_key)
    SELECT 'site' || ((i - 1) / ${SCALE.filesPerSite} + 1),
      CASE WHEN (i - 1) % ${SCALE.filesPerSite} = 0 THEN 'index.html' ELSE 'assets/file-' || ((i - 1) % ${SCALE.filesPerSite}) || '.js' END,
      CASE WHEN (i - 1) % ${SCALE.filesPerSite} = 0 THEN 'text/html' ELSE 'text/javascript' END,
      1000, 'sites/site' || ((i - 1) / ${SCALE.filesPerSite} + 1) || '/objects/' || i FROM n`);
  await exec(`${range((SCALE.liveSites + SCALE.deletedSites) * SCALE.versionsPerSite)} INSERT INTO site_versions (id, site_id, number, root_path, size_bytes, file_count)
    SELECT 'ver' || i, 'site' || ((i - 1) / ${SCALE.versionsPerSite} + 1), (i - 1) % ${SCALE.versionsPerSite} + 1, 'index.html', 5000, ${SCALE.versionFilesPerVersion} FROM n`);
  // Deleted sites keep no versions once the hourly cleanup has run.
  await exec(`DELETE FROM site_versions WHERE site_id IN (SELECT id FROM sites WHERE deleted_at IS NOT NULL)`);
  await exec(`${range(SCALE.liveSites * SCALE.versionsPerSite * SCALE.versionFilesPerVersion / 1)} INSERT INTO site_version_files (version_id, path, r2_key, size_bytes, content_type)
    SELECT 'ver' || ((i - 1) / ${SCALE.versionFilesPerVersion} + 1), 'file-' || ((i - 1) % ${SCALE.versionFilesPerVersion}) || '.js',
      'sites/old/' || i, 1000, 'text/javascript' FROM n`);
  await exec(`${range(SCALE.liveSites * SCALE.visitDays * 2)} INSERT INTO site_visits (site_id, day, device, visits)
    SELECT 'site' || ((i - 1) / ${SCALE.visitDays * 2} + 1), date('now', '-' || (((i - 1) / 2) % ${SCALE.visitDays}) || ' days'),
      CASE WHEN i % 2 = 0 THEN 'mobile' ELSE 'desktop' END, 3 FROM n`);
  await exec(`INSERT INTO site_visit_marks (site_id, first_visit_at, last_visit_at)
    SELECT DISTINCT site_id, datetime('now', '-30 days'), datetime('now') FROM site_visits`);
  await exec(`${range(SCALE.events)} INSERT INTO events (id, name, user_id, site_id, properties, created_at)
    SELECT 'evt' || i, CASE i % 4 WHEN 0 THEN 'site_publish_started' WHEN 1 THEN 'site_publish_succeeded' WHEN 2 THEN 'site_first_served' ELSE 'login_completed' END,
      'user' || (i % ${SCALE.users} + 1), 'site' || (i % ${SCALE.liveSites} + 1), '{}', datetime('now', '-' || (i % 90) || ' days') FROM n`);
  await exec(`${range(200)} INSERT INTO events (id, name, site_id, properties) SELECT 'site_custom_slug:site' || (i * 7), 'site_custom_slug', 'site' || (i * 7), '{}' FROM n`);
  await exec(`${range(SCALE.uploads)} INSERT INTO uploads (id, user_id, org_id, filename, content_type, size_bytes, expires_at, created_at, deleted_at)
    SELECT 'up' || i, 'user' || (i % ${SCALE.users} + 1), 'porg_user' || (i % ${SCALE.users} + 1), 'f.pdf', 'application/pdf', 1000,
      strftime('%Y-%m-%dT%H:%M:%fZ', 'now', CASE WHEN i % 3 = 0 THEN '-' ELSE '+' END || (i % 40 + 1) || ' days'),
      datetime('now', '-' || (i % 60) || ' days'),
      CASE WHEN i % 3 = 0 THEN datetime('now', '-' || (i % 40) || ' days') ELSE NULL END FROM n`);
  await exec(`${range(SCALE.rateLimits)} INSERT INTO rate_limits (identifier, action, created_at)
    SELECT 'ip' || (i % 300), 'upload', datetime('now', '-' || (i % 110) || ' minutes') FROM n`);
  await exec(`${range(300)} INSERT INTO access_codes (id, resource_type, resource_id, email_hash, code_hash, expires_at)
    SELECT 'code' || i, 'site', 'site' || i, 'h' || i, 'c' || i, datetime('now', printf('%+d minutes', i % 20 - 10)) FROM n`);
  await exec(`${range(2_000)} INSERT INTO idempotency_keys (scope, owner, idempotency_key, status, response_json, expires_at)
    SELECT 'sites', 'user' || (i % ${SCALE.users} + 1), 'k' || i, 200, '{}', datetime('now', printf('%+d hours', i % 48 - 2)) FROM n`);
  await exec(`${range(100)} INSERT INTO auth_sessions (session_id, expires_at) SELECT 's' || i, datetime('now', printf('%+d minutes', i % 20 - 10)) FROM n`);
  await exec(`${range(300)} INSERT INTO site_access (site_id, mode, password_hash, password_salt)
    SELECT 'site' || (i * 3), 'password', 'hash', 'salt' FROM n`);
  await exec(`${range(800)} INSERT OR IGNORE INTO site_settings (site_id, presentation, keep_until)
    SELECT 'site' || (i * 2 + 1), CASE WHEN i % 5 = 0 THEN 'desktop' ELSE 'none' END, CASE WHEN i % 4 = 0 THEN '2027-06-01' ELSE NULL END FROM n`);
  await exec(`${range(600)} INSERT OR IGNORE INTO site_channels (user_id, org_id, channel, site_id)
    SELECT 'user' || ((i * 2 + 1) % ${SCALE.users} + 1), 'porg_user' || ((i * 2 + 1) % ${SCALE.users} + 1), 'chan' || i, 'site' || (i * 2 + 1) FROM n
    WHERE (i * 2 + 1) % 10 != 0`);
  await exec(`${range(60)} INSERT INTO custom_domains (hostname, user_id, org_id, channel, status)
    SELECT 'demo' || i || '.example.com', sc.user_id, sc.org_id, sc.channel, CASE WHEN i % 6 = 0 THEN 'pending_dns' ELSE 'active' END
    FROM n JOIN site_channels sc ON sc.rowid = n.i`);
  await exec(`${range(100)} INSERT INTO collections (id, user_id, org_id, slug, title, created_at)
    SELECT 'col' || i, 'user' || (i % ${SCALE.users} + 1), 'porg_user' || (i % ${SCALE.users} + 1), 'collection-' || i, 'C', datetime('now', '-' || i || ' days') FROM n`);
  await exec(`${range(400)} INSERT OR IGNORE INTO collection_sites (collection_id, site_id, position)
    SELECT 'col' || (i % 100 + 1), 'site' || i, i FROM n`);
  await exec(`ANALYZE`);
}

const ctx = () => {
  const pending: Promise<unknown>[] = [];
  return {
    pending,
    ctx: {
      waitUntil: (promise: Promise<unknown>) => { pending.push(promise.catch(() => {})); },
      passThroughOnException() {},
      props: {},
    } as unknown as ExecutionContext,
  };
};

const bucket = new MemoryBucket();
const env: Env = {
  DB: countingD1(rawDb),
  BUCKET: bucket as unknown as R2Bucket,
  BASE_URL: 'https://vanish.sh',
  SELF_HOSTED: 'false',
  DEFAULT_TIER: 'free',
  PRODUCT_EVENTS: 'false',
  CUSTOM_DOMAIN_FALLBACK_HOST: 'fallback.vanish.sh',
  ACCESS_EMAIL_FROM: 'Vanish <access@vanish.sh>',
  RESEND_API_KEY: 're_test',
  ACCESS_SESSION_SECRET: 'x'.repeat(32),
} as Env;

// Outbound calls (Resend) never leave the process.
globalThis.fetch = async () => new Response(JSON.stringify({ id: 'email' }), { status: 200, headers: { 'Content-Type': 'application/json' } });

async function fetchWorker(url: string, init: RequestInit = {}) {
  const { ctx: executionCtx, pending } = ctx();
  const response = await worker.fetch(new Request(url, init), env, executionCtx);
  await response.arrayBuffer();
  await Promise.all(pending);
  return response;
}

const BROWSER = {
  Accept: 'text/html,application/xhtml+xml',
  'Sec-Fetch-Dest': 'document',
  'Sec-Fetch-Mode': 'navigate',
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 Safari/605.1.15',
};
const CURL = { 'User-Agent': 'curl/8.5.0' };

interface Result { name: string; queries: number; read: number; written: number; status: number; top: Array<[string, SqlStats]>; plans: string[][] }
const results: Result[] = [];

async function measure(name: string, run: () => Promise<number>, repeat = 1) {
  counter = newCounter();
  let status = 0;
  for (let i = 0; i < repeat; i++) status = await run();
  const top = [...counter.bySql.entries()].sort((a, b) => b[1].read - a[1].read).slice(0, TOP);
  const plans: string[][] = [];
  if (args.has('plans')) {
    for (const [, stats] of top.slice(0, 3)) {
      if (stats.read < 50) continue;
      try {
        const { results: rows } = await rawDb.prepare(`EXPLAIN QUERY PLAN ${stats.sql}`).bind(...stats.args).all<{ detail: string }>();
        plans.push(rows.map(row => row.detail));
      } catch (error) {
        plans.push([`(no plan: ${(error as Error).message})`]);
      }
    }
  }
  results.push({
    plans,
    name,
    status,
    queries: Math.round(counter.queries / repeat),
    read: Math.round(counter.read / repeat),
    written: Math.round(counter.written / repeat),
    top,
  });
}

await seed();
const apiKey = 'vnsh_measure_key';
await rawDb.prepare(`INSERT INTO api_keys (key_hash, user_id, key_prefix, name, source) VALUES (?, 'user8', 'vnsh_measure', 'default', 'manual')`)
  .bind(await hashApiKey(apiKey)).run();

// Warm the per-isolate state (first-request work) without counting it.
await fetchWorker('https://slug-1.vanish.sh/', { headers: BROWSER });

// Public (link-mode) sites visited through their slug URL, either a site not
// requested before in this run or the same site again.
const publicSlugs = Array.from({ length: 400 }, (_, i) => i + 20).filter(i => i % 3 !== 0).map(i => `slug-${i}`);
let nextSlug = 0;
const freshSlug = () => publicSlugs[nextSlug++];
await measure('Page visit (browser), site not requested before', async () => (await fetchWorker(`https://${freshSlug()}.vanish.sh/`, { headers: BROWSER })).status, 10);
await fetchWorker('https://slug-2.vanish.sh/', { headers: BROWSER });
await measure('Page visit (browser), same site again', async () => (await fetchWorker('https://slug-2.vanish.sh/', { headers: BROWSER })).status, 10);
await measure('Asset request, same site again', async () => (await fetchWorker('https://slug-2.vanish.sh/assets/file-1.js', { headers: { 'User-Agent': BROWSER['User-Agent'] } })).status, 10);
await measure('Clean URL miss → 404 page (/missing)', async () => (await fetchWorker(`https://${freshSlug()}.vanish.sh/missing`, { headers: BROWSER })).status, 10);
await measure('Protected site gate (password)', async () => (await fetchWorker('https://slug-3.vanish.sh/', { headers: BROWSER })).status, 10);
await measure('Link check HEAD (curl), site not requested before', async () => (await fetchWorker(`https://${freshSlug()}.vanish.sh/`, { method: 'HEAD', headers: CURL })).status, 10);
await measure('Link check GET (curl), site not requested before', async () => (await fetchWorker(`https://${freshSlug()}.vanish.sh/`, { headers: CURL })).status, 10);
await measure('Link check GET (curl), same site again', async () => (await fetchWorker('https://slug-2.vanish.sh/', { headers: CURL })).status, 10);
await measure('Site health /.vanish/health', async () => (await fetchWorker('https://slug-2.vanish.sh/.vanish/health', { headers: CURL })).status, 10);
await measure('Site health of a deleted slug', async () => (await fetchWorker('https://vanish.sh/sites/slug-1500/health', { headers: CURL })).status, 10);
await measure('Custom domain visit, site not requested before', async () => (await fetchWorker('https://demo2.example.com/', { headers: BROWSER })).status);
await measure('Custom domain visit, same site again', async () => (await fetchWorker('https://demo2.example.com/', { headers: BROWSER })).status, 10);
await measure('/health', async () => (await fetchWorker('https://vanish.sh/health')).status, 10);
await measure('/health/ready', async () => (await fetchWorker('https://vanish.sh/health/ready')).status, 10);

let publishCount = 0;
await measure('Publish (create, 3 files, publish; authenticated)', async () => {
  publishCount++;
  const headers = { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', 'CF-Connecting-IP': `10.0.0.${publishCount}` };
  const created = await worker.fetch(new Request('https://vanish.sh/sites', {
    method: 'POST', headers, body: JSON.stringify({ rootPath: 'index.html', fileCount: 3, totalBytes: 30 }),
  }), env, ctx().ctx);
  const site = await created.json() as { id: string; token: string };
  for (const path of ['index.html', 'a.js', 'b.css']) {
    const uploaded = await fetchWorker(`https://vanish.sh/sites/${site.id}/files?path=${path}`, {
      method: 'PUT', headers: { ...headers, 'X-Site-Token': site.token, 'Content-Type': 'application/octet-stream', 'Content-Length': '10' }, body: '0123456789',
    });
    if (uploaded.status !== 200) throw new Error(`upload failed: ${uploaded.status}`);
  }
  const published = await worker.fetch(new Request(`https://vanish.sh/sites/${site.id}/publish`, {
    method: 'POST', headers: { ...headers, 'X-Site-Token': site.token }, body: '{}',
  }), env, ctx().ctx);
  if (published.status !== 200) console.error('publish failed', published.status, await published.text());
  return published.status;
}, 3);

// The first cleanup run works through the seeded backlog; later runs are the steady hourly cost.
// Some jobs only run at 00:00 UTC, so measure one run at another hour and one at midnight.
const HOUR = 3_600_000;
const atUtcHour = (hour: number) => {
  const now = Date.now();
  const offset = ((hour - new Date(now).getUTCHours() + 24) % 24) * HOUR;
  return now + (offset > 12 * HOUR ? offset - 24 * HOUR : offset);
};
await handleCleanup(env, atUtcHour(12));
await measure('Hourly cleanup cron (steady state)', async () => { await handleCleanup(env, atUtcHour(12)); return 200; });
await measure('Cleanup cron at 00:00 UTC', async () => { await handleCleanup(env, atUtcHour(0)); return 200; });

// `--migration=0009_sites_slug_index.sql`: rows a migration writes on this data set.
// Indexes it creates are dropped first, so the run builds them like production would.
for (const file of (args.get('migration') ?? '').split(',').filter(Boolean)) {
  const sql = readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8');
  for (const [, index] of sql.matchAll(/CREATE INDEX IF NOT EXISTS (\w+)/g)) {
    await rawDb.prepare(`DROP INDEX IF EXISTS ${index}`).run();
  }
  await measure(`Migration ${file}`, async () => {
    for (const statement of sql.split(';').map(part => part.split('\n').filter(line => !line.trim().startsWith('--')).join('\n').trim()).filter(Boolean)) {
      record(statement, [], (await rawDb.prepare(statement).run()).meta);
    }
    return 200;
  });
}

await mf.dispose();

// Daily volume assumptions for the ranking (no production metrics available here).
const DAILY: Record<string, number> = {
  'Page visit (browser), site not requested before': 8_000,
  'Page visit (browser), same site again': 12_000,
  'Asset request, same site again': 100_000,
  'Clean URL miss → 404 page (/missing)': 2_000,
  'Protected site gate (password)': 500,
  'Link check HEAD (curl), site not requested before': 5_000,
  'Link check GET (curl), site not requested before': 3_000,
  'Link check GET (curl), same site again': 2_000,
  'Site health /.vanish/health': 5_000,
  'Site health of a deleted slug': 500,
  'Custom domain visit, site not requested before': 2_000,
  'Custom domain visit, same site again': 3_000,
  '/health': 2_880,
  '/health/ready': 1_440,
  'Publish (create, 3 files, publish; authenticated)': 300,
  'Hourly cleanup cron (steady state)': 23,
  'Cleanup cron at 00:00 UTC': 1,
};

const format = (value: number) => value.toLocaleString('en-US');
console.log('\n| Request | Status | Queries | Rows read | Rows written | Assumed/day | Rows read/day | Rows written/day |');
console.log('|---|---:|---:|---:|---:|---:|---:|---:|');
for (const result of [...results].sort((a, b) => b.read * (DAILY[b.name] ?? 0) - a.read * (DAILY[a.name] ?? 0))) {
  const perDay = DAILY[result.name] ?? 0;
  console.log(`| ${result.name} | ${result.status} | ${result.queries} | ${format(result.read)} | ${format(result.written)} | ${format(perDay)} | ${format(result.read * perDay)} | ${format(result.written * perDay)} |`);
}
const totalRead = results.reduce((sum, result) => sum + result.read * (DAILY[result.name] ?? 0), 0);
const totalWritten = results.reduce((sum, result) => sum + result.written * (DAILY[result.name] ?? 0), 0);
console.log(`\nTotal per day: ${format(totalRead)} rows read, ${format(totalWritten)} rows written.`);

if (args.has('details') || args.has('plans')) {
  for (const result of results) {
    console.log(`\n## ${result.name}`);
    for (const [sql, stats] of result.top) {
      if (stats.read === 0 && stats.written === 0) continue;
      console.log(`- ${format(stats.read)} read / ${format(stats.written)} written (${stats.calls}x): ${sql}`);
    }
    for (const plan of result.plans) console.log(`  plan: ${plan.join(' | ')}`);
  }
}
