import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import worker from '../src/index.js';
import { hashApiKey } from '../src/lib/api-key.js';
import {
  isSlugClaimConflictError,
  isSlugTombstoneConflictError,
} from '../src/lib/slug-namespace.js';
import type { Env } from '../src/types.js';
import { createSqliteD1, migratedSqlite, migrationFiles, SCHEMA, wrapSqliteD1 } from './helpers/sqlite-d1.js';

const MIGRATION_0007 = readFileSync(
  new URL('../migrations/0007_slug_namespace_triggers.sql', import.meta.url),
  'utf8',
);

const CTX = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

function createEnv(db: D1Database): Env {
  const objects = new Map<string, { body: string; contentType: string }>();
  const bucket = {
    async put(key: string, value: ArrayBuffer | string, options?: { httpMetadata?: { contentType?: string } }) {
      const body = typeof value === 'string' ? value : new TextDecoder().decode(value);
      objects.set(key, { body, contentType: options?.httpMetadata?.contentType ?? 'text/html' });
    },
    async get(key: string) {
      const found = objects.get(key);
      if (!found) return null;
      return {
        body: new Response(found.body).body,
        size: found.body.length,
        httpMetadata: { contentType: found.contentType },
      };
    },
    async delete(key: string | string[]) {
      for (const k of Array.isArray(key) ? key : [key]) objects.delete(k);
    },
  } as unknown as R2Bucket;

  return {
    DB: db,
    BUCKET: bucket,
    BASE_URL: 'https://vanish.sh',
    SELF_HOSTED: 'false',
    DEFAULT_TIER: 'free',
    CUSTOM_DOMAIN_FALLBACK_HOST: 'fallback.vanish.sh',
    CLOUDFLARE_API_TOKEN: 'test-token',
    CLOUDFLARE_ZONE_ID: 'test-zone',
  };
}

function listObjects(db: DatabaseSync, type: 'table' | 'index' | 'trigger'): string[] {
  return (db.prepare(`
    SELECT name FROM sqlite_master WHERE type = ? AND name NOT LIKE 'sqlite_%' ORDER BY name
  `).all(type) as Array<{ name: string }>).map(row => row.name);
}

function triggerSql(db: DatabaseSync, name: string): string {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(name) as { sql: string };
  return row.sql.replace(/\s+/g, ' ').trim();
}

describe('migration 0007_slug_namespace_triggers', () => {
  describe('direct SQL cross-table trigger enforcement (app checks bypassed)', () => {
    let db: DatabaseSync;

    beforeEach(() => {
      db = migratedSqlite();
      db.exec(`
        INSERT INTO users (id, github_username, tier) VALUES ('u1', 'alice', 'pro'), ('u2', 'bob', 'pro');
        UPDATE orgs SET plan = 'pro' WHERE id IN ('porg_u1', 'porg_u2');
      `);
    });

    afterEach(() => {
      db.close();
    });

    const insertSite = (id: string, slug: string | null, deletedAt: string | null = null) =>
      db.prepare(`
        INSERT INTO sites (id, user_id, org_id, name, root_path, slug, size_bytes, file_count, expected_file_count, deleted_at)
        VALUES (?, 'u1', 'porg_u1', 'Site', 'index.html', ?, 10, 1, 1, ?)
      `).run(id, slug, deletedAt);

    const insertCollection = (id: string, slug: string | null, deletedAt: string | null = null) =>
      db.prepare(`
        INSERT INTO collections (id, user_id, org_id, slug, title, deleted_at)
        VALUES (?, 'u1', 'porg_u1', ?, 'Col', ?)
      `).run(id, slug, deletedAt);

    const insertReservation = (slug: string, userId = 'u1', orgId = 'porg_u1') =>
      db.prepare(`
        INSERT INTO domain_reservations (hostname, slug, user_id, org_id)
        VALUES (?, ?, ?, ?)
      `).run(`${slug}.vanish.sh`, slug, userId, orgId);

    it('refuses site ↔ collection duplicates in both orders on INSERT and UPDATE', () => {
      // Order 1: live site exists (id + slug) -> collection INSERT and UPDATE refused
      insertSite('site-id-1', 'site-slug-1');

      expect(() => insertCollection('col-a', 'site-slug-1')).toThrow(/vanish_slug_claim_conflict/);
      expect(() => insertCollection('col-b', 'site-id-1')).toThrow(/vanish_slug_claim_conflict/);
      expect(() => insertCollection('site-slug-1', 'other-slug')).toThrow(/vanish_slug_claim_conflict/);
      expect(() => insertCollection('site-id-1', null)).toThrow(/vanish_slug_claim_conflict/);

      insertCollection('col-ok', 'col-slug-ok');
      expect(() => db.prepare('UPDATE collections SET slug = ? WHERE id = ?').run('site-slug-1', 'col-ok'))
        .toThrow(/vanish_slug_claim_conflict/);
      expect(() => db.prepare('UPDATE collections SET slug = ? WHERE id = ?').run('site-id-1', 'col-ok'))
        .toThrow(/vanish_slug_claim_conflict/);
      expect(() => db.prepare('UPDATE collections SET id = ? WHERE id = ?').run('site-slug-1', 'col-ok'))
        .toThrow(/vanish_slug_claim_conflict/);

      // Order 2: live collection exists (id + slug) -> site INSERT and UPDATE refused
      expect(() => insertSite('site-x', 'col-slug-ok')).toThrow(/vanish_slug_claim_conflict/);
      expect(() => insertSite('site-y', 'col-ok')).toThrow(/vanish_slug_claim_conflict/);
      expect(() => insertSite('col-slug-ok', 'free-slug')).toThrow(/vanish_slug_claim_conflict/);
      expect(() => insertSite('col-ok', null)).toThrow(/vanish_slug_claim_conflict/);

      insertSite('site-free', null);
      expect(() => db.prepare('UPDATE sites SET slug = ? WHERE id = ?').run('col-slug-ok', 'site-free'))
        .toThrow(/vanish_slug_claim_conflict/);
      expect(() => db.prepare('UPDATE sites SET slug = ? WHERE id = ?').run('col-ok', 'site-free'))
        .toThrow(/vanish_slug_claim_conflict/);
      expect(() => db.prepare('UPDATE sites SET id = ? WHERE id = ?').run('col-slug-ok', 'site-free'))
        .toThrow(/vanish_slug_claim_conflict/);
    });

    it('refuses collection ↔ domain_reservation duplicates in both orders on INSERT and UPDATE', () => {
      // Order 1: domain reservation exists -> collection INSERT and UPDATE refused
      insertReservation('studio', 'u1', 'porg_u1');

      expect(() => insertCollection('col-1', 'studio')).toThrow(/vanish_slug_claim_conflict/);
      expect(() => insertCollection('studio', 'free-col-slug')).toThrow(/vanish_slug_claim_conflict/);
      expect(() => insertCollection('studio', null)).toThrow(/vanish_slug_claim_conflict/);

      insertCollection('col-live', 'live-col-slug');
      expect(() => db.prepare('UPDATE collections SET slug = ? WHERE id = ?').run('studio', 'col-live'))
        .toThrow(/vanish_slug_claim_conflict/);
      expect(() => db.prepare('UPDATE collections SET id = ? WHERE id = ?').run('studio', 'col-live'))
        .toThrow(/vanish_slug_claim_conflict/);

      // Order 2: live collection exists -> domain reservation INSERT and UPDATE refused
      expect(() => insertReservation('live-col-slug', 'u2', 'porg_u2')).toThrow(/vanish_slug_claim_conflict/);
      expect(() => insertReservation('col-live', 'u2', 'porg_u2')).toThrow(/vanish_slug_claim_conflict/);

      insertReservation('agency', 'u2', 'porg_u2');
      expect(() => db.prepare('UPDATE domain_reservations SET slug = ? WHERE hostname = ?')
        .run('live-col-slug', 'agency.vanish.sh')).toThrow(/vanish_slug_claim_conflict/);
      expect(() => db.prepare('UPDATE domain_reservations SET slug = ? WHERE hostname = ?')
        .run('col-live', 'agency.vanish.sh')).toThrow(/vanish_slug_claim_conflict/);
    });

    it('refuses site ↔ domain_reservation duplicates in both orders on INSERT and UPDATE', () => {
      insertSite('site-id-2', 'site-slug-2');
      expect(() => insertReservation('site-id-2', 'u1', 'porg_u1')).toThrow(/namespace_site_claim_conflict/);
      expect(() => insertReservation('site-slug-2', 'u1', 'porg_u1')).toThrow(/namespace_site_claim_conflict/);

      insertReservation('brand', 'u1', 'porg_u1');
      expect(() => insertSite('brand', null)).toThrow(/site_namespace_claim_conflict/);
      expect(() => insertSite('site-other', 'brand')).toThrow(/site_namespace_claim_conflict/);

      expect(() => db.prepare('UPDATE sites SET slug = ? WHERE id = ?').run('brand', 'site-id-2'))
        .toThrow(/site_namespace_claim_conflict/);
      expect(() => db.prepare('UPDATE domain_reservations SET slug = ? WHERE hostname = ?')
        .run('site-slug-2', 'brand.vanish.sh')).toThrow(/namespace_site_claim_conflict/);
    });

    it('refuses same-table id/slug collisions for collections and sites on INSERT and UPDATE', () => {
      insertCollection('col-alpha', 'col-beta');
      expect(() => insertCollection('col-gamma', 'col-beta')).toThrow(/vanish_slug_claim_conflict/);
      expect(() => insertCollection('col-gamma', 'col-alpha')).toThrow(/vanish_slug_claim_conflict/);
      expect(() => insertCollection('col-beta', 'col-delta')).toThrow(/vanish_slug_claim_conflict/);

      insertCollection('col-delta', 'col-epsilon');
      expect(() => db.prepare('UPDATE collections SET slug = ? WHERE id = ?').run('col-beta', 'col-delta'))
        .toThrow(/vanish_slug_claim_conflict/);
      expect(() => db.prepare('UPDATE collections SET slug = ? WHERE id = ?').run('col-alpha', 'col-delta'))
        .toThrow(/vanish_slug_claim_conflict/);

      // Self-update keeping own slug or setting slug = own id is allowed
      db.prepare('UPDATE collections SET title = ?, slug = ? WHERE id = ?').run('Renamed', 'col-epsilon', 'col-delta');
      db.prepare('UPDATE collections SET slug = ? WHERE id = ?').run('col-delta', 'col-delta');

      insertSite('site-alpha', 'site-beta');
      expect(() => insertSite('site-gamma', 'site-alpha')).toThrow(/vanish_slug_claim_conflict/);
      expect(() => insertSite('site-beta', null)).toThrow(/vanish_slug_claim_conflict/);
      insertSite('site-delta', 'site-epsilon');
      expect(() => db.prepare('UPDATE sites SET slug = ? WHERE id = ?').run('site-alpha', 'site-delta'))
        .toThrow(/vanish_slug_claim_conflict/);
      // Setting a site's slug to its own id is allowed
      db.prepare('UPDATE sites SET slug = ? WHERE id = ?').run('site-delta', 'site-delta');
    });

    it('ignores soft-deleted rows and blocks resurrecting a soft-deleted row into a conflict', () => {
      insertCollection('col-del', 'reusable', '2026-01-01 00:00:00');
      insertSite('site-del', 'reusable-site', '2026-01-01 00:00:00');

      // Soft-deleted rows do not block live claims (tombstones stay in app code)
      insertSite('site-live', 'reusable');
      insertCollection('col-live', 'reusable-site');

      // Resurrecting a soft-deleted collection or site whose label is now live is refused
      expect(() => db.prepare('UPDATE collections SET deleted_at = NULL WHERE id = ?').run('col-del'))
        .toThrow(/vanish_slug_claim_conflict/);
      expect(() => db.prepare('UPDATE sites SET deleted_at = NULL WHERE id = ?').run('site-del'))
        .toThrow(/vanish_slug_claim_conflict/);

      // Soft-deleting the live holder frees the label for resurrection or a reservation
      db.prepare("UPDATE sites SET deleted_at = datetime('now') WHERE id = 'site-live'").run();
      db.prepare("UPDATE collections SET deleted_at = NULL WHERE id = 'col-del'").run();
      expect(db.prepare("SELECT deleted_at FROM collections WHERE id = 'col-del'").get()).toEqual({ deleted_at: null });
    });
  });

  describe('migration replay 0000→0009 and mirror trigger removal', () => {
    it('replays 0000→0009 cleanly on existing data with pre-existing duplicates and matches schema.sql identically', async () => {
      const db = migratedSqlite('0006');
      try {
        // Seed existing data, including pre-existing cross-table duplicates that
        // could have slipped in before migration 0007.
        db.exec(`
          INSERT INTO users (id, github_id, github_username, email, tier, stripe_customer_id, stripe_subscription_id)
          VALUES ('stan', 1, 'StanGirard', 'stan@example.com', 'pro', 'cus_stan', 'sub_stan'),
                 ('fred', 2, 'fred', 'fred@example.com', 'free', NULL, NULL);

          INSERT INTO sites (id, user_id, org_id, name, root_path, slug, size_bytes, file_count, expected_file_count, published_at)
          VALUES ('s-dup', 'stan', 'porg_stan', 'Legacy Dup Site', 'index.html', 'legacy-dup', 16, 1, 1, datetime('now'));
          INSERT INTO site_files (site_id, path, content_type, size_bytes, r2_key)
          VALUES ('s-dup', 'index.html', 'text/html', 16, 'sites/s-dup/index.html');

          INSERT INTO collections (id, user_id, org_id, slug, title)
          VALUES ('c-dup', 'stan', 'porg_stan', 'legacy-dup', 'Legacy Dup Collection'),
                 ('c-res-dup', 'stan', 'porg_stan', 'legacy-res', 'Legacy Res Dup Collection');

          INSERT INTO domain_reservations (hostname, slug, user_id, org_id)
          VALUES ('legacy-res.vanish.sh', 'legacy-res', 'stan', 'porg_stan');
        `);

        // Before 0007: mirror trigger exists.
        expect(listObjects(db, 'trigger')).toContain('trg_users_personal_org_plan');

        // Apply 0007: must succeed without failing on or mutating pre-existing duplicates.
        db.exec(MIGRATION_0007);

        expect(db.prepare("SELECT slug FROM sites WHERE id = 's-dup'").get()).toEqual({ slug: 'legacy-dup' });
        expect(db.prepare("SELECT slug FROM collections WHERE id = 'c-dup'").get()).toEqual({ slug: 'legacy-dup' });
        expect(db.prepare("SELECT slug FROM collections WHERE id = 'c-res-dup'").get()).toEqual({ slug: 'legacy-res' });
        expect(db.prepare("SELECT slug FROM domain_reservations WHERE hostname = 'legacy-res.vanish.sh'").get())
          .toEqual({ slug: 'legacy-res' });

        // Non-slug updates and soft-deletes on pre-existing duplicates continue to work.
        db.prepare("UPDATE collections SET title = 'Updated Title' WHERE id = 'c-dup'").run();
        db.prepare("UPDATE sites SET slug = COALESCE(NULL, slug), expires_at = datetime('now', '+10 days') WHERE id = 's-dup'").run();

        // Future conflicting writes are blocked.
        expect(() => db.prepare(`
          INSERT INTO collections (id, user_id, org_id, slug, title)
          VALUES ('c-new', 'fred', 'porg_fred', 'legacy-dup', 'Blocked')
        `).run()).toThrow(/vanish_slug_claim_conflict/);
        expect(() => db.prepare(`
          INSERT INTO sites (id, user_id, org_id, name, root_path, slug, size_bytes, file_count, expected_file_count)
          VALUES ('s-new', 'fred', 'porg_fred', 'Blocked', 'index.html', 'legacy-res', 1, 1, 1)
        `).run()).toThrow(/site_namespace_claim_conflict|vanish_slug_claim_conflict/);

        // Soft-deleting a pre-existing duplicate succeeds.
        db.prepare("UPDATE collections SET deleted_at = datetime('now') WHERE id = 'c-dup'").run();

        // Legacy mirror trigger is dropped; updating users.tier/stripe_* no longer mirrors onto orgs.
        expect(listObjects(db, 'trigger')).not.toContain('trg_users_personal_org_plan');
        db.prepare("UPDATE users SET tier = 'free', stripe_customer_id = NULL, stripe_subscription_id = NULL WHERE id = 'stan'").run();
        expect(db.prepare("SELECT plan, stripe_customer_id, stripe_subscription_id FROM orgs WHERE id = 'porg_stan'").get())
          .toEqual({ plan: 'pro', stripe_customer_id: 'cus_stan', stripe_subscription_id: 'sub_stan' });

        // AFTER INSERT personal-org creation trigger still works for new users.
        db.prepare("INSERT INTO users (id, github_username, tier) VALUES ('newbie', 'newbie', 'free')").run();
        expect(db.prepare("SELECT id, slug, plan, personal FROM orgs WHERE id = 'porg_newbie'").get())
          .toEqual({ id: 'porg_newbie', slug: '~newbie', plan: 'free', personal: 1 });

        // The additive migrations after 0007 match the schema used to bootstrap fresh databases.
        const later = ['0008_custom_domain_http_validation.sql', '0009_sites_slug_index.sql'];
        expect(migrationFiles().slice(-later.length)).toEqual(later);
        for (const migration of later) {
          db.exec(readFileSync(new URL(`../migrations/${migration}`, import.meta.url), 'utf8'));
        }
        const fresh = new DatabaseSync(':memory:');
        try {
          fresh.exec('PRAGMA foreign_keys = ON;');
          fresh.exec(SCHEMA);
          for (const type of ['table', 'index', 'trigger'] as const) {
            expect(listObjects(db, type), type).toEqual(listObjects(fresh, type));
          }
          expect(db.prepare('PRAGMA table_info(custom_domains)').all())
            .toEqual(fresh.prepare('PRAGMA table_info(custom_domains)').all());
          for (const name of listObjects(db, 'trigger')) {
            expect(triggerSql(db, name), name).toBe(triggerSql(fresh, name));
          }
        } finally {
          fresh.close();
        }
      } finally {
        db.close();
      }
    });
  });

  describe('error mapping helpers', () => {
    it('detects direct, wrapped D1, and cause-nested trigger conflict errors', () => {
      expect(isSlugClaimConflictError(new Error('vanish_slug_claim_conflict'))).toBe(true);
      expect(isSlugClaimConflictError(new Error('D1_ERROR: vanish_slug_claim_conflict: SQLITE_ABORT'))).toBe(true);
      expect(isSlugClaimConflictError(new Error('D1_ERROR', { cause: new Error('vanish_slug_claim_conflict: SQLITE_ABORT') }))).toBe(true);
      expect(isSlugClaimConflictError(new Error('D1_ERROR: namespace_site_claim_conflict: SQLITE_ABORT'))).toBe(true);
      expect(isSlugClaimConflictError('vanish_slug_claim_conflict')).toBe(true);
      expect(isSlugClaimConflictError(new Error('other error'))).toBe(false);
      expect(isSlugClaimConflictError(null)).toBe(false);

      expect(isSlugTombstoneConflictError(new Error('D1_ERROR', { cause: new Error('vanish_slug_claim_conflict_tombstone') }))).toBe(true);
      expect(isSlugTombstoneConflictError(new Error('vanish_slug_claim_conflict'))).toBe(false);
    });
  });

  describe('Promise.all races through worker.fetch (50 rounds per pair)', () => {
    let sqlite: DatabaseSync;
    let d1: D1Database;
    let env: Env;
    const KEY_A = 'vnsh_race_user_a_1111111111111111111111111111111111';
    const KEY_B = 'vnsh_race_user_b_2222222222222222222222222222222222';

    beforeEach(async () => {
      ({ d1, sqlite } = createSqliteD1());
      env = createEnv(d1);
      sqlite.exec(`
        INSERT INTO users (id, github_username, tier) VALUES ('ua', 'alice', 'pro'), ('ub', 'bob', 'pro');
        UPDATE orgs SET plan = 'unlimited' WHERE id IN ('porg_ua', 'porg_ub');
      `);
      for (const [key, userId] of [[KEY_A, 'ua'], [KEY_B, 'ub']] as const) {
        sqlite.prepare(`
          INSERT INTO api_keys (key_hash, user_id, org_id, kind, key_prefix, name, source)
          VALUES (?, ?, ?, 'personal', ?, 'cli', 'cli')
        `).run(await hashApiKey(key), userId, `porg_${userId}`, key.slice(0, 12));
      }
    });

    afterEach(() => {
      sqlite.close();
    });

    const postSite = (key: string, slug: string, targetEnv = env) =>
      worker.fetch(
        new Request('https://vanish.sh/sites', {
          method: 'POST',
          headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Race Site', rootPath: 'index.html', fileCount: 1, totalBytes: 12, slug }),
        }),
        targetEnv,
        CTX,
      );

    const postCollection = (key: string, slug: string, targetEnv = env) =>
      worker.fetch(
        new Request('https://vanish.sh/collections', {
          method: 'POST',
          headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: 'Race Collection', slug }),
        }),
        targetEnv,
        CTX,
      );

    const postReservation = (key: string, slug: string, targetEnv = env) =>
      worker.fetch(
        new Request('https://vanish.sh/domains/reservation', {
          method: 'POST',
          headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ slug }),
        }),
        targetEnv,
        CTX,
      );

    const patchSite = (key: string, siteId: string, slug: string, targetEnv = env) =>
      worker.fetch(
        new Request(`https://vanish.sh/sites/${siteId}`, {
          method: 'PATCH',
          headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ slug }),
        }),
        targetEnv,
        CTX,
      );

    const patchCollection = (key: string, colId: string, slug: string, targetEnv = env) =>
      worker.fetch(
        new Request(`https://vanish.sh/collections/${colId}`, {
          method: 'PATCH',
          headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ slug }),
        }),
        targetEnv,
        CTX,
      );

    const countClaimHolders = (slug: string) => {
      const s = (sqlite.prepare('SELECT COUNT(*) AS n FROM sites WHERE deleted_at IS NULL AND (id = ? OR slug = ?)').get(slug, slug) as { n: number }).n;
      const c = (sqlite.prepare('SELECT COUNT(*) AS n FROM collections WHERE deleted_at IS NULL AND (id = ? OR slug = ?)').get(slug, slug) as { n: number }).n;
      const r = (sqlite.prepare('SELECT COUNT(*) AS n FROM domain_reservations WHERE slug = ?').get(slug) as { n: number }).n;
      return s + c + r;
    };

    const ROUNDS = 50;

    it('never allows two winners across 50 rounds of site vs collection', async () => {
      for (let i = 0; i < ROUNDS; i++) {
        const slug = `race-sc-${i}`;
        const requests = i % 2 === 0
          ? [postSite(KEY_A, slug), postCollection(KEY_B, slug)]
          : [postCollection(KEY_B, slug), postSite(KEY_A, slug)];
        const responses = await Promise.all(requests);
        const statuses = responses.map(r => r.status).sort((a, b) => a - b);
        expect(statuses, `round ${i}`).toEqual([201, 409]);
        expect(countClaimHolders(slug), `round ${i} holders`).toBe(1);
      }
    });

    it('never allows two winners across 50 rounds of site vs domain reservation', async () => {
      for (let i = 0; i < ROUNDS; i++) {
        const slug = `race-sr-${i}`;
        const requests = i % 2 === 0
          ? [postSite(KEY_A, slug), postReservation(KEY_B, slug)]
          : [postReservation(KEY_B, slug), postSite(KEY_A, slug)];
        const responses = await Promise.all(requests);
        const statuses = responses.map(r => r.status).sort((a, b) => a - b);
        expect(statuses, `round ${i}`).toEqual([201, 409]);
        expect(countClaimHolders(slug), `round ${i} holders`).toBe(1);
        sqlite.prepare('DELETE FROM domain_reservations WHERE slug = ?').run(slug);
      }
    });

    it('never allows two winners across 50 rounds of collection vs domain reservation', async () => {
      for (let i = 0; i < ROUNDS; i++) {
        const slug = `race-cr-${i}`;
        const requests = i % 2 === 0
          ? [postCollection(KEY_A, slug), postReservation(KEY_B, slug)]
          : [postReservation(KEY_B, slug), postCollection(KEY_A, slug)];
        const responses = await Promise.all(requests);
        const statuses = responses.map(r => r.status).sort((a, b) => a - b);
        expect(statuses, `round ${i}`).toEqual([201, 409]);
        expect(countClaimHolders(slug), `round ${i} holders`).toBe(1);
        sqlite.prepare('DELETE FROM domain_reservations WHERE slug = ?').run(slug);
      }
    });

    it('never allows two winners across 50 rounds of same-table races (collection/collection, site/site, reservation/reservation)', async () => {
      for (let i = 0; i < ROUNDS; i++) {
        const colSlug = `race-cc-${i}`;
        const colRes = await Promise.all([postCollection(KEY_A, colSlug), postCollection(KEY_B, colSlug)]);
        expect(colRes.map(r => r.status).sort((a, b) => a - b), `cc round ${i}`).toEqual([201, 409]);
        expect(countClaimHolders(colSlug)).toBe(1);

        const siteSlug = `race-ss-${i}`;
        const siteRes = await Promise.all([postSite(KEY_A, siteSlug), postSite(KEY_B, siteSlug)]);
        expect(siteRes.map(r => r.status).sort((a, b) => a - b), `ss round ${i}`).toEqual([201, 409]);
        expect(countClaimHolders(siteSlug)).toBe(1);

        const resSlug = `race-rr-${i}`;
        const resRes = await Promise.all([postReservation(KEY_A, resSlug), postReservation(KEY_B, resSlug)]);
        expect(resRes.map(r => r.status).sort((a, b) => a - b), `rr round ${i}`).toEqual([201, 409]);
        expect(countClaimHolders(resSlug)).toBe(1);
        sqlite.prepare('DELETE FROM domain_reservations WHERE slug = ?').run(resSlug);
      }
    });

    it('never allows two winners across 50 rounds of PATCH site vs PATCH collection', async () => {
      sqlite.prepare(`
        INSERT INTO sites (id, user_id, org_id, name, root_path, slug, size_bytes, file_count, expected_file_count, published_at)
        VALUES ('patch-site', 'ua', 'porg_ua', 'Patch Site', 'index.html', 'initial-s', 10, 1, 1, datetime('now'))
      `).run();
      sqlite.prepare(`
        INSERT INTO collections (id, user_id, org_id, slug, title)
        VALUES ('patch-col', 'ub', 'porg_ub', 'initial-c', 'Patch Col')
      `).run();

      for (let i = 0; i < ROUNDS; i++) {
        const slug = `race-patch-${i}`;
        const requests = i % 2 === 0
          ? [patchSite(KEY_A, 'patch-site', slug), patchCollection(KEY_B, 'patch-col', slug)]
          : [patchCollection(KEY_B, 'patch-col', slug), patchSite(KEY_A, 'patch-site', slug)];
        const responses = await Promise.all(requests);
        const statuses = responses.map(r => r.status).sort((a, b) => a - b);
        expect(statuses, `patch round ${i}`).toEqual([200, 409]);
        expect(countClaimHolders(slug), `patch round ${i} holders`).toBe(1);
      }
    });

    it('maps DB trigger aborts directly to 409 (not 500) when both requests pass preflight and app batch pre-guards are stripped', async () => {
      // Wrap D1 so (a) both concurrent requests synchronize at DB.batch AFTER
      // passing checkSlugAvailability, and (b) the SELECT CASE json_extract
      // pre-guard statement is stripped so ONLY the SQLite triggers guard writes.
      const baseD1 = wrapSqliteD1(sqlite);
      let barrierArrivals = 0;
      let releaseBarrier: (() => void) | null = null;
      let barrierPromise = new Promise<void>(resolve => { releaseBarrier = resolve; });
      const resetBarrier = () => {
        barrierArrivals = 0;
        barrierPromise = new Promise<void>(resolve => { releaseBarrier = resolve; });
      };
      let triggerAborts = 0;

      const triggerOnlyD1 = {
        prepare: baseD1.prepare.bind(baseD1),
        exec: baseD1.exec.bind(baseD1),
        async batch(statements: D1PreparedStatement[]) {
          barrierArrivals += 1;
          if (barrierArrivals === 2) releaseBarrier?.();
          await barrierPromise;
          const filtered = statements.filter(stmt => {
            const sql = (stmt as unknown as { sql?: string }).sql ?? '';
            return !sql.includes("json_extract('{}'");
          });
          try {
            return await baseD1.batch(filtered);
          } catch (err) {
            if (err instanceof Error && /(?:vanish_slug_claim_conflict|site_namespace_claim_conflict|namespace_site_claim_conflict)/.test(err.message)) {
              triggerAborts += 1;
            }
            throw err;
          }
        },
      } as unknown as D1Database;
      const triggerEnv = createEnv(triggerOnlyD1);

      sqlite.prepare(`
        INSERT INTO sites (id, user_id, org_id, name, root_path, slug, size_bytes, file_count, expected_file_count, published_at)
        VALUES ('trig-patch-site', 'ua', 'porg_ua', 'Patch Site', 'index.html', 'trig-init-s', 10, 1, 1, datetime('now'))
      `).run();
      sqlite.prepare(`
        INSERT INTO collections (id, user_id, org_id, slug, title)
        VALUES ('trig-patch-col', 'ub', 'porg_ub', 'trig-init-c', 'Patch Col')
      `).run();

      const cases: Array<[string, number, () => [Promise<Response>, Promise<Response>]]> = [
        ['trig-sc-a', 201, () => [postSite(KEY_A, 'trig-sc-a', triggerEnv), postCollection(KEY_B, 'trig-sc-a', triggerEnv)]],
        ['trig-sc-b', 201, () => [postCollection(KEY_B, 'trig-sc-b', triggerEnv), postSite(KEY_A, 'trig-sc-b', triggerEnv)]],
        ['trig-sr-a', 201, () => [postSite(KEY_A, 'trig-sr-a', triggerEnv), postReservation(KEY_B, 'trig-sr-a', triggerEnv)]],
        ['trig-sr-b', 201, () => [postReservation(KEY_B, 'trig-sr-b', triggerEnv), postSite(KEY_A, 'trig-sr-b', triggerEnv)]],
        ['trig-cr-a', 201, () => [postCollection(KEY_A, 'trig-cr-a', triggerEnv), postReservation(KEY_B, 'trig-cr-a', triggerEnv)]],
        ['trig-cr-b', 201, () => [postReservation(KEY_B, 'trig-cr-b', triggerEnv), postCollection(KEY_A, 'trig-cr-b', triggerEnv)]],
        ['trig-patch-a', 200, () => [patchSite(KEY_A, 'trig-patch-site', 'trig-patch-a', triggerEnv), patchCollection(KEY_B, 'trig-patch-col', 'trig-patch-a', triggerEnv)]],
        ['trig-patch-b', 200, () => [patchCollection(KEY_B, 'trig-patch-col', 'trig-patch-b', triggerEnv), patchSite(KEY_A, 'trig-patch-site', 'trig-patch-b', triggerEnv)]],
      ];

      for (const [slug, winnerStatus, makeRequests] of cases) {
        resetBarrier();
        const beforeAborts = triggerAborts;
        const responses = await Promise.all(makeRequests());
        const statuses = responses.map(r => r.status).sort((a, b) => a - b);
        expect(statuses, `trigger-only (${slug})`).toEqual([winnerStatus, 409]);
        expect(triggerAborts - beforeAborts, `DB trigger must have fired for ${slug}`).toBe(1);
        const loser = responses.find(r => r.status === 409)!;
        const loserBody = await loser.json() as { code?: string };
        expect(['slug_already_taken', 'namespace_already_exists']).toContain(loserBody.code);
        expect(countClaimHolders(slug)).toBe(1);
        sqlite.prepare('DELETE FROM domain_reservations WHERE slug = ?').run(slug);
      }
    });
  });
});
