import type { Site, SiteFile, SiteRewrite, SiteSettings } from '../types.js';
import { normalizeSitePath } from './site-path.js';

const ROUTING_CONFIG_PATH = 'vanish.json';
const PARAMETER = /^:[A-Za-z_]\w*$/;

export function decodeRoutingPath(pathname: string): { path: string; trailingSlash: boolean } | null {
  try {
    const decoded = decodeURIComponent(pathname);
    if (decoded === '/') return { path: '', trailingSlash: true };
    if (decoded.includes('//') || /[\\\x00-\x1f\x7f]/.test(decoded)) return null;

    const trailingSlash = decoded.endsWith('/');
    const rawPath = decoded.slice(1, trailingSlash ? -1 : undefined);
    const path = normalizeSitePath(rawPath);
    return path && path === rawPath && path !== ROUTING_CONFIG_PATH ? { path, trailingSlash } : null;
  } catch {
    return null;
  }
}

export async function findSiteFile(db: D1Database, siteId: string, path: string): Promise<SiteFile | null> {
  if (path === ROUTING_CONFIG_PATH) return null;

  return db.prepare(`
    SELECT site_id, path, content_type, size_bytes, r2_key, created_at
    FROM site_files
    WHERE site_id = ? AND path = ?
  `).bind(siteId, path).first<SiteFile>();
}

export async function resolveSiteRoute(
  db: D1Database,
  site: Site,
  request: { path: string; trailingSlash: boolean },
  settings: SiteSettings,
): Promise<{ file: SiteFile } | { redirect: true } | null> {
  const { path, trailingSlash } = request;
  const pathname = path ? `/${path}${trailingSlash ? '/' : ''}` : '/';
  const rewrite = settings.rewrites.find(rule => matchesRewrite(rule.source, pathname));
  if (rewrite) {
    const file = await findSiteFile(db, site.id, rewriteDestination(rewrite, site.root_path));
    if (file) return { file };
  }

  if (path) {
    const index = await findSiteFile(db, site.id, `${path}/index.html`);
    if (index) return trailingSlash ? { file: index } : { redirect: true };

    if (settings.cleanUrls && !trailingSlash) {
      const file = await findSiteFile(db, site.id, `${path}.html`);
      if (file) return { file };
    }
  }

  if (settings.spaFallback) {
    const file = await findSiteFile(db, site.id, site.root_path);
    if (file) return { file };
  }

  return null;
}

export function isSupportedRewriteSource(source: string): boolean {
  // The settings validator handles path structure. Only these two pattern
  // tokens are supported, and a wildcard must be the last character.
  const prefix = source.endsWith('*') ? source.slice(0, -1) : source;
  return !/[*+(){}\[\]]/.test(prefix) &&
    prefix.split('/').every(segment => !segment.includes(':') || PARAMETER.test(segment)) &&
    !(source.endsWith('*') && PARAMETER.test(prefix.split('/').at(-1) ?? ''));
}

function matchesRewrite(source: string, pathname: string): boolean {
  if (!isSupportedRewriteSource(source)) return false;

  const wildcard = source.endsWith('*');
  const pattern = (wildcard ? source.slice(0, -1) : source).split('/');
  const segments = pathname.split('/');
  if (segments.length < pattern.length || (!wildcard && segments.length !== pattern.length)) return false;

  return pattern.every((part, index) => {
    const segment = segments[index];
    if (wildcard && index === pattern.length - 1) return segment.startsWith(part);
    return PARAMETER.test(part) ? segment.length > 0 : segment === part;
  });
}

function rewriteDestination(rule: SiteRewrite, rootPath: string): string {
  return rule.destination === '/' ? rootPath : rule.destination.slice(1);
}

export async function missingRewriteDestination(
  db: D1Database,
  site: Site,
  rewrites: SiteRewrite[],
): Promise<string | undefined> {
  const paths = [...new Set(rewrites.map(rule => rewriteDestination(rule, site.root_path)))];
  if (paths.includes(ROUTING_CONFIG_PATH)) return ROUTING_CONFIG_PATH;

  // Keep each query below D1's limit of 100 bound parameters.
  for (let offset = 0; offset < paths.length; offset += 99) {
    const chunk = paths.slice(offset, offset + 99);
    const { results } = await db.prepare(`
      SELECT path FROM site_files
      WHERE site_id = ? AND path IN (${chunk.map(() => '?').join(', ')})
    `).bind(site.id, ...chunk).all<{ path: string }>();
    const files = new Set(results.map(file => file.path));
    const missing = chunk.find(path => !files.has(path));
    if (missing !== undefined) return missing;
  }

  return undefined;
}
