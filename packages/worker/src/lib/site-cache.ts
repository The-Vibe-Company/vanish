import type { Env, Site, SiteFile, SiteSettings } from '../types.js';

/**
 * Short-lived, per-isolate memory of how public sites resolve, so a visit to a
 * site that was just served does not read D1 again, and the last known
 * resolution can still be served while D1 refuses queries (issue #114).
 *
 * Only a published, unexpired site whose access mode is `link` is remembered.
 * A fresh entry (younger than SITE_CACHE_TTL_MS) answers without D1. An older
 * entry is used only when D1 fails, and only when nothing says it may be wrong:
 * - the site has not expired according to its remembered `expires_at`;
 * - no revocation marker in R2 is newer than the entry (access, slug, expiry
 *   and custom domain changes write one before they touch D1);
 * - the R2 object being served still exists (a deletion removes the site's
 *   live objects before it marks the site deleted);
 * - the entry is younger than SITE_CACHE_STALE_MAX_MS.
 * In any other case the caller answers 503 rather than guess.
 */
export const SITE_CACHE_TTL_MS = 30_000;
export const SITE_CACHE_STALE_MAX_MS = 24 * 60 * 60 * 1000;
/** Margin between the R2 marker clock and the isolate clock. */
const REVOCATION_CLOCK_SKEW_MS = 5 * 60 * 1000;
const MAX_SITES = 500;
const MAX_HOSTS = 500;
const MAX_LOOKUPS_PER_SITE = 64;
export const REVOCATION_PREFIX = '.vanish/cache-revocations/';

export type CachedSiteRow = Site & { presentation?: string | null };

export interface CachedSite {
  identifier: string;
  site: CachedSiteRow;
  fetchedAt: number;
  /** undefined until the routing settings were read for this entry. */
  routing?: SiteSettings | null;
  files: Map<string, SiteFile | null>;
}

interface CachedHost {
  siteId: string;
  fetchedAt: number;
}

const sites = new Map<string, CachedSite>();
const hosts = new Map<string, CachedHost>();

export function isFresh(entry: { fetchedAt: number }, now = Date.now()): boolean {
  return now - entry.fetchedAt < SITE_CACHE_TTL_MS;
}

export function getCachedSite(identifier: string): CachedSite | undefined {
  return sites.get(identifier);
}

export function rememberSite(identifier: string, site: CachedSiteRow, now = Date.now()): CachedSite {
  const entry: CachedSite = { identifier, site, fetchedAt: now, files: new Map() };
  sites.delete(identifier);
  sites.set(identifier, entry);
  while (sites.size > MAX_SITES) sites.delete(sites.keys().next().value!);
  return entry;
}

export function forgetSite(identifier: string): void {
  sites.delete(identifier);
}

/** Records a lookup made for an entry; entries keep a bounded number of paths. */
export function rememberFile(entry: CachedSite, path: string, file: SiteFile | null): void {
  if (entry.files.size >= MAX_LOOKUPS_PER_SITE && !entry.files.has(path)) return;
  entry.files.set(path, file);
}

export function getCachedHost(hostname: string): CachedHost | undefined {
  return hosts.get(hostname);
}

export function rememberHost(hostname: string, siteId: string, now = Date.now()): void {
  hosts.delete(hostname);
  hosts.set(hostname, { siteId, fetchedAt: now });
  while (hosts.size > MAX_HOSTS) hosts.delete(hosts.keys().next().value!);
}

export function forgetHost(hostname: string): void {
  hosts.delete(hostname);
}

/** Test seam: drop every cached resolution in this isolate. */
export function clearSiteCache(): void {
  sites.clear();
  hosts.clear();
}

/**
 * Whether an entry older than the TTL may stand in for D1. Any R2 error counts
 * as doubt, so the answer is then false.
 */
export async function canServeStale(
  env: Env,
  entry: { fetchedAt: number },
  marker: string,
  expiresAt?: string | null,
  now = Date.now(),
): Promise<boolean> {
  if (now - entry.fetchedAt > SITE_CACHE_STALE_MAX_MS) return false;
  if (expiresAt !== undefined && expiresAt !== null && !(Date.parse(expiresAt) > now)) return false;
  try {
    const revoked = await env.BUCKET.head(marker);
    return !revoked || revoked.uploaded.getTime() < entry.fetchedAt - REVOCATION_CLOCK_SKEW_MS;
  } catch {
    return false;
  }
}

export function siteRevocationKey(siteId: string): string {
  return `${REVOCATION_PREFIX}sites/${siteId}`;
}

export function hostRevocationKey(hostname: string): string {
  return `${REVOCATION_PREFIX}hosts/${hostname}`;
}

/**
 * Call before a write that changes who may see a site or where it lives
 * (access mode, slug, expiry). The marker stops every isolate from serving its
 * older cached resolution when D1 fails. A failed marker write fails the
 * change, so no isolate can keep serving a revoked resolution.
 */
export async function revokeCachedSite(env: Env, siteId: string): Promise<void> {
  forgetSiteId(siteId);
  await env.BUCKET.put(siteRevocationKey(siteId), new Uint8Array());
}

/** Drops this isolate's entries for a site (other isolates expire theirs after the TTL). */
export function forgetSiteId(siteId: string): void {
  for (const [identifier, entry] of sites) {
    if (entry.site.id === siteId) sites.delete(identifier);
  }
  for (const [hostname, entry] of hosts) {
    if (entry.siteId === siteId) hosts.delete(hostname);
  }
}

/** Call before a write that detaches or re-points a custom hostname. */
export async function revokeCachedHost(env: Env, hostname: string): Promise<void> {
  hosts.delete(hostname);
  await env.BUCKET.put(hostRevocationKey(hostname), new Uint8Array());
}

/**
 * Deletes revocation markers too old to matter: no cache entry older than
 * SITE_CACHE_STALE_MAX_MS is ever served, so neither is the marker's check.
 */
export async function pruneCacheRevocations(env: Env, now = Date.now()): Promise<number> {
  const cutoff = now - SITE_CACHE_STALE_MAX_MS - REVOCATION_CLOCK_SKEW_MS * 2;
  let cursor: string | undefined;
  let deleted = 0;
  do {
    const page = await env.BUCKET.list({ prefix: REVOCATION_PREFIX, cursor, limit: 1000 });
    const old = page.objects.filter(object => object.uploaded.getTime() < cutoff).map(object => object.key);
    if (old.length) {
      await env.BUCKET.delete(old);
      deleted += old.length;
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return deleted;
}
