import type { Context } from 'hono';
import type { Env, Site, SiteFile } from '../types.js';
import { isExpired } from './expiry.js';
import { guessContentType } from './content-type.js';
import { recordSiteVisit } from './visits.js';
import { normalizeSitePath } from './site-path.js';
import { hasProductEvent, logProductEvent, productEventsEnabled } from './events.js';
import {
  getSiteAccess,
  hasSiteAccess,
  isProtectedPolicy,
  renderAccessGate,
} from './site-access.js';

type AppContext = Context<{ Bindings: Env }>;

export async function serveSite(
  c: AppContext,
  identifier: string,
  pathname: string,
  browserReturnPath = pathname,
): Promise<Response> {
  const site = await getPublishedSiteByIdentifier(c.env, identifier);

  if (!site) {
    return c.json({ error: 'Site not found' }, 404);
  }

  if (isExpired(site.expires_at)) {
    c.executionCtx.waitUntil(deleteSiteObjectsAndMarkDeleted(c.env, site.id));
    return c.json({ error: 'This site has expired' }, 410);
  }

  const access = await getSiteAccess(c.env, site.id);
  const protectedSite = isProtectedPolicy(access);
  if (protectedSite && !(await hasSiteAccess(c.req.raw, c.env, access))) {
    return renderAccessGate({ kind: 'site', id: site.id }, access.mode === 'email' ? 'email' : 'password', browserReturnPath);
  }

  const path = pathname === '/'
    ? site.root_path
    : normalizeSitePath(safeDecode(pathname.replace(/^\/+/, '')));

  if (!path) {
    return c.json({ error: 'File not found' }, 404);
  }

  const file = await c.env.DB.prepare(`
    SELECT site_id, path, content_type, size_bytes, r2_key, created_at
    FROM site_files
    WHERE site_id = ? AND path = ?
  `).bind(site.id, path).first<SiteFile>();

  if (!file) {
    return c.json({ error: 'File not found' }, 404);
  }

  const object = await c.env.BUCKET.get(file.r2_key);
  if (!object) {
    return c.json({ error: 'File not found' }, 404);
  }

  const headers = new Headers();
  const contentType = file.content_type || guessContentType(file.path);
  headers.set('Content-Type', contentType);
  headers.set('Content-Length', String(file.size_bytes));
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Robots-Tag', 'noindex, nofollow, noarchive');
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('Cache-Control', protectedSite ? 'private, no-store' : 'public, max-age=300');
  headers.set('Content-Disposition', `inline; filename="${escapeHeaderFilename(file.path.split('/').pop() || 'index')}"`);
  headers.set('Access-Control-Allow-Origin', '*');
  headers.set('Link', '<mailto:abuse@vanish.sh>; rel="abuse"');

  c.executionCtx.waitUntil(logSiteFirstServed(c.env, site));

  const response = new Response(object.body, { headers });
  recordSiteVisit(c.env.DB, c.executionCtx, c.req.raw, response, site, c.get('user')?.id);
  return response;
}

export async function deleteSiteObjectsAndMarkDeleted(env: Env, id: string): Promise<void> {
  while (true) {
    const files = await env.DB.prepare(`
      SELECT r2_key FROM site_files WHERE site_id = ? LIMIT 100
    `).bind(id).all<{ r2_key: string }>();

    const keys = files.results || [];
    if (keys.length === 0) {
      break;
    }

    await Promise.all(keys.map(file => env.BUCKET.delete(file.r2_key)));

    const placeholders = keys.map(() => '?').join(',');
    await env.DB.prepare(`
      DELETE FROM site_files WHERE site_id = ? AND r2_key IN (${placeholders})
    `).bind(id, ...keys.map(file => file.r2_key)).run();
  }

  await markSiteDeleted(env, id);
}

async function markSiteDeleted(env: Env, id: string): Promise<void> {
  await env.DB.prepare(`
    UPDATE sites SET deleted_at = datetime('now') WHERE id = ?
  `).bind(id).run();
}

async function getPublishedSiteByIdentifier(env: Env, identifier: string): Promise<Site | null> {
  const idMatch = await env.DB.prepare(`
    SELECT id, user_id, name, root_path, slug, upload_token, size_bytes, file_count, expected_file_count,
           expires_at, published_at, created_at, last_activity_at, deleted_at
    FROM sites
    WHERE id = ?
      AND deleted_at IS NULL
      AND published_at IS NOT NULL
    LIMIT 1
  `).bind(identifier).first<Site>();
  if (idMatch) {
    return idMatch;
  }

  return env.DB.prepare(`
    SELECT id, user_id, name, root_path, slug, upload_token, size_bytes, file_count, expected_file_count,
           expires_at, published_at, created_at, last_activity_at, deleted_at
    FROM sites
    WHERE slug = ?
      AND deleted_at IS NULL
      AND published_at IS NOT NULL
    LIMIT 1
  `).bind(identifier).first<Site>();
}

async function logSiteFirstServed(env: Env, site: Site): Promise<void> {
  if (!productEventsEnabled(env)) {
    return;
  }

  if (await hasProductEvent(env, 'site_first_served', site.id)) {
    return;
  }

  await logProductEvent(env, {
    name: 'site_first_served',
    userId: site.user_id,
    siteId: site.id,
    properties: {
      tier: site.user_id ? null : 'anonymous',
    },
  });
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function escapeHeaderFilename(filename: string): string {
  return filename.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}
