import type { Env } from '../types.js';
import { cleanSiteVisits } from '../lib/visits.js';
import { sendSiteExpiryWarnings } from './site-expiry-warnings.js';
import { maintainCustomDomains } from '../lib/custom-domains.js';
import { pruneCacheRevocations } from '../lib/site-cache.js';
import {
  DEFAULT_MAX_R2_DELETE_BATCHES,
  R2_BULK_DELETE_CHUNK_SIZE,
  cleanupDeletedSiteVersions,
  deletePendingR2KeyRows,
  deleteSiteVersionsAndObjects,
} from '../lib/site-versions.js';

const BATCH_SIZE = 100;
const MAX_EXPIRED_SITES_PER_RUN = 100;
const DELETED_SITE_VERSIONS_SWEEP_UTC_HOUR = 0;

/**
 * Cron handler: deletes expired files from R2 and marks them deleted in D1.
 * Runs every hour via Cloudflare Cron Triggers.
 */
export async function handleCleanup(env: Env, now = Date.now()): Promise<void> {
  let totalDeleted = 0;
  let totalSitesDeleted = 0;
  let totalDraftsDeleted = 0;
  let totalBundlesDeleted = 0;
  let totalCollectionsDeleted = 0;
  let totalCollectionsPurged = 0;
  let totalPendingObjectsDeleted = 0;

  await maintainCustomDomains(env);

  while (true) {
    // Find expired uploads not yet cleaned up
    const expired = await env.DB.prepare(`
      SELECT id FROM uploads
      WHERE expires_at IS NOT NULL
        AND datetime(expires_at) < datetime('now')
        AND deleted_at IS NULL
      LIMIT ?
    `).bind(BATCH_SIZE).all<{ id: string }>();

    if (!expired.results || expired.results.length === 0) {
      break;
    }

    const ids = expired.results.map(r => r.id);

    // Delete from R2 in parallel
    await Promise.all(ids.map(id => env.BUCKET.delete(id)));

    // Mark deleted in D1
    // D1 doesn't support IN with bind params well, so batch with individual updates
    const stmts = ids.map(id =>
      env.DB.prepare('UPDATE uploads SET deleted_at = datetime(\'now\') WHERE id = ?').bind(id)
    );
    await env.DB.batch(stmts);

    totalDeleted += ids.length;

    // If we got fewer than BATCH_SIZE, we're done
    if (ids.length < BATCH_SIZE) {
      break;
    }
  }

  const expiredSites = await env.DB.prepare(`
    SELECT id FROM sites
    WHERE expires_at IS NOT NULL
      AND datetime(expires_at) < datetime('now')
      AND deleted_at IS NULL
    ORDER BY datetime(expires_at) ASC, id ASC
    LIMIT ?
  `).bind(MAX_EXPIRED_SITES_PER_RUN).all<{ id: string }>();

  for (const { id: siteId } of expiredSites.results || []) {
    try {
      // Queue distinct non-live version keys BEFORE removing live site_files so live keys are not re-deleted.
      await deleteSiteVersionsAndObjects(env, siteId, { deferR2Delete: true });
      await queueAndDeleteSiteFiles(env, siteId);
      await env.DB.prepare("UPDATE sites SET deleted_at = datetime('now') WHERE id = ?").bind(siteId).run();
      totalSitesDeleted++;
    } catch (err) {
      console.error(`Failed to clean up expired site ${siteId}:`, err);
    }
  }

  // Every deletion path removes the site's versions itself, so this is only a
  // safety net for a deletion that failed half-way. It reads every
  // site_versions row, so it runs once a day instead of every hour.
  if (new Date(now).getUTCHours() === DELETED_SITE_VERSIONS_SWEEP_UTC_HOUR) {
    await cleanupDeletedSiteVersions(env, { maxSites: MAX_EXPIRED_SITES_PER_RUN });
  }

  // Drafts are temporary upload workspaces. A failed or interrupted publish
  // should not consume a user's quota for the full retention period.
  while (true) {
    const abandonedDrafts = await env.DB.prepare(`
      SELECT id FROM sites
      WHERE published_at IS NULL
        AND COALESCE(last_activity_at, created_at) < datetime('now', '-6 hours')
        AND deleted_at IS NULL
      LIMIT ?
    `).bind(BATCH_SIZE).all<{ id: string }>();

    if (!abandonedDrafts.results || abandonedDrafts.results.length === 0) {
      break;
    }

    const draftIds = abandonedDrafts.results.map(r => r.id);
    for (const draftId of draftIds) {
      const results = await env.DB.batch([
        env.DB.prepare(`
          INSERT OR IGNORE INTO pending_r2_deletions (r2_key)
          SELECT r2_key
          FROM site_files
          WHERE site_id = ?
            AND EXISTS (
              SELECT 1 FROM sites
              WHERE id = ?
                AND published_at IS NULL
                AND COALESCE(last_activity_at, created_at) < datetime('now', '-6 hours')
                AND deleted_at IS NULL
            )
        `).bind(draftId, draftId),
        env.DB.prepare(`
          UPDATE sites
          SET deleted_at = datetime('now'), upload_token = NULL, size_bytes = 0, file_count = 0
          WHERE id = ?
            AND published_at IS NULL
            AND COALESCE(last_activity_at, created_at) < datetime('now', '-6 hours')
            AND deleted_at IS NULL
        `).bind(draftId),
        env.DB.prepare(`
          DELETE FROM site_files
          WHERE site_id = ?
            AND EXISTS (
              SELECT 1 FROM sites WHERE id = ? AND deleted_at IS NOT NULL
            )
        `).bind(draftId, draftId),
      ]);

      if ((results[1]?.meta?.changes || 0) > 0) {
        totalDraftsDeleted++;
      }
    }

    if (draftIds.length < BATCH_SIZE) {
      break;
    }
  }

  try {
    while (true) {
      const expiredBundles = await env.DB.prepare(`
        SELECT id FROM bundles
        WHERE expires_at IS NOT NULL
          AND datetime(expires_at) < datetime('now')
          AND deleted_at IS NULL
        LIMIT ?
      `).bind(BATCH_SIZE).all<{ id: string }>();

      if (!expiredBundles.results || expiredBundles.results.length === 0) {
        break;
      }

      const bundleIds = expiredBundles.results.map(r => r.id);
      for (const bundleId of bundleIds) {
        await deleteBundleFiles(env, bundleId);
      }

      const stmts = bundleIds.map(bundleId =>
        env.DB.prepare('UPDATE bundles SET deleted_at = datetime(\'now\'), upload_token = NULL WHERE id = ?').bind(bundleId)
      );
      await env.DB.batch(stmts);

      totalBundlesDeleted += bundleIds.length;

      if (bundleIds.length < BATCH_SIZE) {
        break;
      }
    }
  } catch (err) {
    if (!isMissingTableError(err, 'bundles') && !isMissingTableError(err, 'bundle_files')) {
      throw err;
    }
  }

  // Collections expire 24h after creation when empty, or once their last member site
  // expires/deletes. Soft-deleting preserves the (slug, user_id, deleted_at) row for
  // 30 days as a different-owner tombstone, then hard-deletes it to release the slug.
  try {
    const expiredCollections = await env.DB.prepare(`
      UPDATE collections
      SET deleted_at = datetime('now')
      WHERE deleted_at IS NULL
        AND (
          (
            NOT EXISTS (
              SELECT 1 FROM collection_sites cs WHERE cs.collection_id = collections.id
            )
            AND datetime(created_at) < datetime('now', '-24 hours')
          )
          OR (
            EXISTS (
              SELECT 1 FROM collection_sites cs WHERE cs.collection_id = collections.id
            )
            AND NOT EXISTS (
              SELECT 1
              FROM collection_sites cs
              JOIN sites s ON s.id = cs.site_id
              WHERE cs.collection_id = collections.id
                AND s.deleted_at IS NULL
                AND s.published_at IS NOT NULL
                AND (s.expires_at IS NULL OR datetime(s.expires_at) > datetime('now'))
            )
          )
        )
    `).run();
    totalCollectionsDeleted = expiredCollections.meta?.changes || 0;

    await env.DB.prepare(`
      DELETE FROM collection_sites
      WHERE collection_id IN (
        SELECT id FROM collections WHERE deleted_at IS NOT NULL
      )
    `).run();

    const purgedCollections = await env.DB.prepare(`
      DELETE FROM collections
      WHERE deleted_at IS NOT NULL
        AND datetime(deleted_at) <= datetime('now', '-30 days')
    `).run();
    totalCollectionsPurged = purgedCollections.meta?.changes || 0;
  } catch (err) {
    if (!isMissingTableError(err, 'collections') && !isMissingTableError(err, 'collection_sites')) {
      console.error('Failed to clean up expired collections:', err);
    }
  }

  // Also clean up expired auth sessions
  await env.DB.prepare(`
    DELETE FROM auth_sessions WHERE datetime(expires_at) < datetime('now')
  `).run();

  try {
    await env.DB.prepare(`
      DELETE FROM idempotency_keys WHERE datetime(expires_at) < datetime(?)
    `).bind(new Date(now).toISOString()).run();
  } catch (err) {
    if (!isMissingTableError(err, 'idempotency_keys')) {
      throw err;
    }
  }

  // Clean up old rate limit records (2h retention, beyond the 1h window)
  await env.DB.prepare(`
    DELETE FROM rate_limits WHERE created_at < datetime('now', '-2 hours')
  `).run();

  // Spent or expired one-time access codes.
  await env.DB.prepare(`
    DELETE FROM access_codes WHERE datetime(expires_at) < datetime('now') OR attempts >= 5
  `).run();

  for (let batchIndex = 0; batchIndex < DEFAULT_MAX_R2_DELETE_BATCHES; batchIndex++) {
    const pendingObjects = await env.DB.prepare(`
      SELECT r2_key FROM pending_r2_deletions
      LIMIT ?
    `).bind(R2_BULK_DELETE_CHUNK_SIZE).all<{ r2_key: string }>();

    const keys = (pendingObjects.results || []).map(row => row.r2_key);
    if (keys.length === 0) {
      break;
    }

    try {
      await env.BUCKET.delete(keys);
      await deletePendingR2KeyRows(env.DB, keys);
      totalPendingObjectsDeleted += keys.length;
    } catch (err) {
      console.error(`Failed to delete ${keys.length} pending R2 object(s):`, err);
      break;
    }

    if (keys.length < R2_BULK_DELETE_CHUNK_SIZE) {
      break;
    }
  }

  await cleanSiteVisits(env.DB);

  try {
    await pruneCacheRevocations(env, now);
  } catch (err) {
    console.error('Failed to prune site cache revocation markers:', err);
  }

  console.log(
    `Cleanup complete: ${totalDeleted} expired uploads deleted, ` +
    `${totalSitesDeleted} expired sites deleted, ${totalDraftsDeleted} abandoned site drafts deleted, ` +
    `${totalBundlesDeleted} expired bundles deleted, ` +
    `${totalCollectionsDeleted} expired collections deleted, ${totalCollectionsPurged} collection tombstones purged, ` +
    `${totalPendingObjectsDeleted} pending objects deleted`
  );

  try {
    await sendSiteExpiryWarnings(env, now);
  } catch (error) {
    console.error('Site expiry warning job failed:', error);
  }
}

async function queueAndDeleteSiteFiles(env: Env, siteId: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(`
      INSERT OR IGNORE INTO pending_r2_deletions (r2_key)
      SELECT r2_key FROM site_files WHERE site_id = ?
    `).bind(siteId),
    env.DB.prepare('DELETE FROM site_files WHERE site_id = ?').bind(siteId),
  ]);
}

async function deleteBundleFiles(env: Env, bundleId: string): Promise<void> {
  while (true) {
    const files = await env.DB.prepare(`
      SELECT r2_key FROM bundle_files WHERE bundle_id = ? LIMIT ?
    `).bind(bundleId, BATCH_SIZE).all<{ r2_key: string }>();

    const keys = files.results || [];
    if (keys.length === 0) {
      break;
    }

    await Promise.all(keys.map(file => env.BUCKET.delete(file.r2_key)));

    const placeholders = keys.map(() => '?').join(',');
    await env.DB.prepare(`
      DELETE FROM bundle_files WHERE bundle_id = ? AND r2_key IN (${placeholders})
    `).bind(bundleId, ...keys.map(file => file.r2_key)).run();
  }
}

function isMissingTableError(err: unknown, table: string): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return message.includes('no such table') && message.includes(table);
}
