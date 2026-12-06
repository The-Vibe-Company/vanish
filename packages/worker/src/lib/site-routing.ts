import type { Site, SiteFile, SiteRewrite, SiteSettings } from '../types.js';
import { normalizeSitePath } from './site-path.js';

const ROUTING_CONFIG_PATHS = new Set(['vanish.json', 'vercel.json']);
const PARAMETER = /^:[A-Za-z_]\w*$/;

export function decodeRoutingPath(pathname: string): { path: string; trailingSlash: boolean } | null {
  const decoded = decodeSiteUrlPath(pathname);
  if (decoded === '/') return { path: '', trailingSlash: true };
  if (!decoded || decoded.includes('//') || /[\\\x00-\x1f\x7f]/.test(decoded)) return null;

  const trailingSlash = decoded.endsWith('/');
  const rawPath = decoded.slice(1, trailingSlash ? -1 : undefined);
  const path = normalizeSitePath(rawPath);
  return path && path === rawPath && !ROUTING_CONFIG_PATHS.has(path) ? { path, trailingSlash } : null;
}

export function decodeSiteUrlPath(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

export function normalizeSiteRootPath(input: string): string | null {
  const path = normalizeSitePath(input);
  return path && !ROUTING_CONFIG_PATHS.has(path) ? path : null;
}

export async function findSiteFile(db: D1Database, siteId: string, path: string): Promise<SiteFile | null> {
  if (ROUTING_CONFIG_PATHS.has(path)) return null;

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
): Promise<{ file: SiteFile; fallback?: true } | { redirect: true } | null> {
  const { path, trailingSlash } = request;
  const pathname = path ? `/${path}${trailingSlash ? '/' : ''}` : '/';
  const rewrite = settings.rewrites.find(rule => matchesRewrite(rule.source, pathname));
  if (rewrite) {
    const file = await findSiteFile(db, site.id, rewriteDestination(rewrite, site.root_path));
    if (file) return rewrite.source === '/*' ? { file, fallback: true } : { file };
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
    if (file) return { file, fallback: true };
  }

  return null;
}

export function isSupportedRewriteSource(source: string): boolean {
  return parseRewriteSource(source) !== null;
}

function parseRewriteSource(source: string): { wildcard: boolean; segments: Array<{ value: string; parameter: boolean }> } | null {
  const wildcard = source.endsWith('*');
  const prefix = source.endsWith('*') ? source.slice(0, -1) : source;
  if (/[*+(){}\[\]]/.test(prefix)) return null;

  const segments = [];
  for (const raw of prefix.slice(1).split('/')) {
    const parameter = PARAMETER.test(raw);
    if (!parameter && raw.includes(':')) return null;
    const value = decodeSiteUrlPath(raw);
    if (value === null || /[/\\\x00-\x1f\x7f]/.test(value) || value === '.' || value === '..') return null;
    segments.push({ value, parameter });
  }
  if (segments[0]?.value.toLowerCase() === '.vanish' || (wildcard && segments.at(-1)?.parameter)) return null;
  return { wildcard, segments };
}

function matchesRewrite(source: string, pathname: string): boolean {
  const pattern = parseRewriteSource(source);
  if (!pattern) return false;

  const { wildcard, segments: parts } = pattern;
  const segments = pathname.slice(1).split('/');
  if (segments.length < parts.length || (!wildcard && segments.length !== parts.length)) return false;

  return parts.every((part, index) => {
    const segment = segments[index];
    if (wildcard && index === parts.length - 1) return segment.startsWith(part.value);
    return part.parameter ? segment.length > 0 : segment === part.value;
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
  const configPath = paths.find(path => ROUTING_CONFIG_PATHS.has(path));
  if (configPath) return configPath;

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
