import { nanoid } from 'nanoid';
import type { Env, Site, SiteVersion, SiteVersionFile } from '../types.js';

const VERSION_ID_LENGTH = 16;
const MAX_LABEL_LENGTH = 200;
const D1_IN_CHUNK_SIZE = 50;
const PAGE_SIZE = 500;
const CLEANUP_BATCH_SIZE = 100;
export const R2_BULK_DELETE_CHUNK_SIZE = 1000;
export const DEFAULT_MAX_R2_DELETE_BATCHES = 10;

export interface SerializedSiteVersion {
  id: string;
  number: number;
  rootPath: string;
  sizeBytes: number;
  fileCount: number;
  createdAt: string;
  createdBy: string | null;
  label: string | null;
  current?: boolean;
}

export type LabelValidationResult =
  | { ok: true; value: string | null }
  | { ok: false; code: string; error: string; status: 400 };

export function validateVersionLabel(input: unknown): LabelValidationResult {
  if (input === undefined || input === null) {
    return { ok: true, value: null };
  }
  if (typeof input !== 'string') {
    return {
      ok: false,
      code: 'invalid_label',
      error: 'label must be a string',
      status: 400,
    };
  }
  if (/[\x00-\x1f\x7f]/.test(input)) {
    return {
      ok: false,
      code: 'invalid_label',
      error: 'label must not contain control characters',
      status: 400,
    };
  }
  const trimmed = input.trim();
  if (!trimmed) {
    return { ok: true, value: null };
  }
  if (trimmed.length > MAX_LABEL_LENGTH) {
    return {
      ok: false,
      code: 'invalid_label',
      error: `label must be at most ${MAX_LABEL_LENGTH} characters`,
      status: 400,
    };
  }
  return { ok: true, value: trimmed };
}

export function serializeSiteVersion(
  version: SiteVersion,
  currentNumber?: number | null,
): SerializedSiteVersion {
  const serialized: SerializedSiteVersion = {
    id: version.id,
    number: version.number,
    rootPath: version.root_path,
    sizeBytes: version.size_bytes,
    fileCount: version.file_count,
    createdAt: version.created_at,
    createdBy: version.created_by,
    label: version.label,
  };
  if (currentNumber !== undefined) {
    serialized.current = currentNumber !== null && version.number === currentNumber;
  }
  return serialized;
}

/**
 * Build atomic D1 statements that snapshot a site's current `site_files`
 * into a new `site_versions` + `site_version_files` entry.
 */
export function buildSnapshotSiteVersionStatements(
  db: D1Database,
  input: {
    siteId: string;
    rootPath: string;
    sizeBytes: number;
    fileCount: number;
    createdAt: string;
    createdBy: string | null;
    label: string | null;
    initialOnly?: boolean;
  },
): { versionId: string; statements: D1PreparedStatement[] } {
  const versionId = nanoid(VERSION_ID_LENGTH);
  if (input.initialOnly) {
    return {
      versionId,
      statements: [
        db.prepare(`
          INSERT INTO site_versions (id, site_id, number, root_path, size_bytes, file_count, created_at, created_by, label)
          SELECT ?, ?, 1, ?, ?, ?, ?, ?, ?
          WHERE NOT EXISTS (
            SELECT 1 FROM site_versions WHERE site_id = ?
          )
        `).bind(
          versionId,
          input.siteId,
          input.rootPath,
          input.sizeBytes,
          input.fileCount,
          input.createdAt,
          input.createdBy,
          input.label,
          input.siteId,
        ),
        db.prepare(`
          INSERT INTO site_version_files (version_id, path, r2_key, size_bytes, content_type)
          SELECT ?, path, r2_key, size_bytes, content_type
          FROM site_files
          WHERE site_id = ?
            AND EXISTS (
              SELECT 1 FROM site_versions WHERE id = ?
            )
        `).bind(versionId, input.siteId, versionId),
      ],
    };
  }

  return {
    versionId,
    statements: [
      db.prepare(`
        INSERT INTO site_versions (id, site_id, number, root_path, size_bytes, file_count, created_at, created_by, label)
        VALUES (
          ?,
          ?,
          COALESCE((SELECT MAX(number) FROM site_versions WHERE site_id = ?), 0) + 1,
          ?,
          ?,
          ?,
          ?,
          ?,
          ?
        )
      `).bind(
        versionId,
        input.siteId,
        input.siteId,
        input.rootPath,
        input.sizeBytes,
        input.fileCount,
        input.createdAt,
        input.createdBy,
        input.label,
      ),
      db.prepare(`
        INSERT INTO site_version_files (version_id, path, r2_key, size_bytes, content_type)
        SELECT ?, path, r2_key, size_bytes, content_type
        FROM site_files
        WHERE site_id = ?
      `).bind(versionId, input.siteId),
    ],
  };
}

/**
 * Build atomic D1 statements that prune versions beyond `versionsKept` for a site
 * and queue ONLY R2 objects no longer referenced by live `site_files` or any retained version.
 */
export function buildPruneSiteVersionsStatements(
  db: D1Database,
  siteId: string,
  versionsKept: number,
): D1PreparedStatement[] {
  const keep = Math.max(0, Math.floor(versionsKept));
  return [
    db.prepare(`
      INSERT OR IGNORE INTO pending_r2_deletions (r2_key)
      SELECT DISTINCT svf.r2_key
      FROM site_version_files svf
      WHERE svf.version_id IN (
        SELECT id FROM site_versions
        WHERE site_id = ?
        ORDER BY number DESC
        LIMIT -1 OFFSET ?
      )
        AND NOT EXISTS (
          SELECT 1
          FROM site_files sf
          WHERE sf.site_id = ?
            AND sf.r2_key = svf.r2_key
        )
        AND NOT EXISTS (
          SELECT 1
          FROM site_version_files other
          WHERE other.r2_key = svf.r2_key
            AND other.version_id NOT IN (
              SELECT id FROM site_versions
              WHERE site_id = ?
              ORDER BY number DESC
              LIMIT -1 OFFSET ?
            )
        )
    `).bind(siteId, keep, siteId, siteId, keep),
    db.prepare(`
      DELETE FROM site_version_files
      WHERE version_id IN (
        SELECT id FROM site_versions
        WHERE site_id = ?
        ORDER BY number DESC
        LIMIT -1 OFFSET ?
      )
    `).bind(siteId, keep),
    db.prepare(`
      DELETE FROM site_versions
      WHERE id IN (
        SELECT id FROM site_versions
        WHERE site_id = ?
        ORDER BY number DESC
        LIMIT -1 OFFSET ?
      )
    `).bind(siteId, keep),
  ];
}

/**
 * Build atomic D1 statements that roll a site back to an existing version,
 * creating a new version labelled `rollback of N` and pruning excess versions.
 */
export function buildRollbackSiteVersionStatements(
  db: D1Database,
  input: {
    siteId: string;
    targetVersion: SiteVersion;
    createdAt: string;
    createdBy: string | null;
    versionsKept: number;
  },
): { versionId: string; label: string; statements: D1PreparedStatement[] } {
  const versionId = nanoid(VERSION_ID_LENGTH);
  const label = `rollback of ${input.targetVersion.number}`;

  const statements: D1PreparedStatement[] = [
    db.prepare(`
      DELETE FROM site_files
      WHERE site_id = ?
        AND EXISTS (
          SELECT 1 FROM site_versions WHERE id = ? AND site_id = ?
        )
        AND EXISTS (
          SELECT 1 FROM site_version_files WHERE version_id = ?
        )
    `).bind(input.siteId, input.targetVersion.id, input.siteId, input.targetVersion.id),
    db.prepare(`
      INSERT INTO site_files (site_id, path, content_type, size_bytes, r2_key)
      SELECT ?, path, content_type, size_bytes, r2_key
      FROM site_version_files
      WHERE version_id = ?
        AND EXISTS (
          SELECT 1 FROM site_versions WHERE id = ? AND site_id = ?
        )
    `).bind(input.siteId, input.targetVersion.id, input.targetVersion.id, input.siteId),
    db.prepare(`
      UPDATE sites
      SET root_path = ?, size_bytes = ?, file_count = ?, expected_file_count = ?
      WHERE id = ?
        AND deleted_at IS NULL
        AND EXISTS (
          SELECT 1 FROM site_versions WHERE id = ? AND site_id = ?
        )
        AND EXISTS (
          SELECT 1 FROM site_version_files WHERE version_id = ?
        )
    `).bind(
      input.targetVersion.root_path,
      input.targetVersion.size_bytes,
      input.targetVersion.file_count,
      input.targetVersion.file_count,
      input.siteId,
      input.targetVersion.id,
      input.siteId,
      input.targetVersion.id,
    ),
    db.prepare(`
      INSERT INTO site_versions (id, site_id, number, root_path, size_bytes, file_count, created_at, created_by, label)
      SELECT
        ?,
        ?,
        COALESCE((SELECT MAX(number) FROM site_versions WHERE site_id = ?), 0) + 1,
        ?,
        ?,
        ?,
        ?,
        ?,
        ?
      WHERE EXISTS (
        SELECT 1 FROM site_versions WHERE id = ? AND site_id = ?
      )
        AND EXISTS (
          SELECT 1 FROM site_version_files WHERE version_id = ?
        )
    `).bind(
      versionId,
      input.siteId,
      input.siteId,
      input.targetVersion.root_path,
      input.targetVersion.size_bytes,
      input.targetVersion.file_count,
      input.createdAt,
      input.createdBy,
      label,
      input.targetVersion.id,
      input.siteId,
      input.targetVersion.id,
    ),
    db.prepare(`
      INSERT INTO site_version_files (version_id, path, r2_key, size_bytes, content_type)
      SELECT ?, path, r2_key, size_bytes, content_type
      FROM site_version_files
      WHERE version_id = ?
        AND EXISTS (
          SELECT 1 FROM site_versions WHERE id = ?
        )
    `).bind(versionId, input.targetVersion.id, versionId),
  ];

  if (input.versionsKept > 0) {
    statements.push(...buildPruneSiteVersionsStatements(db, input.siteId, input.versionsKept));
  }

  return { versionId, label, statements };
}

export async function getSiteVersionById(db: D1Database, versionId: string): Promise<SiteVersion | null> {
  return db.prepare(`
    SELECT id, site_id, number, root_path, size_bytes, file_count, created_at, created_by, label
    FROM site_versions
    WHERE id = ?
  `).bind(versionId).first<SiteVersion>();
}

export async function getSiteVersionByNumber(
  db: D1Database,
  siteId: string,
  number: number,
): Promise<SiteVersion | null> {
  return db.prepare(`
    SELECT id, site_id, number, root_path, size_bytes, file_count, created_at, created_by, label
    FROM site_versions
    WHERE site_id = ? AND number = ?
  `).bind(siteId, number).first<SiteVersion>();
}

export async function listSiteVersions(db: D1Database, siteId: string): Promise<SiteVersion[]> {
  try {
    const result = await db.prepare(`
      SELECT id, site_id, number, root_path, size_bytes, file_count, created_at, created_by, label
      FROM site_versions
      WHERE site_id = ?
      ORDER BY number DESC
    `).bind(siteId).all<SiteVersion>();
    return result.results || [];
  } catch (err) {
    if (isMissingTableError(err, 'site_versions')) {
      return [];
    }
    throw err;
  }
}

export async function listSiteVersionFiles(
  db: D1Database,
  versionId: string,
): Promise<SiteVersionFile[]> {
  const result = await db.prepare(`
    SELECT version_id, path, r2_key, size_bytes, content_type
    FROM site_version_files
    WHERE version_id = ?
    ORDER BY path ASC
  `).bind(versionId).all<SiteVersionFile>();
  return result.results || [];
}

export async function countSiteVersions(db: D1Database, siteId: string): Promise<number> {
  try {
    const row = await db.prepare(`
      SELECT COUNT(*) AS count
      FROM site_versions
      WHERE site_id = ?
    `).bind(siteId).first<{ count: number }>();
    return row?.count ?? 0;
  } catch (err) {
    if (isMissingTableError(err, 'site_versions')) {
      return 0;
    }
    throw err;
  }
}

/**
 * Collect distinct R2 keys belonging to versions that will be pruned once one
 * more version is added (i.e. versions beyond `keepBeforeInsert` newest).
 */
export async function listPrunableVersionObjectKeys(
  db: D1Database,
  siteId: string,
  keepBeforeInsert: number,
): Promise<string[]> {
  const offset = Math.max(0, Math.floor(keepBeforeInsert));
  const keys: string[] = [];
  let after = '';

  try {
    while (true) {
      const page = await db.prepare(`
        SELECT DISTINCT svf.r2_key AS r2_key
        FROM site_version_files svf
        WHERE svf.version_id IN (
          SELECT id FROM site_versions
          WHERE site_id = ?
          ORDER BY number DESC
          LIMIT -1 OFFSET ?
        )
          AND svf.r2_key > ?
        ORDER BY svf.r2_key ASC
        LIMIT ?
      `).bind(siteId, offset, after, PAGE_SIZE).all<{ r2_key: string }>();

      const rows = page.results || [];
      for (const row of rows) {
        keys.push(row.r2_key);
      }
      if (rows.length < PAGE_SIZE) {
        return keys;
      }
      after = rows[rows.length - 1].r2_key;
    }
  } catch (err) {
    if (isMissingTableError(err, 'site_versions') || isMissingTableError(err, 'site_version_files')) {
      return [];
    }
    throw err;
  }
}

/**
 * Delete rows from `pending_r2_deletions` in D1-safe IN chunks batched together.
 */
export async function deletePendingR2KeyRows(db: D1Database, keys: string[]): Promise<void> {
  if (keys.length === 0) {
    return;
  }
  const maxStatementsPerBatch = 20;
  let statements: D1PreparedStatement[] = [];
  for (let offset = 0; offset < keys.length; offset += D1_IN_CHUNK_SIZE) {
    const chunk = keys.slice(offset, offset + D1_IN_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(',');
    statements.push(
      db.prepare(`DELETE FROM pending_r2_deletions WHERE r2_key IN (${placeholders})`).bind(...chunk),
    );
    if (statements.length >= maxStatementsPerBatch) {
      await db.batch(statements);
      statements = [];
    }
  }
  if (statements.length > 0) {
    await db.batch(statements);
  }
}

/**
 * Delete already-queued R2 keys in bulk chunks of up to 1,000 keys per R2 call,
 * bounded to `maxDeleteBatches` calls. Any remaining keys stay safely in
 * `pending_r2_deletions` for the next cleanup run.
 */
async function deleteQueuedR2KeysInChunks(
  env: Env,
  keys: string[],
  maxDeleteBatches: number,
): Promise<number> {
  const uniqueKeys = Array.from(new Set(keys));
  let batchesUsed = 0;
  let deletedCount = 0;

  for (
    let offset = 0;
    offset < uniqueKeys.length && batchesUsed < maxDeleteBatches;
    offset += R2_BULK_DELETE_CHUNK_SIZE
  ) {
    const chunk = uniqueKeys.slice(offset, offset + R2_BULK_DELETE_CHUNK_SIZE);
    batchesUsed++;
    try {
      await env.BUCKET.delete(chunk);
      await deletePendingR2KeyRows(env.DB, chunk);
      deletedCount += chunk.length;
    } catch (err) {
      console.error(`Failed to delete ${chunk.length} pending R2 object(s):`, err);
      break;
    }
  }

  return deletedCount;
}

/**
 * Given candidate R2 keys, filter to those actually present in `pending_r2_deletions`
 * and attempt to delete them from R2 in bulk chunks (leaving failures or overflow
 * queued for cron).
 */
export async function drainPendingR2Candidates(
  env: Env,
  candidateKeys: string[],
  maxDeleteBatches = DEFAULT_MAX_R2_DELETE_BATCHES,
): Promise<void> {
  if (candidateKeys.length === 0 || maxDeleteBatches <= 0) {
    return;
  }

  const maxKeys = maxDeleteBatches * R2_BULK_DELETE_CHUNK_SIZE;
  const uniqueKeys = Array.from(new Set(candidateKeys));
  const queuedKeys: string[] = [];

  for (let offset = 0; offset < uniqueKeys.length && queuedKeys.length < maxKeys; offset += D1_IN_CHUNK_SIZE) {
    const chunk = uniqueKeys.slice(offset, offset + D1_IN_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(',');
    const rows = await env.DB.prepare(`
      SELECT r2_key
      FROM pending_r2_deletions
      WHERE r2_key IN (${placeholders})
    `).bind(...chunk).all<{ r2_key: string }>();

    for (const row of rows.results || []) {
      queuedKeys.push(row.r2_key);
      if (queuedKeys.length >= maxKeys) {
        break;
      }
    }
  }

  await deleteQueuedR2KeysInChunks(env, queuedKeys, maxDeleteBatches);
}

/**
 * Bytes occupied by retained versions of a single site that are NOT shared with
 * the site's live `site_files`. Each unique non-live R2 object is counted once.
 */
export async function getSiteVersionsBytes(db: D1Database, siteId: string): Promise<number> {
  try {
    const row = await db.prepare(`
      SELECT COALESCE(SUM(size_bytes), 0) AS total_bytes
      FROM (
        SELECT svf.r2_key, MAX(svf.size_bytes) AS size_bytes
        FROM site_version_files svf
        JOIN site_versions sv ON sv.id = svf.version_id
        WHERE sv.site_id = ?
          AND NOT EXISTS (
            SELECT 1
            FROM site_files sf
            WHERE sf.site_id = sv.site_id
              AND sf.r2_key = svf.r2_key
          )
        GROUP BY svf.r2_key
      )
    `).bind(siteId).first<{ total_bytes: number }>();
    return row?.total_bytes ?? 0;
  } catch (err) {
    if (isMissingTableError(err, 'site_versions') || isMissingTableError(err, 'site_version_files')) {
      return 0;
    }
    throw err;
  }
}

/**
 * Bytes occupied by retained versions across all active, non-expired sites owned
 * by `orgId` that are NOT shared with their site's live `site_files`.
 */
export async function getOrgVersionsBytes(db: D1Database, orgId: string): Promise<number> {
  try {
    // The live files of the org's sites are read once into `live`, which SQLite
    // searches through an automatic index. Probing site_files per version file
    // read every file of the site each time (issue #114).
    const row = await db.prepare(`
      WITH live AS MATERIALIZED (
        SELECT sf.site_id, sf.r2_key
        FROM sites s
        JOIN site_files sf ON sf.site_id = s.id
        WHERE s.org_id = ?1
          AND s.deleted_at IS NULL
          AND (s.expires_at IS NULL OR datetime(s.expires_at) > datetime('now'))
      )
      SELECT COALESCE(SUM(size_bytes), 0) AS total_bytes
      FROM (
        SELECT svf.r2_key, MAX(svf.size_bytes) AS size_bytes
        FROM site_version_files svf
        JOIN site_versions sv ON sv.id = svf.version_id
        JOIN sites s ON s.id = sv.site_id
        WHERE s.org_id = ?1
          AND s.deleted_at IS NULL
          AND (s.expires_at IS NULL OR datetime(expires_at) > datetime('now'))
          AND NOT EXISTS (
            SELECT 1
            FROM live
            WHERE live.site_id = sv.site_id
              AND live.r2_key = svf.r2_key
          )
        GROUP BY svf.r2_key
      )
    `).bind(orgId).first<{ total_bytes: number }>();
    return row?.total_bytes ?? 0;
  } catch (err) {
    if (isMissingTableError(err, 'site_versions') || isMissingTableError(err, 'site_version_files')) {
      return 0;
    }
    throw err;
  }
}

/**
 * Estimate bytes that will be freed from retained non-live version storage when
 * one new version is published and excess versions beyond `versionsKept` are pruned.
 */
export async function getPrunableVersionBytes(
  db: D1Database,
  siteId: string,
  versionsKept: number,
): Promise<number> {
  if (versionsKept <= 1) {
    return 0;
  }
  const keepBeforeInsert = versionsKept - 1;
  try {
    const row = await db.prepare(`
      SELECT COALESCE(SUM(size_bytes), 0) AS total_bytes
      FROM (
        SELECT svf.r2_key, MAX(svf.size_bytes) AS size_bytes
        FROM site_version_files svf
        WHERE svf.version_id IN (
          SELECT id FROM site_versions
          WHERE site_id = ?
          ORDER BY number DESC
          LIMIT -1 OFFSET ?
        )
          AND NOT EXISTS (
            SELECT 1
            FROM site_files sf
            WHERE sf.site_id = ?
              AND sf.r2_key = svf.r2_key
          )
          AND NOT EXISTS (
            SELECT 1
            FROM site_version_files other
            WHERE other.r2_key = svf.r2_key
              AND other.version_id NOT IN (
                SELECT id FROM site_versions
                WHERE site_id = ?
                ORDER BY number DESC
                LIMIT -1 OFFSET ?
              )
          )
        GROUP BY svf.r2_key
      )
    `).bind(siteId, keepBeforeInsert, siteId, siteId, keepBeforeInsert).first<{ total_bytes: number }>();
    return row?.total_bytes ?? 0;
  } catch (err) {
    if (isMissingTableError(err, 'site_versions') || isMissingTableError(err, 'site_version_files')) {
      return 0;
    }
    throw err;
  }
}

/**
 * Backfill statement for a legacy published site that predates versioning:
 * snapshots its current live `site_files` as version 1 before a replacement swaps them.
 */
export function buildLegacyBackfillVersionStatements(
  db: D1Database,
  site: Site,
): D1PreparedStatement[] {
  const versionId = nanoid(VERSION_ID_LENGTH);
  return [
    db.prepare(`
      INSERT INTO site_versions (id, site_id, number, root_path, size_bytes, file_count, created_at, created_by, label)
      SELECT ?, ?, 1, ?, ?, ?, ?, ?, NULL
      WHERE NOT EXISTS (
        SELECT 1 FROM site_versions WHERE site_id = ?
      )
    `).bind(
      versionId,
      site.id,
      site.root_path,
      site.size_bytes,
      site.file_count,
      site.published_at || site.created_at,
      site.user_id,
      site.id,
    ),
    db.prepare(`
      INSERT INTO site_version_files (version_id, path, r2_key, size_bytes, content_type)
      SELECT ?, path, r2_key, size_bytes, content_type
      FROM site_files
      WHERE site_id = ?
        AND EXISTS (
          SELECT 1 FROM site_versions WHERE id = ?
        )
    `).bind(versionId, site.id, versionId),
  ];
}

/**
 * Delete all retained `site_versions` and `site_version_files` for a site and
 * queue their DISTINCT non-live R2 objects for bulk deletion (skipping keys
 * still present in live `site_files` so live objects are not deleted twice).
 * When `deferR2Delete` is false (default), deletes up to `maxDeleteBatches`
 * chunks of 1,000 keys immediately via `BUCKET.delete(keys)` and leaves any
 * overflow safely in `pending_r2_deletions` for cron.
 */
export async function deleteSiteVersionsAndObjects(
  env: Env,
  siteId: string,
  options: {
    maxDeleteBatches?: number;
    deferR2Delete?: boolean;
  } = {},
): Promise<void> {
  try {
    const hasVersion = await env.DB.prepare(`
      SELECT 1 AS ok
      FROM site_versions
      WHERE site_id = ?
      LIMIT 1
    `).bind(siteId).first<{ ok: number }>();
    if (!hasVersion) {
      return;
    }

    const deferR2Delete = options.deferR2Delete ?? false;
    const maxDeleteBatches = Math.max(0, Math.floor(options.maxDeleteBatches ?? DEFAULT_MAX_R2_DELETE_BATCHES));
    const maxImmediateKeys = deferR2Delete ? 0 : maxDeleteBatches * R2_BULK_DELETE_CHUNK_SIZE;

    const immediateKeys: string[] = [];
    if (maxImmediateKeys > 0) {
      let after = '';
      while (immediateKeys.length < maxImmediateKeys) {
        const remaining = maxImmediateKeys - immediateKeys.length;
        const pageLimit = Math.min(PAGE_SIZE, remaining);
        const page = await env.DB.prepare(`
          SELECT DISTINCT svf.r2_key AS r2_key
          FROM site_version_files svf
          JOIN site_versions sv ON sv.id = svf.version_id
          WHERE sv.site_id = ?
            AND NOT EXISTS (
              SELECT 1
              FROM site_files sf
              WHERE sf.site_id = ?
                AND sf.r2_key = svf.r2_key
            )
            AND svf.r2_key > ?
          ORDER BY svf.r2_key ASC
          LIMIT ?
        `).bind(siteId, siteId, after, pageLimit).all<{ r2_key: string }>();

        const rows = page.results || [];
        for (const row of rows) {
          immediateKeys.push(row.r2_key);
        }
        if (rows.length < pageLimit) {
          break;
        }
        after = rows[rows.length - 1].r2_key;
      }
    }

    await env.DB.batch([
      env.DB.prepare(`
        INSERT OR IGNORE INTO pending_r2_deletions (r2_key)
        SELECT DISTINCT svf.r2_key
        FROM site_version_files svf
        JOIN site_versions sv ON sv.id = svf.version_id
        WHERE sv.site_id = ?
          AND NOT EXISTS (
            SELECT 1
            FROM site_files sf
            WHERE sf.site_id = ?
              AND sf.r2_key = svf.r2_key
          )
      `).bind(siteId, siteId),
      env.DB.prepare(`
        DELETE FROM site_version_files
        WHERE version_id IN (
          SELECT id FROM site_versions WHERE site_id = ?
        )
      `).bind(siteId),
      env.DB.prepare('DELETE FROM site_versions WHERE site_id = ?').bind(siteId),
    ]);

    if (immediateKeys.length > 0) {
      await deleteQueuedR2KeysInChunks(env, immediateKeys, maxDeleteBatches);
    }
  } catch (err) {
    if (isMissingTableError(err, 'site_versions') || isMissingTableError(err, 'site_version_files')) {
      return;
    }
    throw err;
  }
}

/**
 * Sweep orphaned versions belonging to sites that were soft-deleted outside the
 * direct delete route (for example, expired on read in `serveSite`). Bounded per
 * cron invocation, ordered oldest-deleted first, and isolated per site so one
 * failure cannot abort or starve other jobs.
 */
export async function cleanupDeletedSiteVersions(
  env: Env,
  options: { maxSites?: number } = {},
): Promise<number> {
  const maxSites = Math.max(1, Math.floor(options.maxSites ?? CLEANUP_BATCH_SIZE));
  let cleanedSites = 0;
  try {
    const rows = await env.DB.prepare(`
      SELECT sv.site_id AS site_id
      FROM site_versions sv
      JOIN sites s ON s.id = sv.site_id
      WHERE s.deleted_at IS NOT NULL
      GROUP BY sv.site_id
      ORDER BY MIN(datetime(s.deleted_at)) ASC, sv.site_id ASC
      LIMIT ?
    `).bind(maxSites).all<{ site_id: string }>();

    for (const { site_id: siteId } of rows.results || []) {
      try {
        await deleteSiteVersionsAndObjects(env, siteId, { deferR2Delete: true });
        cleanedSites++;
      } catch (err) {
        console.error(`Failed to clean up versions for deleted site ${siteId}:`, err);
      }
    }

    return cleanedSites;
  } catch (err) {
    if (isMissingTableError(err, 'site_versions') || isMissingTableError(err, 'site_version_files')) {
      return cleanedSites;
    }
    throw err;
  }
}

function isMissingTableError(err: unknown, table: string): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return message.includes('no such table') && message.includes(table);
}
