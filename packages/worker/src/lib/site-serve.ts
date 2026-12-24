import type { Context } from 'hono';
import type { Env, Site, SiteAccess, SiteFile, SiteSettings } from '../types.js';
import { SITE_HEALTH_PATH } from './site-health.js';
import { siteHealthResponse } from '../routes/site-health.js';
import { isExpired } from './expiry.js';
import { guessContentType } from './content-type.js';
import { recordSiteVisit } from './visits.js';
import { serveShowcase } from './showcase.js';
import { getActiveSiteRouting } from './site-settings.js';
import { decodeRoutingPath, findSiteFile, resolveSiteRoute } from './site-routing.js';
import { hasProductEvent, logProductEvent, productEventsEnabled } from './events.js';
import { deleteSiteVersionsAndObjects } from './site-versions.js';
import { temporarilyUnavailable } from './d1-availability.js';
import {
  canServeStale,
  forgetSite,
  forgetSiteId,
  getCachedSite,
  isFresh,
  rememberFile,
  rememberSite,
  siteRevocationKey,
  type CachedSite,
  type CachedSiteRow,
} from './site-cache.js';
import {
  getSiteAccess,
  hasSiteAccess,
  isProtectedPolicy,
  accessRequired,
} from './site-access.js';

type AppContext = Context<{ Bindings: Env }>;
/** Published site plus its presentation, read in the same query (no extra round trip). */
type ServedSite = CachedSiteRow;

/** A lookup this request cannot answer: D1 failed, or a stale entry lacks it. */
class SiteLookupUnavailable extends Error {}

interface SiteLookups {
  file(path: string): Promise<SiteFile | null>;
  routing(): Promise<SiteSettings | null>;
}

export async function serveSite(
  c: AppContext,
  identifier: string,
  pathname: string,
  browserReturnPath = pathname,
): Promise<Response> {
  return (await serveSiteIfFound(c, identifier, pathname, browserReturnPath))
    ?? notFound(c, false, 'Site not found');
}

/**
 * Resolves and serves a published site if `identifier` matches one; returns
 * `null` when no published site owns `identifier`. The reserved health path
 * always returns a health response, including for unknown sites. An existing site's
 * 404/410/access-gate response is returned directly so callers never perform
 * an extra D1 read or fall through to a collection on the site hot path.
 *
 * Public (`link`) sites resolve through the short-lived site cache: a visit
 * within SITE_CACHE_TTL_MS of the last one reads nothing from D1, and the last
 * known resolution answers while D1 refuses (see site-cache.ts). When D1
 * fails and the cache cannot vouch for the site, the answer is 503.
 */
export async function serveSiteIfFound(
  c: AppContext,
  identifier: string,
  pathname: string,
  browserReturnPath = pathname,
): Promise<Response | null> {
  if (pathname === SITE_HEALTH_PATH) {
    return siteHealthResponse(c, identifier);
  }

  const resolved = await resolveSite(c, identifier, browserReturnPath);
  if (!resolved || resolved instanceof Response) {
    return resolved;
  }

  try {
    return await serveResolvedSite(c, resolved, pathname);
  } catch (error) {
    if (!(error instanceof SiteLookupUnavailable)) throw error;
    return temporarilyUnavailable(c);
  }
}

interface ResolvedSite {
  entry: CachedSite;
  protectedSite: boolean;
  /** Served from an entry older than the TTL because D1 failed. */
  stale: boolean;
}

async function resolveSite(
  c: AppContext,
  identifier: string,
  browserReturnPath: string,
): Promise<ResolvedSite | Response | null> {
  const now = Date.now();
  const cached = getCachedSite(identifier);
  if (cached && isFresh(cached, now) && !isExpired(cached.site.expires_at)) {
    return { entry: cached, protectedSite: false, stale: false };
  }

  let site: ServedSite | null;
  let access: SiteAccess | null = null;
  try {
    site = await getPublishedSiteByIdentifier(c.env, identifier);
    if (site && !isExpired(site.expires_at)) access = await getSiteAccess(c.env, site.id);
  } catch (error) {
    console.error('Site lookup failed:', error);
    if (cached && await canServeStale(c.env, cached, siteRevocationKey(cached.site.id), cached.site.expires_at, now)) {
      return { entry: cached, protectedSite: false, stale: true };
    }
    return temporarilyUnavailable(c);
  }

  if (!site) {
    forgetSite(identifier);
    return null;
  }

  if (isExpired(site.expires_at)) {
    forgetSite(identifier);
    c.executionCtx.waitUntil(deleteExpiredSite(c.env, site.id));
    return c.json({ error: 'This site has expired' }, 410);
  }

  if (isProtectedPolicy(access)) {
    // Protected sites are never cached: every request checks the policy in D1.
    forgetSite(identifier);
    if (!(await hasSiteAccess(c.req.raw, c.env, access))) {
      // Keep the query string, so a `?frame=<device>` link (or the page's own state) survives the gate.
      const returnPath = browserReturnPath + new URL(c.req.url).search;
      return accessRequired(c.req.raw, { kind: 'site', id: site.id }, access, returnPath, c.env.BASE_URL);
    }
    return { entry: { identifier, site, fetchedAt: now, files: new Map() }, protectedSite: true, stale: false };
  }

  return { entry: rememberSite(identifier, site, now), protectedSite: false, stale: false };
}

function siteLookups(env: Env, entry: CachedSite, stale: boolean): SiteLookups {
  return {
    async file(path) {
      if (entry.files.has(path)) return entry.files.get(path)!;
      if (stale) throw new SiteLookupUnavailable();
      let file: SiteFile | null;
      try {
        file = await findSiteFile(env.DB, entry.site.id, path);
      } catch (error) {
        console.error('Site file lookup failed:', error);
        throw new SiteLookupUnavailable();
      }
      rememberFile(entry, path, file);
      return file;
    },
    async routing() {
      if (entry.routing !== undefined) return entry.routing;
      if (stale) throw new SiteLookupUnavailable();
      try {
        entry.routing = await getActiveSiteRouting(env.DB, entry.site.id);
      } catch (error) {
        console.error('Site routing lookup failed:', error);
        throw new SiteLookupUnavailable();
      }
      return entry.routing;
    },
  };
}

async function serveResolvedSite(c: AppContext, resolved: ResolvedSite, pathname: string): Promise<Response> {
  const { entry: { site }, protectedSite, stale } = resolved;
  const lookups = siteLookups(c.env, resolved.entry, stale);
  const serve = async (file: SiteFile, status: 200 | 404, fallback = false) => {
    const response = await serveFile(c, site, file, protectedSite, status, fallback, stale);
    // A stale entry whose object is gone may describe a deleted site: do not guess.
    if (!response && stale) throw new SiteLookupUnavailable();
    return response;
  };

  const request = decodeRoutingPath(pathname);
  const json = acceptsJson(c.req.header('Accept'));
  if (request) {
    if (!request.trailingSlash || !request.path) {
      const exact = await lookups.file(request.path || site.root_path);
      if (exact) {
        const response = await serve(exact, 200);
        if (response) return response;
      }
    }

    const settings = await lookups.routing();
    const route = settings ? await resolveSiteRoute(lookups.file, site, request, settings) : null;
    if (route && 'redirect' in route) {
      const url = new URL(c.req.url);
      // Keep the current hostname and any local /s prefix.
      const headers = siteHeaders(protectedSite);
      headers.set('Location', `/${url.pathname.replace(/^\/+/, '')}/${url.search}`);
      return new Response(null, { status: 308, headers });
    }
    if (route) {
      const response = await serve(route.file, 200, route.fallback);
      if (response) return response;
    }

    if (!json) {
      const errorFile = await lookups.file(settings?.notFoundPath ?? '404.html');
      if (errorFile) {
        const response = await serve(errorFile, 404);
        if (response) return response;
      }
    }
  }

  return notFound(c, protectedSite);
}

async function serveFile(
  c: AppContext,
  site: ServedSite,
  file: SiteFile,
  protectedSite: boolean,
  status: 200 | 404,
  fallback = false,
  stale = false,
): Promise<Response | null> {
  const headers = siteHeaders(protectedSite);
  headers.set('Content-Type', file.content_type || guessContentType(file.path));
  headers.set('Content-Length', String(file.size_bytes));
  const filename = file.path.split('/').pop() || 'index';
  headers.set('Content-Disposition', inlineFilename(filename));
  if (status === 404) headers.set('Vary', 'Accept');
  if (status === 404 || fallback) headers.set('Cache-Control', 'no-store');

  const showcase = status === 200 ? await serveShowcase(c, site.presentation, headers, { linkFrames: Boolean(site.user_id) }) : null;
  if (showcase) {
    // Only a stored page is wrapped, so the shell never frames a 404.
    if (!(await c.env.BUCKET.head(file.r2_key))) return null;
    // The shell is the top-level visit; the framed page load is not counted again.
    // A stale answer means D1 is refusing queries: skip the writes.
    if (!stale) recordSiteVisit(c.env.DB, c.executionCtx, c.req.raw, showcase, site, c.get('user')?.id);
    return showcase;
  }

  const object = await c.env.BUCKET.get(file.r2_key);
  if (!object) return null;

  const response = new Response(object.body, { status, headers });
  if (status === 200 && !stale) {
    c.executionCtx.waitUntil(logSiteFirstServed(c.env, site));
    recordSiteVisit(c.env.DB, c.executionCtx, c.req.raw, response, site, c.get('user')?.id);
  }
  return response;
}

function siteHeaders(protectedSite: boolean): Headers {
  return new Headers({
    'X-Content-Type-Options': 'nosniff',
    'X-Robots-Tag': 'noindex, nofollow, noarchive',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': protectedSite ? 'private, no-store' : 'public, max-age=300',
    'Access-Control-Allow-Origin': '*',
    Link: '<mailto:abuse@vanish.sh>; rel="abuse"',
  });
}

function acceptsJson(accept: string | undefined): boolean {
  return accept?.split(',').some(entry => {
    const [type, ...parameters] = entry.toLowerCase().split(';');
    const quality = parameters.find(parameter => parameter.trimStart().startsWith('q='));
    return type.trim() === 'application/json' && (quality === undefined || Number(quality.split('=')[1]) > 0);
  }) ?? false;
}

function notFound(c: AppContext, protectedSite: boolean, error = 'File not found'): Response {
  const headers = siteHeaders(protectedSite);
  headers.set('Cache-Control', 'no-store');
  headers.set('Vary', 'Accept');
  if (acceptsJson(c.req.header('Accept'))) {
    headers.set('Content-Type', 'application/json; charset=utf-8');
    return new Response(JSON.stringify({ error }), { status: 404, headers });
  }

  headers.set('Content-Type', 'text/html; charset=utf-8');
  return new Response(
    '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="robots" content="noindex"><title>Page not found</title><h1>Page not found</h1></html>',
    { status: 404, headers },
  );
}

/** Removes an expired site with its version snapshots, like the hourly cleanup does. */
async function deleteExpiredSite(env: Env, id: string): Promise<void> {
  await deleteSiteVersionsAndObjects(env, id, { deferR2Delete: true });
  await deleteSiteObjectsAndMarkDeleted(env, id);
}

/**
 * Deletes the live objects before marking the site deleted. The site cache
 * relies on this order: a stale entry whose object is gone is never served.
 */
export async function deleteSiteObjectsAndMarkDeleted(env: Env, id: string): Promise<void> {
  forgetSiteId(id);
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
    UPDATE sites SET deleted_at = datetime('now') WHERE id = ? AND deleted_at IS NULL
  `).bind(id).run();
}

async function getPublishedSiteByIdentifier(env: Env, identifier: string): Promise<ServedSite | null> {
  const idMatch = await env.DB.prepare(`
    SELECT id, user_id, name, root_path, slug, upload_token, size_bytes, file_count, expected_file_count,
           expires_at, published_at, created_at, last_activity_at, deleted_at,
           (SELECT presentation FROM site_settings WHERE site_id = sites.id) AS presentation
    FROM sites
    WHERE id = ?
      AND deleted_at IS NULL
      AND published_at IS NOT NULL
    LIMIT 1
  `).bind(identifier).first<ServedSite>();
  if (idMatch) {
    return idMatch;
  }

  return env.DB.prepare(`
    SELECT id, user_id, name, root_path, slug, upload_token, size_bytes, file_count, expected_file_count,
           expires_at, published_at, created_at, last_activity_at, deleted_at,
           (SELECT presentation FROM site_settings WHERE site_id = sites.id) AS presentation
    FROM sites
    WHERE slug = ?
      AND deleted_at IS NULL
      AND published_at IS NOT NULL
    LIMIT 1
  `).bind(identifier).first<ServedSite>();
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

function inlineFilename(filename: string): string {
  if (/[^\x20-\x7e]/.test(filename)) {
    const encoded = encodeURIComponent(filename).replace(/['()*]/g, character =>
      `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
    );
    return `inline; filename*=UTF-8''${encoded}`;
  }
  return `inline; filename="${filename.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}
