import { Hono } from 'hono';
import type { Env, Upload } from '../types.js';
import { TIER_LIMITS } from '../types.js';
import { getUserVersionsBytes } from '../lib/site-versions.js';

const user = new Hono<{ Bindings: Env }>();

/**
 * GET /me — Return current user's profile.
 */
user.get('/me', async (c) => {
  const currentUser = c.get('user');
  if (!currentUser) {
    return c.json({ error: 'Authentication required' }, 401);
  }

  // Get active file and site stats.
  const uploadStats = await c.env.DB.prepare(`
    SELECT
      COUNT(*) as total_uploads,
      COALESCE(SUM(size_bytes), 0) as total_bytes
    FROM uploads
    WHERE user_id = ?
      AND deleted_at IS NULL
      AND (expires_at IS NULL OR datetime(expires_at) > datetime('now'))
  `).bind(currentUser.id).first<{ total_uploads: number; total_bytes: number }>();

  const siteStats = await c.env.DB.prepare(`
    SELECT
      COUNT(*) as total_sites,
      SUM(CASE WHEN published_at IS NOT NULL THEN 1 ELSE 0 END) as published_sites,
      SUM(CASE WHEN published_at IS NULL THEN 1 ELSE 0 END) as total_site_drafts,
      COALESCE(SUM(CASE WHEN published_at IS NOT NULL THEN size_bytes ELSE 0 END), 0) as published_bytes,
      COALESCE(SUM(CASE WHEN published_at IS NULL THEN size_bytes ELSE 0 END), 0) as draft_bytes
    FROM sites
    WHERE user_id = ?
      AND deleted_at IS NULL
      AND (expires_at IS NULL OR datetime(expires_at) > datetime('now'))
  `).bind(currentUser.id).first<{
    total_sites: number;
    published_sites: number;
    total_site_drafts: number;
    published_bytes: number;
    draft_bytes: number;
  }>();

  let bundleStats: { total_bundles: number; total_bytes: number } | null = null;
  try {
    bundleStats = await c.env.DB.prepare(`
      SELECT
        COUNT(*) as total_bundles,
        COALESCE(SUM(size_bytes), 0) as total_bytes
      FROM bundles
      WHERE user_id = ?
        AND deleted_at IS NULL
        AND (expires_at IS NULL OR datetime(expires_at) > datetime('now'))
    `).bind(currentUser.id).first<{ total_bundles: number; total_bytes: number }>();
  } catch (err) {
    if (!isMissingTableError(err, 'bundles')) {
      throw err;
    }
    bundleStats = null;
  }

  const limits = TIER_LIMITS[currentUser.tier];
  const uploadBytes = uploadStats?.total_bytes || 0;
  const publishedSiteBytes = siteStats?.published_bytes || 0;
  const draftSiteBytes = siteStats?.draft_bytes || 0;
  const siteBytes = publishedSiteBytes + draftSiteBytes;
  const siteVersionsBytes = await getUserVersionsBytes(c.env.DB, currentUser.id);
  const bundleBytes = bundleStats?.total_bytes || 0;

  return c.json({
    id: currentUser.id,
    username: currentUser.github_username,
    email: currentUser.email,
    tier: currentUser.tier,
    created_at: currentUser.created_at,
    billing: {
      has_billing_account: currentUser.stripe_customer_id !== null,
    },
    stats: {
      total_uploads: uploadStats?.total_uploads || 0,
      total_sites: siteStats?.total_sites || 0,
      published_sites: siteStats?.published_sites || 0,
      total_site_drafts: siteStats?.total_site_drafts || 0,
      total_bundles: bundleStats?.total_bundles || 0,
      upload_bytes: uploadBytes,
      site_bytes: siteBytes,
      published_site_bytes: publishedSiteBytes,
      draft_site_bytes: draftSiteBytes,
      site_versions_bytes: siteVersionsBytes,
      bundle_bytes: bundleBytes,
      total_bytes: uploadBytes + siteBytes + siteVersionsBytes + bundleBytes,
    },
    limits: {
      maxFileSize: limits.maxFileSize,
      maxSiteSize: limits.maxSiteSize,
      maxSiteFiles: limits.maxSiteFiles,
      maxTotalStorage: limits.maxTotalStorage,
      maxExpiryHours: limits.maxExpiryHours,
      imageOnly: limits.imageOnly,
      customTtl: limits.customTtl,
      rateLimit: limits.rateLimit,
      versionsKept: limits.versionsKept,
    },
  });
});

/**
 * GET /uploads — List the authenticated user's uploads.
 * Query params:
 *   - limit: max results (default 50, max 100)
 *   - offset: pagination offset (default 0)
 *   - active: if "true", only show non-expired (default "true")
 */
user.get('/uploads', async (c) => {
  const currentUser = c.get('user');
  if (!currentUser) {
    return c.json({ error: 'Authentication required' }, 401);
  }

  const limit = Math.min(parseInt(c.req.query('limit') || '50'), 100);
  const offset = parseInt(c.req.query('offset') || '0');
  const activeOnly = c.req.query('active') !== 'false';

  let query = `
    SELECT u.id, u.filename, u.content_type, u.size_bytes, u.expires_at, u.created_at, u.deleted_at,
           COALESCE((SELECT ua.mode FROM upload_access ua WHERE ua.upload_id = u.id), 'link') AS access_mode
    FROM uploads u
    WHERE u.user_id = ?
  `;
  if (activeOnly) {
    query += ` AND u.deleted_at IS NULL AND (u.expires_at IS NULL OR datetime(u.expires_at) > datetime('now'))`;
  }
  query += ` ORDER BY u.created_at DESC LIMIT ? OFFSET ?`;

  const result = await c.env.DB.prepare(query)
    .bind(currentUser.id, limit, offset)
    .all<Upload & { access_mode: string }>();

  const uploads = (result.results || []).map(u => ({
    id: u.id,
    filename: u.filename,
    content_type: u.content_type,
    size_bytes: u.size_bytes,
    url: `${c.env.BASE_URL}/f/${u.id}`,
    expires_at: u.expires_at,
    created_at: u.created_at,
    expired: u.expires_at ? new Date(u.expires_at) < new Date() : false,
    deleted: u.deleted_at !== null,
    access_mode: u.access_mode || 'link',
  }));

  return c.json({ uploads, limit, offset });
});

export default user;

function isMissingTableError(err: unknown, table: string): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return message.includes('no such table') && message.includes(table);
}
