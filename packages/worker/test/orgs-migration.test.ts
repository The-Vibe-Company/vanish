import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import worker from '../src/index.js';
import { hashApiKey } from '../src/lib/api-key.js';
import type { Env } from '../src/types.js';
import { migratedSqlite, migrationFiles, SCHEMA, wrapSqliteD1 } from './helpers/sqlite-d1.js';

const ORGS_MIGRATION = readFileSync(new URL('../migrations/0006_orgs.sql', import.meta.url), 'utf8');
const STAN_KEY = 'vnsh_stan_cli_key';
const STAN_WEB_KEY = 'vnsh_stan_web_key';
const FRED_KEY = 'vnsh_fred_cli_key';

describe('migration 0006_orgs', () => {
  let db: DatabaseSync;

  beforeEach(() => {
    db = migratedSqlite('0005');
  });

  afterEach(() => {
    db.close();
  });

  it('keeps listings, tier, quota, channels and domains unchanged for pre-existing users', async () => {
    await seedLegacyFixture(db);
    const before = legacySnapshot(db);

    db.exec(ORGS_MIGRATION);

    const env = workerEnv(db);
    const call = (key: string, path: string) => worker.fetch(
      new Request(`https://vanish.sh${path}`, { headers: { Authorization: `Bearer ${key}` } }),
      env,
      { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext,
    );

    for (const key of [STAN_KEY, STAN_WEB_KEY]) {
      const me = await (await call(key, '/me')).json() as Record<string, any>;
      expect(me.tier).toBe('pro');
      expect(me.org).toMatchObject({ slug: '~stan', personal: true, plan: 'pro', role: 'owner' });
      expect(me.limits.maxTotalStorage).toBe(10 * 1024 * 1024 * 1024);
      expect(me.stats.total_bytes).toBe(before.stan.quotaBytes);
      expect(me.stats.total_sites).toBe(before.stan.siteIds.length);

      const sites = await (await call(key, '/sites')).json() as { sites: Array<{ id: string }> };
      expect(sites.sites.map(site => site.id)).toEqual(before.stan.siteIds);

      const uploads = await (await call(key, '/uploads')).json() as { uploads: Array<{ id: string }> };
      expect(uploads.uploads.map(upload => upload.id)).toEqual(before.stan.uploadIds);

      const bundles = await (await call(key, '/bundles')).json() as { bundles: Array<{ id: string }> };
      expect(bundles.bundles.map(bundle => bundle.id)).toEqual(before.stan.bundleIds);

      const channel = await (await call(key, '/sites/channels/client-demo')).json() as { site: { id: string } };
      expect(channel.site.id).toBe(before.stan.channelSiteId);

      const domains = await (await call(key, '/domains')).json() as {
        domains: Array<{ hostname: string }>;
        reservation: { hostname: string } | null;
        limit: number;
        routeLimit: number;
      };
      expect(domains.domains.map(domain => domain.hostname).sort()).toEqual(before.stan.domainHosts);
      expect(domains.reservation?.hostname).toBe(before.stan.reservation);
      expect(domains).toMatchObject({ limit: 1, routeLimit: 20 });
    }

    const fredMe = await (await call(FRED_KEY, '/me')).json() as Record<string, any>;
    expect(fredMe).toMatchObject({ tier: 'free', org: { slug: '~fred', plan: 'free' } });
    expect(fredMe.stats.total_bytes).toBe(before.fred.quotaBytes);
    const fredSites = await (await call(FRED_KEY, '/sites')).json() as { sites: Array<{ id: string }> };
    expect(fredSites.sites.map(site => site.id)).toEqual(before.fred.siteIds);

    // The custom domain keeps serving the channel's site.
    const served = await worker.fetch(
      new Request('https://preview.example.com/'),
      workerEnv(db, { CUSTOM_DOMAIN_FALLBACK_HOST: 'fallback.vanish.sh', CLOUDFLARE_API_TOKEN: 't', CLOUDFLARE_ZONE_ID: 'z' }),
      { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext,
    );
    expect(served.status).toBe(200);
    expect(await served.text()).toBe('<h1>channel</h1>');

    // Personal orgs mirror the user (plan + Stripe ids); everything was backfilled.
    expect(db.prepare("SELECT slug, plan, personal, stripe_customer_id FROM orgs WHERE id = 'porg_stan'").get())
      .toEqual({ slug: '~stan', plan: 'pro', personal: 1, stripe_customer_id: 'cus_stan' });
    for (const table of ['api_keys', 'uploads', 'sites', 'site_channels', 'custom_domains', 'domain_reservations', 'bundles', 'collections']) {
      expect(db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id IS NOT NULL AND org_id IS NULL`).get(), table)
        .toEqual({ n: 0 });
    }
    expect(db.prepare("SELECT COUNT(*) AS n FROM sites WHERE user_id IS NULL AND org_id IS NOT NULL").get()).toEqual({ n: 0 });
  });

  it('seeds the unlimited TVC org with StanGirard as owner', async () => {
    await seedLegacyFixture(db);
    db.exec(ORGS_MIGRATION);

    expect(db.prepare("SELECT id, name, plan, personal FROM orgs WHERE slug = 'tvc'").get())
      .toEqual({ id: 'org_tvc', name: 'The Vibe Company', plan: 'unlimited', personal: 0 });
    expect(db.prepare("SELECT user_id, role FROM org_members WHERE org_id = 'org_tvc'").all())
      .toEqual([{ user_id: 'stan', role: 'owner' }]);
  });

  it('seeds TVC without members when StanGirard has not signed up', () => {
    db.prepare("INSERT INTO users (id, github_username, tier) VALUES ('fred', 'fred', 'free')").run();
    db.exec(ORGS_MIGRATION);

    expect(db.prepare("SELECT plan FROM orgs WHERE slug = 'tvc'").get()).toEqual({ plan: 'unlimited' });
    expect(db.prepare("SELECT COUNT(*) AS n FROM org_members WHERE org_id = 'org_tvc'").get()).toEqual({ n: 0 });
  });

  it('attributes rows written by the previous worker (no org_id) to the personal org', async () => {
    db.exec(ORGS_MIGRATION);

    // Exactly the statements the currently deployed code issues.
    db.prepare("INSERT INTO users (id, github_id, github_username, email, tier) VALUES ('new', 7, 'newbie', 'n@example.com', 'free')").run();
    db.prepare("INSERT INTO api_keys (key_hash, user_id, key_prefix, name, source) VALUES ('h-new', 'new', 'vnsh_new', 'cli', 'cli')").run();
    db.prepare("INSERT INTO uploads (id, user_id, filename, content_type, size_bytes, expires_at) VALUES ('u-new', 'new', 'a.png', 'image/png', 3, NULL)").run();
    db.prepare("INSERT INTO sites (id, user_id, name, root_path, slug, upload_token, size_bytes, file_count, expected_file_count, expires_at) VALUES ('s-new', 'new', 'n', 'index.html', 'new-site', 't', 0, 0, 1, NULL)").run();
    db.prepare("INSERT OR REPLACE INTO site_channels (user_id, channel, site_id, updated_at) VALUES ('new', 'demo', 's-new', datetime('now'))").run();
    db.prepare("INSERT OR REPLACE INTO site_channels (user_id, channel, site_id, updated_at) VALUES ('new', 'demo', 's-new', datetime('now'))").run();
    db.prepare("INSERT INTO bundles (id, user_id, name, upload_token, size_bytes, file_count, expected_file_count, expires_at) VALUES ('b-new', 'new', 'b', 't', 0, 0, 1, NULL)").run();
    db.prepare("INSERT INTO collections (id, user_id, slug, title) VALUES ('c-new', 'new', 'col', 'Col')").run();
    db.prepare("INSERT INTO sites (id, user_id, name, root_path, size_bytes, file_count, expected_file_count) VALUES ('anon', NULL, 'a', 'index.html', 0, 0, 1)").run();

    expect(db.prepare("SELECT slug, plan, personal FROM orgs WHERE id = 'porg_new'").get())
      .toEqual({ slug: '~new', plan: 'free', personal: 1 });
    expect(db.prepare("SELECT role FROM org_members WHERE org_id = 'porg_new' AND user_id = 'new'").get())
      .toEqual({ role: 'owner' });
    for (const [table, where] of [
      ['api_keys', "key_hash = 'h-new'"],
      ['uploads', "id = 'u-new'"],
      ['sites', "id = 's-new'"],
      ['site_channels', "channel = 'demo'"],
      ['bundles', "id = 'b-new'"],
      ['collections', "id = 'c-new'"],
    ]) {
      expect(db.prepare(`SELECT org_id FROM ${table} WHERE ${where}`).get(), table).toEqual({ org_id: 'porg_new' });
    }
    expect(db.prepare("SELECT org_id FROM sites WHERE id = 'anon'").get()).toEqual({ org_id: null });

    // Billing still writes users.tier: the personal plan follows…
    db.prepare("UPDATE users SET tier = 'pro', stripe_customer_id = 'cus_new' WHERE id = 'new'").run();
    expect(db.prepare("SELECT plan, stripe_customer_id FROM orgs WHERE id = 'porg_new'").get())
      .toEqual({ plan: 'pro', stripe_customer_id: 'cus_new' });
    // …but never downgrades an ops-assigned unlimited plan.
    db.prepare("UPDATE orgs SET plan = 'unlimited' WHERE id = 'porg_new'").run();
    db.prepare("UPDATE users SET tier = 'free' WHERE id = 'new'").run();
    expect(db.prepare("SELECT plan FROM orgs WHERE id = 'porg_new'").get()).toEqual({ plan: 'unlimited' });
  });

  it('enforces domain ownership and limits per org in the database', () => {
    db.exec(ORGS_MIGRATION);
    db.exec(`
      INSERT INTO users (id, tier) VALUES ('a', 'pro'), ('b', 'pro'), ('x', 'pro');
      INSERT INTO orgs (id, slug, name, plan) VALUES ('org_team', 'team', 'Team', 'pro'), ('org_big', 'big', 'Big', 'unlimited');
      INSERT INTO org_members (org_id, user_id, role) VALUES ('org_team', 'a', 'owner'), ('org_team', 'b', 'member'), ('org_big', 'a', 'owner');
    `);
    const reserve = (slug: string, userId: string, orgId: string | null) => db.prepare(`
      INSERT INTO domain_reservations (hostname, slug, user_id, org_id) VALUES (?, ?, ?, ?)
    `).run(`${slug}.vanish.sh`, slug, userId, orgId);
    const route = (hostname: string, userId: string, orgId: string | null, parent: string | null, managed: 0 | 1) => db.prepare(`
      INSERT INTO custom_domains (hostname, user_id, org_id, channel, parent_hostname, managed_dns) VALUES (?, ?, ?, 'demo', ?, ?)
    `).run(hostname, userId, orgId, parent, managed);

    // One namespace per org, but a user may hold one in several orgs.
    reserve('team', 'a', 'org_team');
    reserve('apersonal', 'a', null);
    reserve('big', 'a', 'org_big');
    expect(() => reserve('team2', 'b', 'org_team')).toThrow(/UNIQUE/);

    // Any member routes under the org namespace; outsiders cannot.
    route('one.team.vanish.sh', 'b', 'org_team', 'team.vanish.sh', 1);
    expect(() => route('steal.team.vanish.sh', 'x', null, 'team.vanish.sh', 1)).toThrow(/domain_parent_not_owned/);

    // 20 routes on Pro, 500 on unlimited.
    for (let index = 1; index < 20; index++) route(`r${index}.team.vanish.sh`, 'a', 'org_team', 'team.vanish.sh', 1);
    expect(() => route('r20.team.vanish.sh', 'b', 'org_team', 'team.vanish.sh', 1)).toThrow(/domain_route_limit_exceeded/);
    for (let index = 0; index < 25; index++) route(`r${index}.big.vanish.sh`, 'a', 'org_big', 'big.vanish.sh', 1);

    // One custom domain on Pro, more on unlimited.
    route('team.example.com', 'a', 'org_team', null, 0);
    expect(() => route('team2.example.com', 'b', 'org_team', null, 0)).toThrow(/domain_limit_exceeded/);
    route('big.example.com', 'a', 'org_big', null, 0);
    route('big2.example.com', 'a', 'org_big', null, 0);

    // A parent with live children in the org cannot disappear.
    expect(() => db.prepare("DELETE FROM domain_reservations WHERE hostname = 'team.vanish.sh'").run())
      .toThrow(/domain_parent_not_empty/);
  });

  it('matches schema.sql after replaying every migration', () => {
    db.exec(ORGS_MIGRATION);
    for (const file of migrationFiles().filter(name => name.slice(0, 4) > '0006')) {
      db.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
    }
    const fresh = new DatabaseSync(':memory:');
    try {
      fresh.exec(SCHEMA);
      for (const type of ['table', 'index', 'trigger'] as const) {
        expect(objects(db, type), type).toEqual(objects(fresh, type));
      }
      // Tables created (or rebuilt) by 0006 match exactly; for tables it
      // altered, the added columns match. (Older migrations already drift
      // from schema.sql on unrelated columns, e.g. sites.last_activity_at.)
      for (const name of ['orgs', 'org_members', 'org_invites', 'domain_reservations']) {
        expect(columns(db, name), name).toEqual(columns(fresh, name));
      }
      const added: Record<string, string[]> = {
        users: ['current_org_id'],
        api_keys: ['org_id', 'kind'],
        uploads: ['org_id'],
        sites: ['org_id'],
        site_channels: ['org_id'],
        custom_domains: ['org_id'],
        bundles: ['org_id'],
        collections: ['org_id'],
      };
      for (const [table, names] of Object.entries(added)) {
        const pick = (rows: unknown[][]) => rows.filter(row => names.includes(String(row[0])));
        expect(pick(columns(db, table)), table).toEqual(pick(columns(fresh, table)));
        expect(pick(columns(db, table)), table).toHaveLength(names.length);
      }
      for (const name of objects(db, 'trigger')) {
        expect(triggerSql(db, name), name).toBe(triggerSql(fresh, name));
      }
    } finally {
      fresh.close();
    }
  });
});

async function seedLegacyFixture(db: DatabaseSync): Promise<void> {
  db.exec(`
    INSERT INTO users (id, github_id, github_username, email, tier, stripe_customer_id, stripe_subscription_id)
    VALUES ('stan', 1, 'StanGirard', 'stan@example.com', 'pro', 'cus_stan', 'sub_stan'),
           ('fred', 2, 'fred', 'fred@example.com', 'free', NULL, NULL);

    INSERT INTO sites (id, user_id, name, root_path, slug, size_bytes, file_count, expected_file_count, published_at, expires_at, created_at)
    VALUES ('s-live', 'stan', 'Live', 'index.html', 'stan-live', 1000, 1, 1, datetime('now'), datetime('now', '+20 days'), '2026-01-01 00:00:01'),
           ('s-chan', 'stan', 'Channel', 'index.html', NULL, 2000, 1, 1, datetime('now'), datetime('now', '+20 days'), '2026-01-01 00:00:02'),
           ('s-draft', 'stan', 'Draft', 'index.html', NULL, 300, 1, 2, NULL, datetime('now', '+20 days'), '2026-01-01 00:00:03'),
           ('s-old', 'stan', 'Expired', 'index.html', NULL, 999999, 1, 1, datetime('now', '-3 days'), datetime('now', '-1 day'), '2026-01-01 00:00:04'),
           ('s-del', 'stan', 'Deleted', 'index.html', NULL, 999999, 1, 1, datetime('now'), datetime('now', '+1 day'), '2026-01-01 00:00:05'),
           ('f-site', 'fred', 'Fred', 'index.html', NULL, 50, 1, 1, datetime('now'), datetime('now', '+1 day'), '2026-01-01 00:00:06'),
           ('anon', NULL, 'Anon', 'index.html', NULL, 10, 1, 1, datetime('now'), datetime('now', '+1 day'), '2026-01-01 00:00:07');
    UPDATE sites SET deleted_at = datetime('now') WHERE id = 's-del';
    INSERT INTO site_files (site_id, path, content_type, size_bytes, r2_key)
    VALUES ('s-chan', 'index.html', 'text/html', 16, 'sites/s-chan/objects/1');
    INSERT INTO site_channels (user_id, channel, site_id) VALUES ('stan', 'client-demo', 's-chan');

    INSERT INTO uploads (id, user_id, filename, content_type, size_bytes, expires_at, created_at)
    VALUES ('up-1', 'stan', 'a.pdf', 'application/pdf', 4000, datetime('now', '+5 days'), '2026-01-01 00:00:01'),
           ('up-2', 'stan', 'b.png', 'image/png', 500, datetime('now', '+5 days'), '2026-01-01 00:00:02'),
           ('up-f', 'fred', 'c.png', 'image/png', 70, datetime('now', '+1 day'), '2026-01-01 00:00:03');
    INSERT INTO bundles (id, user_id, name, size_bytes, file_count, expected_file_count, published_at, expires_at, created_at)
    VALUES ('b-1', 'stan', 'Bundle', 600, 1, 1, datetime('now'), datetime('now', '+5 days'), '2026-01-01 00:00:01');
    INSERT INTO collections (id, user_id, slug, title) VALUES ('col-1', 'stan', 'tender', 'Tender');

    INSERT INTO domain_reservations (hostname, slug, user_id) VALUES ('stanns.vanish.sh', 'stanns', 'stan');
    INSERT INTO custom_domains (hostname, user_id, channel, parent_hostname, managed_dns, status)
    VALUES ('preview.example.com', 'stan', 'client-demo', NULL, 0, 'active'),
           ('demo.stanns.vanish.sh', 'stan', 'client-demo', 'stanns.vanish.sh', 1, 'active');
  `);
  const keys: Array<[string, string, string]> = [[STAN_KEY, 'stan', 'cli'], [STAN_WEB_KEY, 'stan', 'web'], [FRED_KEY, 'fred', 'cli']];
  for (const [key, userId, source] of keys) {
    db.prepare('INSERT INTO api_keys (key_hash, user_id, key_prefix, name, source) VALUES (?, ?, ?, ?, ?)')
      .run(await hashApiKey(key), userId, key.slice(0, 12), source, source);
  }
}

/** What the pre-org worker returned for each user, computed with its per-user queries. */
function legacySnapshot(db: DatabaseSync) {
  const active = "deleted_at IS NULL AND (expires_at IS NULL OR datetime(expires_at) > datetime('now'))";
  const ids = (sql: string, userId: string) => (db.prepare(sql).all(userId) as Array<{ id: string }>).map(row => row.id);
  const sum = (table: string, userId: string) =>
    (db.prepare(`SELECT COALESCE(SUM(size_bytes), 0) AS n FROM ${table} WHERE user_id = ? AND ${active}`).get(userId) as { n: number }).n;
  const forUser = (userId: string) => ({
    siteIds: ids(`SELECT id FROM sites WHERE user_id = ? AND ${active} ORDER BY created_at DESC`, userId),
    uploadIds: ids(`SELECT id FROM uploads WHERE user_id = ? AND ${active} ORDER BY created_at DESC`, userId),
    bundleIds: ids(`SELECT id FROM bundles WHERE user_id = ? AND ${active} ORDER BY created_at DESC`, userId),
    quotaBytes: sum('uploads', userId) + sum('sites', userId) + sum('bundles', userId),
    channelSiteId: (db.prepare('SELECT site_id FROM site_channels WHERE user_id = ? AND channel = ?').get(userId, 'client-demo') as { site_id: string } | undefined)?.site_id,
    domainHosts: (db.prepare("SELECT hostname FROM custom_domains WHERE user_id = ? AND status != 'deleting' ORDER BY hostname").all(userId) as Array<{ hostname: string }>).map(row => row.hostname),
    reservation: (db.prepare('SELECT hostname FROM domain_reservations WHERE user_id = ?').get(userId) as { hostname: string } | undefined)?.hostname,
  });
  const snapshot = { stan: forUser('stan'), fred: forUser('fred') };
  // Sanity: the fixture exercises every filter.
  expect(snapshot.stan.siteIds).toEqual(['s-draft', 's-chan', 's-live']);
  expect(snapshot.stan.quotaBytes).toBe(1000 + 2000 + 300 + 4000 + 500 + 600);
  return snapshot;
}

function workerEnv(db: DatabaseSync, extra: Partial<Env> = {}): Env {
  return {
    DB: wrapSqliteD1(db),
    BUCKET: {
      get: async () => ({ body: new Response('<h1>channel</h1>').body }),
    } as unknown as R2Bucket,
    BASE_URL: 'https://vanish.sh',
    SELF_HOSTED: 'false',
    DEFAULT_TIER: 'free',
    ...extra,
  };
}

function objects(db: DatabaseSync, type: 'table' | 'index' | 'trigger'): string[] {
  return (db.prepare(`
    SELECT name FROM sqlite_master WHERE type = ? AND name NOT LIKE 'sqlite_%' ORDER BY name
  `).all(type) as Array<{ name: string }>).map(row => row.name);
}

function columns(db: DatabaseSync, table: string) {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<Record<string, unknown>>)
    .map(row => [row.name, row.type, row.notnull, row.dflt_value, row.pk])
    // Older ALTER TABLE migrations already append columns in a different order.
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
}

function triggerSql(db: DatabaseSync, name: string): string {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(name) as { sql: string };
  return row.sql.replace(/\s+/g, ' ').trim();
}
