import { describe, it, expect } from 'vitest';
import { ensureStorageAvailable, getActiveStorageBytes } from '../src/lib/storage.js';
import type { Env } from '../src/types.js';

describe('storage quota helpers', () => {
  it('sums active uploads and sites while excluding expired and deleted rows', async () => {
    const db = new StorageDB({
      uploads: [
        { user_id: 'user1', size_bytes: 10, expires_at: future(), deleted_at: null },
        { user_id: 'user1', size_bytes: 20, expires_at: past(), deleted_at: null },
        { user_id: 'user1', size_bytes: 30, expires_at: future(), deleted_at: '2026-01-01' },
      ],
      sites: [
        { id: 'site1', user_id: 'user1', size_bytes: 40, expires_at: future(), deleted_at: null },
        { id: 'site2', user_id: 'user1', size_bytes: 50, expires_at: past(), deleted_at: null },
      ],
      bundles: [
        { id: 'bundle1', user_id: 'user1', size_bytes: 5, expires_at: future(), deleted_at: null },
      ],
    });

    await expect(getActiveStorageBytes(env(db), 'user1')).resolves.toBe(55);
    expect(db.queries.filter(query => query.includes('expires_at')).every(
      query => query.includes("datetime(expires_at) > datetime('now')")
    )).toBe(true);
  });

  it('enforces anonymous max site size', async () => {
    const result = await ensureStorageAvailable(
      env(new StorageDB()),
      'anonymous',
      null,
      300 * 1024 * 1024 + 1,
    );

    expect(result).toMatchObject({ ok: false, maxTotalBytes: 300 * 1024 * 1024 });
  });

  it('enforces free shared storage quota across uploads and sites', async () => {
    const db = new StorageDB({
      uploads: [{ user_id: 'user1', size_bytes: 45 * 1024 * 1024, expires_at: future(), deleted_at: null }],
      sites: [],
      bundles: [],
    });

    const result = await ensureStorageAvailable(env(db), 'free', 'user1', 6 * 1024 * 1024);

    expect(result).toMatchObject({ ok: false, maxTotalBytes: 50 * 1024 * 1024 });
  });

  it('excludes the current site when checking an overwrite', async () => {
    const db = new StorageDB({
      uploads: [{ user_id: 'user1', size_bytes: 45 * 1024 * 1024, expires_at: future(), deleted_at: null }],
      sites: [{ id: 'site1', user_id: 'user1', size_bytes: 4 * 1024 * 1024, expires_at: future(), deleted_at: null }],
      bundles: [],
    });

    const result = await ensureStorageAvailable(env(db), 'free', 'user1', 5 * 1024 * 1024, {
      excludeSiteId: 'site1',
    });

    expect(result).toEqual({ ok: true });
  });
});

function env(db: StorageDB): Env {
  return { DB: db as unknown as D1Database } as Env;
}

function future(): string {
  return new Date(Date.now() + 60_000).toISOString();
}

function past(): string {
  return new Date(Date.now() - 60_000).toISOString();
}

interface StorageRow {
  id?: string;
  user_id: string;
  size_bytes: number;
  expires_at: string | null;
  deleted_at: string | null;
}

class StorageDB {
  uploads: StorageRow[];
  sites: StorageRow[];
  bundles: StorageRow[];
  queries: string[] = [];

  constructor(input: { uploads?: StorageRow[]; sites?: StorageRow[]; bundles?: StorageRow[] } = {}) {
    this.uploads = input.uploads || [];
    this.sites = input.sites || [];
    this.bundles = input.bundles || [];
  }

  prepare(sql: string): StorageStatement {
    this.queries.push(sql.replace(/\s+/g, ' '));
    return new StorageStatement(this, sql);
  }
}

class StorageStatement {
  private args: unknown[] = [];

  constructor(private db: StorageDB, private sql: string) {}

  bind(...args: unknown[]): StorageStatement {
    this.args = args;
    return this;
  }

  async first<T>(): Promise<T | null> {
    const normalized = this.sql.replace(/\s+/g, ' ');

    if (normalized.includes('FROM site_version_files')) {
      return { total_bytes: 0 } as T;
    }

    if (normalized.includes('FROM uploads')) {
      const [userId] = this.args as [string];
      return { total_bytes: sumActive(this.db.uploads, userId) } as T;
    }

    if (normalized.includes('SELECT COALESCE(size_bytes, 0)') && normalized.includes('FROM sites')) {
      const [siteId, userId] = this.args as [string, string];
      const site = this.db.sites.find(row => row.id === siteId && row.user_id === userId && row.deleted_at === null);
      return { size_bytes: site?.size_bytes || 0 } as T;
    }

    if (normalized.includes('FROM sites')) {
      const [userId] = this.args as [string];
      return { total_bytes: sumActive(this.db.sites, userId) } as T;
    }

    if (normalized.includes('SELECT COALESCE(size_bytes, 0)') && normalized.includes('FROM bundles')) {
      const [bundleId, userId] = this.args as [string, string];
      const bundle = this.db.bundles.find(row => row.id === bundleId && row.user_id === userId && row.deleted_at === null);
      return { size_bytes: bundle?.size_bytes || 0 } as T;
    }

    if (normalized.includes('FROM bundles')) {
      const [userId] = this.args as [string];
      return { total_bytes: sumActive(this.db.bundles, userId) } as T;
    }

    throw new Error(`Unhandled query: ${normalized}`);
  }
}

function sumActive(rows: StorageRow[], userId: string): number {
  const now = Date.now();
  return rows
    .filter(row => row.user_id === userId)
    .filter(row => row.deleted_at === null)
    .filter(row => row.expires_at === null || new Date(row.expires_at).getTime() > now)
    .reduce((sum, row) => sum + row.size_bytes, 0);
}
