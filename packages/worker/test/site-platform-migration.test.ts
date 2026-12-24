import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const MIGRATION_FILES = [
  '../migrations/0000_initial_schema.sql',
  '../migrations/0001_api_key_source.sql',
  '../migrations/0002_site_activity_and_expiry_indexes.sql',
  '../migrations/0003_handoff_domains_and_access.sql',
  '../migrations/0004_access_email_and_files.sql',
  '../migrations/0005_site_platform.sql',
  '../migrations/0006_orgs.sql',
  '../migrations/0007_slug_namespace_triggers.sql',
  '../migrations/0008_custom_domain_http_validation.sql',
  '../migrations/0009_sites_slug_index.sql',
] as const;

const NEW_TABLES = [
  'site_settings',
  'site_versions',
  'site_version_files',
  'site_visits',
  'site_visit_marks',
  'collections',
  'collection_sites',
] as const;

interface TableColumnInfo {
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
}

describe('migration 0005_site_platform', () => {
  let db: DatabaseSync;

  beforeEach(() => {
    db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
  });

  afterEach(() => {
    db.close();
  });

  it('replays migrations 0000 through 0005 in order, preserves existing rows, and matches schema.sql', () => {
    for (const file of MIGRATION_FILES.slice(0, 5)) {
      db.exec(readFileSync(new URL(file, import.meta.url), 'utf8'));
    }

    // Seed existing data before applying 0005 to verify backward compatibility.
    db.prepare('INSERT INTO users (id, github_username, tier) VALUES (?, ?, ?)').run('u1', 'alice', 'pro');
    db.prepare(`
      INSERT INTO sites (id, user_id, name, root_path, slug, size_bytes, file_count, expected_file_count, published_at)
      VALUES ('s1', 'u1', 'Demo', 'index.html', 'demo-1', 12, 1, 1, datetime('now'))
    `).run();
    db.prepare(`
      INSERT INTO site_files (site_id, path, content_type, size_bytes, r2_key)
      VALUES ('s1', 'index.html', 'text/html', 12, 'sites/s1/objects/obj1')
    `).run();

    db.exec(readFileSync(new URL(MIGRATION_FILES[5], import.meta.url), 'utf8'));

    expect(db.prepare('SELECT id, slug FROM sites WHERE id = ?').get('s1')).toEqual({ id: 's1', slug: 'demo-1' });
    expect(db.prepare('SELECT path FROM site_files WHERE site_id = ?').get('s1')).toEqual({ path: 'index.html' });

    // schema.sql reflects every migration, so apply the later ones before comparing.
    for (const file of MIGRATION_FILES.slice(6)) {
      db.exec(readFileSync(new URL(file, import.meta.url), 'utf8'));
    }

    const schemaDb = new DatabaseSync(':memory:');
    try {
      schemaDb.exec('PRAGMA foreign_keys = ON;');
      schemaDb.exec(readFileSync(new URL('../src/db/schema.sql', import.meta.url), 'utf8'));

      const migratedTables = listObjects(db, 'table');
      const schemaTables = listObjects(schemaDb, 'table');
      expect(migratedTables).toEqual(schemaTables);

      const migratedIndexes = listObjects(db, 'index');
      const schemaIndexes = listObjects(schemaDb, 'index');
      expect(migratedIndexes).toEqual(schemaIndexes);

      const migratedTriggers = listObjects(db, 'trigger');
      const schemaTriggers = listObjects(schemaDb, 'trigger');
      expect(migratedTriggers).toEqual(schemaTriggers);

      for (const table of NEW_TABLES) {
        expect(tableColumns(db, table)).toEqual(tableColumns(schemaDb, table));
        expect(tableSql(db, table)).toBe(tableSql(schemaDb, table));
      }
    } finally {
      schemaDb.close();
    }
  });

  it('enforces site_settings, versions, visits, and collections constraints and cascades', () => {
    for (const file of MIGRATION_FILES) {
      db.exec(readFileSync(new URL(file, import.meta.url), 'utf8'));
    }

    db.prepare('INSERT INTO users (id, github_username, tier) VALUES (?, ?, ?)').run('u1', 'alice', 'pro');
    db.prepare(`
      INSERT INTO sites (id, user_id, name, root_path, slug, size_bytes, file_count, expected_file_count)
      VALUES ('s1', 'u1', 'Demo 1', 'index.html', 'demo-1', 10, 1, 1)
    `).run();

    // site_settings defaults + checks
    db.prepare('INSERT INTO site_settings (site_id) VALUES (?)').run('s1');
    const settingsRow = db.prepare('SELECT presentation, clean_urls, spa_fallback, rewrites_json, not_found_path, keep_until FROM site_settings WHERE site_id = ?').get('s1');
    expect(settingsRow).toEqual({
      presentation: 'none',
      clean_urls: 1,
      spa_fallback: 0,
      rewrites_json: null,
      not_found_path: null,
      keep_until: null,
    });
    expect(() => db.prepare("UPDATE site_settings SET presentation = 'watch' WHERE site_id = 's1'").run())
      .toThrow(/CHECK/);
    expect(() => db.prepare("UPDATE site_settings SET clean_urls = 2 WHERE site_id = 's1'").run())
      .toThrow(/CHECK/);
    expect(() => db.prepare("UPDATE site_settings SET spa_fallback = -1 WHERE site_id = 's1'").run())
      .toThrow(/CHECK/);

    // site_versions + site_version_files
    db.prepare(`
      INSERT INTO site_versions (id, site_id, number, root_path, size_bytes, file_count, created_by, label)
      VALUES ('v1', 's1', 1, 'index.html', 10, 1, 'u1', 'initial')
    `).run();
    expect(() => db.prepare(`
      INSERT INTO site_versions (id, site_id, number, root_path, size_bytes, file_count)
      VALUES ('v1-dup', 's1', 1, 'index.html', 10, 1)
    `).run()).toThrow(/UNIQUE/);
    expect(() => db.prepare(`
      INSERT INTO site_versions (id, site_id, number, root_path, size_bytes, file_count)
      VALUES ('v0', 's1', 0, 'index.html', 10, 1)
    `).run()).toThrow(/CHECK/);

    db.prepare(`
      INSERT INTO site_version_files (version_id, path, r2_key, size_bytes, content_type)
      VALUES ('v1', 'index.html', 'sites/s1/objects/obj1', 10, 'text/html')
    `).run();
    expect(() => db.prepare(`
      INSERT INTO site_version_files (version_id, path, r2_key, size_bytes, content_type)
      VALUES ('v1', 'index.html', 'sites/s1/objects/obj2', 10, 'text/html')
    `).run()).toThrow(/UNIQUE|PRIMARY KEY/);

    // site_visits + site_visit_marks
    db.prepare(`
      INSERT INTO site_visits (site_id, day, device, visits)
      VALUES ('s1', '2026-12-06', 'mobile', 4)
    `).run();
    expect(() => db.prepare(`
      INSERT INTO site_visits (site_id, day, device, visits)
      VALUES ('s1', '2026-12-06', 'tv', 1)
    `).run()).toThrow(/CHECK/);
    expect(() => db.prepare(`
      INSERT INTO site_visits (site_id, day, device, visits)
      VALUES ('s1', '2026-12-06', 'desktop', -1)
    `).run()).toThrow(/CHECK/);
    db.prepare("INSERT INTO site_visit_marks (site_id, first_visit_at, last_visit_at) VALUES ('s1', '2026-12-06T10:00:00Z', '2026-12-06T12:00:00Z')").run();

    // collections + collection_sites
    db.prepare("INSERT INTO collections (id, user_id, slug, title) VALUES ('c1', 'u1', 'tender-q4', 'Q4 Tender')").run();
    expect(() => db.prepare("INSERT INTO collections (id, user_id, slug, title) VALUES ('c2', 'u1', 'tender-q4', 'Dup')").run())
      .toThrow(/UNIQUE|vanish_slug_claim_conflict/);
    db.prepare("UPDATE collections SET deleted_at = datetime('now') WHERE id = 'c1'").run();
    db.prepare("INSERT INTO collections (id, user_id, slug, title) VALUES ('c2', 'u1', 'tender-q4', 'Q4 Tender v2')").run();
    db.prepare("INSERT INTO collection_sites (collection_id, site_id, position, label) VALUES ('c2', 's1', 0, 'Main Demo')").run();

    // Deleting the site cascades cleanly across all site-owned tables.
    db.prepare("DELETE FROM sites WHERE id = 's1'").run();
    expect(db.prepare('SELECT COUNT(*) AS n FROM site_settings').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM site_versions').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM site_version_files').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM site_visits').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM site_visit_marks').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM collection_sites').get()).toEqual({ n: 0 });
  });
});

function listObjects(db: DatabaseSync, type: 'table' | 'index' | 'trigger'): string[] {
  const rows = db.prepare(`
    SELECT name FROM sqlite_master
    WHERE type = ? AND name NOT LIKE 'sqlite_%'
    ORDER BY name ASC
  `).all(type) as Array<{ name: string }>;
  return rows.map(row => row.name);
}

function tableColumns(db: DatabaseSync, table: string): TableColumnInfo[] {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<Record<string, unknown>>;
  return rows.map(row => ({
    name: String(row.name),
    type: String(row.type),
    notnull: Number(row.notnull),
    dflt_value: row.dflt_value === null ? null : String(row.dflt_value),
    pk: Number(row.pk),
  }));
}

function tableSql(db: DatabaseSync, table: string): string {
  const row = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table) as { sql: string };
  // ALTER TABLE ADD COLUMN appends ", col" without the original whitespace.
  return row.sql.replace(/\s+/g, ' ').replace(/\s*,\s*/g, ', ').replace(/\s*\)$/, ')').trim();
}
