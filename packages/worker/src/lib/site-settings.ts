import type {
  Presentation,
  Site,
  SiteRewrite,
  SiteSettings,
  SiteSettingsRow,
  Tier,
} from '../types.js';
import { PRESENTATIONS, TIER_LIMITS } from '../types.js';
import { normalizeSitePath } from './site-path.js';
import { findSiteFile, isSupportedRewriteSource, missingRewriteDestination, normalizeSiteRootPath } from './site-routing.js';

export const MAX_SITE_REWRITES = 100;
const MAX_PATH_LENGTH = 256;
// Earlier versions stored compact arrays or NULL. A leading space marks
// routing activation while keeping the stored value a JSON array.
const ROUTING_PREFIX = ' ';

const ALLOWED_SETTINGS_KEYS = new Set([
  'presentation',
  'cleanUrls',
  'spaFallback',
  'rewrites',
  'notFoundPath',
  'keepUntil',
]);

const ALLOWED_REWRITE_KEYS = new Set(['source', 'destination']);
const PRESENTATION_SET = new Set<string>(PRESENTATIONS);

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_UTC_DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/;

export const DEFAULT_SITE_SETTINGS: Readonly<SiteSettings> = Object.freeze({
  presentation: 'none',
  cleanUrls: true,
  spaFallback: false,
  rewrites: [],
  notFoundPath: null,
  keepUntil: null,
});

export interface SiteSettingsInput {
  presentation?: Presentation;
  cleanUrls?: boolean;
  spaFallback?: boolean;
  rewrites?: SiteRewrite[];
  notFoundPath?: string | null;
  keepUntil?: string | null;
}

export type SiteSettingsErrorCode =
  | 'invalid_settings'
  | 'unknown_settings_key'
  | 'invalid_presentation'
  | 'presentation_not_available'
  | 'invalid_clean_urls'
  | 'invalid_spa_fallback'
  | 'invalid_rewrites'
  | 'invalid_not_found_path'
  | 'invalid_keep_until'
  | 'keep_until_exceeds_retention';

export interface ValidateSettingsOptions {
  tier?: Tier;
  now?: Date;
}

export type ValidateSettingsResult =
  | { ok: true; value: SiteSettingsInput }
  | { ok: false; status: 400 | 403; code: SiteSettingsErrorCode; error: string };

export function maxRetentionHoursForTier(tier: Tier): number {
  const limits = TIER_LIMITS[tier];
  return limits.maxExpiryHours === null ? Infinity : limits.customTtl ? limits.maxCustomExpiryDays * 24 : limits.maxExpiryHours;
}

export function defaultSiteSettings(): SiteSettings {
  return {
    presentation: DEFAULT_SITE_SETTINGS.presentation,
    cleanUrls: DEFAULT_SITE_SETTINGS.cleanUrls,
    spaFallback: DEFAULT_SITE_SETTINGS.spaFallback,
    rewrites: [],
    notFoundPath: DEFAULT_SITE_SETTINGS.notFoundPath,
    keepUntil: DEFAULT_SITE_SETTINGS.keepUntil,
  };
}

export function mergeSiteSettings(base: SiteSettings, patch: SiteSettingsInput): SiteSettings {
  return {
    presentation: patch.presentation !== undefined ? patch.presentation : base.presentation,
    cleanUrls: patch.cleanUrls !== undefined ? patch.cleanUrls : base.cleanUrls,
    spaFallback: patch.spaFallback !== undefined ? patch.spaFallback : base.spaFallback,
    rewrites: patch.rewrites !== undefined ? patch.rewrites.map(rule => ({ ...rule })) : base.rewrites.map(rule => ({ ...rule })),
    notFoundPath: patch.notFoundPath !== undefined ? patch.notFoundPath : base.notFoundPath,
    keepUntil: patch.keepUntil !== undefined ? patch.keepUntil : base.keepUntil,
  };
}

export function hasSettingsPatch(patch: SiteSettingsInput): boolean {
  return (
    patch.presentation !== undefined ||
    patch.cleanUrls !== undefined ||
    patch.spaFallback !== undefined ||
    patch.rewrites !== undefined ||
    patch.notFoundPath !== undefined ||
    patch.keepUntil !== undefined
  );
}

export function validateSettingsInput(
  input: unknown,
  options?: ValidateSettingsOptions,
): ValidateSettingsResult {
  if (!isPlainObject(input)) {
    return {
      ok: false,
      status: 400,
      code: 'invalid_settings',
      error: 'settings must be a JSON object',
    };
  }

  for (const key of Object.keys(input)) {
    if (!ALLOWED_SETTINGS_KEYS.has(key)) {
      return {
        ok: false,
        status: 400,
        code: 'unknown_settings_key',
        error: `Unknown settings key: "${key}"`,
      };
    }
  }

  const value: SiteSettingsInput = {};

  if (input.presentation !== undefined) {
    if (typeof input.presentation !== 'string' || !PRESENTATION_SET.has(input.presentation)) {
      return {
        ok: false,
        status: 400,
        code: 'invalid_presentation',
        error: `presentation must be one of: ${PRESENTATIONS.join(', ')}`,
      };
    }
    value.presentation = input.presentation as Presentation;
  }

  if (input.cleanUrls !== undefined) {
    if (typeof input.cleanUrls !== 'boolean') {
      return {
        ok: false,
        status: 400,
        code: 'invalid_clean_urls',
        error: 'cleanUrls must be a boolean',
      };
    }
    value.cleanUrls = input.cleanUrls;
  }

  if (input.spaFallback !== undefined) {
    if (typeof input.spaFallback !== 'boolean') {
      return {
        ok: false,
        status: 400,
        code: 'invalid_spa_fallback',
        error: 'spaFallback must be a boolean',
      };
    }
    value.spaFallback = input.spaFallback;
  }

  if (input.rewrites !== undefined) {
    if (!Array.isArray(input.rewrites)) {
      return {
        ok: false,
        status: 400,
        code: 'invalid_rewrites',
        error: 'rewrites must be an array of { source, destination } objects',
      };
    }
    if (input.rewrites.length > MAX_SITE_REWRITES) {
      return {
        ok: false,
        status: 400,
        code: 'invalid_rewrites',
        error: `rewrites cannot contain more than ${MAX_SITE_REWRITES} rules`,
      };
    }

    const rewrites: SiteRewrite[] = [];
    for (const item of input.rewrites) {
      if (!isPlainObject(item)) {
        return {
          ok: false,
          status: 400,
          code: 'invalid_rewrites',
          error: 'Each rewrite must be an object with source and destination',
        };
      }
      for (const key of Object.keys(item)) {
        if (!ALLOWED_REWRITE_KEYS.has(key)) {
          return {
            ok: false,
            status: 400,
            code: 'invalid_rewrites',
            error: `Unknown rewrite key: "${key}"`,
          };
        }
      }
      if (typeof item.source === 'string' && item.source.length <= MAX_PATH_LENGTH &&
        item.source.startsWith('/') && !isSupportedRewriteSource(item.source)) {
        return {
          ok: false,
          status: 400,
          code: 'invalid_rewrites',
          error: `Unsupported rewrite source "${item.source}". Use literal paths, :param segments, or a trailing * wildcard.`,
        };
      }
      if (!isValidRewriteSource(item.source)) {
        return {
          ok: false,
          status: 400,
          code: 'invalid_rewrites',
          error: 'Each rewrite source must be a site-relative path starting with "/" and contain no query, fragment, or traversal segments',
        };
      }
      if (!isValidRewriteDestination(item.destination)) {
        return {
          ok: false,
          status: 400,
          code: 'invalid_rewrites',
          error: 'Each rewrite destination must be a site-relative path starting with "/"',
        };
      }
      rewrites.push({ source: item.source, destination: item.destination });
    }
    value.rewrites = rewrites;
  }

  if (input.notFoundPath !== undefined) {
    if (input.notFoundPath === null) {
      value.notFoundPath = null;
    } else if (typeof input.notFoundPath === 'string' && input.notFoundPath.length <= MAX_PATH_LENGTH) {
      const normalized = normalizeSiteRootPath(input.notFoundPath);
      if (!normalized || isReservedVanishPath(normalized)) {
        return {
          ok: false,
          status: 400,
          code: 'invalid_not_found_path',
          error: 'notFoundPath must be null or a relative file path inside the site folder',
        };
      }
      value.notFoundPath = normalized;
    } else {
      return {
        ok: false,
        status: 400,
        code: 'invalid_not_found_path',
        error: 'notFoundPath must be null or a relative file path inside the site folder',
      };
    }
  }

  let keepUntilMs: number | null = null;
  if (input.keepUntil !== undefined) {
    if (input.keepUntil === null) {
      value.keepUntil = null;
    } else if (input.keepUntil === 'never' && options?.tier === 'unlimited') {
      value.keepUntil = 'never';
    } else if (typeof input.keepUntil === 'string') {
      const parsedMs = parseIsoDateOrUtcTimestampMs(input.keepUntil);
      if (parsedMs === null) {
        return {
          ok: false,
          status: 400,
          code: 'invalid_keep_until',
          error: 'keepUntil must be null or an ISO-8601 date (YYYY-MM-DD) or UTC timestamp',
        };
      }
      value.keepUntil = input.keepUntil;
      keepUntilMs = parsedMs;
    } else {
      return {
        ok: false,
        status: 400,
        code: 'invalid_keep_until',
        error: 'keepUntil must be null or an ISO-8601 date (YYYY-MM-DD) or UTC timestamp',
      };
    }
  }

  if (options?.tier !== undefined) {
    const tier = options.tier;
    const limits = TIER_LIMITS[tier];

    if (value.presentation !== undefined && value.presentation !== 'none' && !limits.presentation) {
      return {
        ok: false,
        status: 403,
        code: 'presentation_not_available',
        error: `Presentation mode is not available on the ${tier} tier`,
      };
    }

    if (keepUntilMs !== null) {
      const nowMs = (options.now ?? new Date()).getTime();
      const maxRetentionMs = maxRetentionHoursForTier(tier) * 60 * 60 * 1000;
      if (keepUntilMs <= nowMs) {
        return { ok: false, status: 400, code: 'invalid_keep_until', error: 'keepUntil must be in the future' };
      }
      if (keepUntilMs > nowMs + maxRetentionMs) {
        const maxLabel = limits.customTtl
          ? `${limits.maxCustomExpiryDays} days`
          : `${limits.maxExpiryHours} hours`;
        return {
          ok: false,
          status: 403,
          code: 'keep_until_exceeds_retention',
          error: `keepUntil exceeds the maximum retention (${maxLabel}) for the ${tier} tier`,
        };
      }
    }
  }

  return { ok: true, value };
}

export function rowToSiteSettings(row: SiteSettingsRow | null | undefined): SiteSettings {
  if (!row) {
    return defaultSiteSettings();
  }

  return {
    presentation: PRESENTATION_SET.has(row.presentation) ? row.presentation : DEFAULT_SITE_SETTINGS.presentation,
    cleanUrls: row.clean_urls !== 0,
    spaFallback: row.spa_fallback === 1,
    rewrites: parseRewritesJson(row.rewrites_json),
    notFoundPath: row.not_found_path ?? null,
    keepUntil: row.keep_until ?? null,
  };
}

export async function getSiteSettings(db: D1Database, siteId: string): Promise<SiteSettings> {
  return rowToSiteSettings(await getSiteSettingsRow(db, siteId));
}

async function getSiteSettingsRow(db: D1Database, siteId: string): Promise<SiteSettingsRow | null> {
  return db.prepare(`
    SELECT site_id, presentation, clean_urls, spa_fallback, rewrites_json, not_found_path, keep_until, updated_at
    FROM site_settings
    WHERE site_id = ?
  `).bind(siteId).first<SiteSettingsRow>();
}

export async function getActiveSiteRouting(db: D1Database, siteId: string): Promise<SiteSettings | null> {
  const row = await getSiteSettingsRow(db, siteId);
  return row?.rewrites_json?.startsWith(ROUTING_PREFIX) ? rowToSiteSettings(row) : null;
}

export async function getSiteSettingsMap(
  db: D1Database,
  siteIds: string[],
): Promise<Map<string, SiteSettings>> {
  const map = new Map<string, SiteSettings>();
  if (siteIds.length === 0) {
    return map;
  }

  const uniqueIds = Array.from(new Set(siteIds));
  for (let offset = 0; offset < uniqueIds.length; offset += 100) {
    const chunk = uniqueIds.slice(offset, offset + 100);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = await db.prepare(`
      SELECT site_id, presentation, clean_urls, spa_fallback, rewrites_json, not_found_path, keep_until, updated_at
      FROM site_settings
      WHERE site_id IN (${placeholders})
    `).bind(...chunk).all<SiteSettingsRow>();

    for (const row of rows.results || []) {
      map.set(row.site_id, rowToSiteSettings(row));
    }
  }

  return map;
}

/**
 * The canonical site_settings writer. All writers, including callers building
 * a larger D1 batch, must use this helper so an unrelated write preserves the
 * routing activation marker and plain rewrite arrays are encoded correctly.
 */
export function buildUpsertSiteSettingsStatement(
  db: D1Database,
  siteId: string,
  patch: SiteSettingsInput,
  options?: { requirePreviousChange?: boolean; enableRouting?: boolean },
): D1PreparedStatement {
  const hasPresentation = patch.presentation !== undefined ? 1 : 0;
  const hasCleanUrls = patch.cleanUrls !== undefined ? 1 : 0;
  const hasSpaFallback = patch.spaFallback !== undefined ? 1 : 0;
  const hasRewrites = patch.rewrites !== undefined ? 1 : 0;
  const hasNotFoundPath = patch.notFoundPath !== undefined ? 1 : 0;
  const hasKeepUntil = patch.keepUntil !== undefined ? 1 : 0;

  const presentation = patch.presentation ?? DEFAULT_SITE_SETTINGS.presentation;
  const cleanUrls = (patch.cleanUrls ?? DEFAULT_SITE_SETTINGS.cleanUrls) ? 1 : 0;
  const spaFallback = (patch.spaFallback ?? DEFAULT_SITE_SETTINGS.spaFallback) ? 1 : 0;
  const activateRouting = options?.enableRouting || hasCleanUrls || hasSpaFallback || hasRewrites || hasNotFoundPath;
  const rewritesJson = activateRouting ? ROUTING_PREFIX + JSON.stringify(patch.rewrites ?? []) : null;
  const notFoundPath = patch.notFoundPath ?? null;
  const keepUntil = patch.keepUntil ?? null;

  return db.prepare(`
    INSERT INTO site_settings (
      site_id, presentation, clean_urls, spa_fallback, rewrites_json, not_found_path, keep_until, updated_at
    )
    SELECT ?, ?, ?, ?, ?, ?, ?, datetime('now')
    WHERE ${options?.requirePreviousChange ? 'changes() = 1' : '1'}
    ON CONFLICT(site_id) DO UPDATE SET
      presentation = CASE WHEN ? = 1 THEN excluded.presentation ELSE site_settings.presentation END,
      clean_urls = CASE WHEN ? = 1 THEN excluded.clean_urls ELSE site_settings.clean_urls END,
      spa_fallback = CASE WHEN ? = 1 THEN excluded.spa_fallback ELSE site_settings.spa_fallback END,
      rewrites_json = CASE
        WHEN ? = 1 THEN excluded.rewrites_json
        WHEN excluded.rewrites_json IS NULL THEN site_settings.rewrites_json
        ELSE '${ROUTING_PREFIX}' || COALESCE(ltrim(site_settings.rewrites_json), '[]') END,
      not_found_path = CASE WHEN ? = 1 THEN excluded.not_found_path ELSE site_settings.not_found_path END,
      keep_until = CASE WHEN ? = 1 THEN excluded.keep_until ELSE site_settings.keep_until END,
      updated_at = datetime('now')
  `).bind(
    siteId,
    presentation,
    cleanUrls,
    spaFallback,
    rewritesJson,
    notFoundPath,
    keepUntil,
    hasPresentation,
    hasCleanUrls,
    hasSpaFallback,
    hasRewrites,
    hasNotFoundPath,
    hasKeepUntil,
  );
}

const REWRITES_CHANGED = 'vanish_rewrites_changed';

export function isSiteRewriteConflict(error: unknown): boolean {
  return error instanceof Error && error.message.includes('JSON path') && error.message.includes(REWRITES_CHANGED);
}

export async function prepareSiteRoutingPublish(
  db: D1Database,
  site: Site,
  settingsSiteId: string,
  patch: SiteSettingsInput,
): Promise<{ ok: false; code: 'invalid_rewrites' | 'invalid_not_found_path'; error: string } | { ok: true; statements: D1PreparedStatement[] }> {
  const replacesRewrites = patch.rewrites !== undefined;
  const replacesNotFound = patch.notFoundPath !== undefined;
  const snapshot = replacesRewrites && replacesNotFound ? null : await getSiteSettingsRow(db, settingsSiteId);
  const rewrites = patch.rewrites ?? parseRewritesJson(snapshot?.rewrites_json ?? null);
  const missing = await missingRewriteDestination(db, site, rewrites);
  if (missing !== undefined) {
    return { ok: false, code: 'invalid_rewrites', error: `Rewrite destination not uploaded: ${missing}` };
  }
  const notFoundPath = replacesNotFound ? patch.notFoundPath : snapshot?.not_found_path;
  if (notFoundPath && !(await findSiteFile(db, site.id, notFoundPath))) {
    return { ok: false, code: 'invalid_not_found_path', error: `Custom 404 file not uploaded: ${notFoundPath}` };
  }

  const statements = [];
  if (!replacesRewrites || !replacesNotFound) {
    // D1 rolls back the publish batch on a statement error. An invalid JSON
    // path gives us a recognizable error if inherited routes changed after
    // validation, without writing over a concurrent owner's update.
    statements.push(db.prepare(`
      SELECT CASE WHEN ((SELECT rewrites_json FROM site_settings WHERE site_id = ?) IS NOT ? AND ? = 1)
        OR ((SELECT not_found_path FROM site_settings WHERE site_id = ?) IS NOT ? AND ? = 1)
        THEN json_extract('{}', '${REWRITES_CHANGED}') END
    `).bind(settingsSiteId, snapshot?.rewrites_json ?? null, Number(!replacesRewrites),
      settingsSiteId, snapshot?.not_found_path ?? null, Number(!replacesNotFound)));
  }
  statements.push(buildUpsertSiteSettingsStatement(db, settingsSiteId, patch, { enableRouting: true }));
  return { ok: true, statements };
}

export async function upsertSiteSettings(
  db: D1Database,
  siteId: string,
  patch: SiteSettingsInput,
): Promise<SiteSettings> {
  if (!hasSettingsPatch(patch)) {
    return getSiteSettings(db, siteId);
  }

  await buildUpsertSiteSettingsStatement(db, siteId, patch).run();
  return getSiteSettings(db, siteId);
}

function parseRewritesJson(raw: string | null): SiteRewrite[] {
  if (!raw) {
    return [];
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }
    const rewrites: SiteRewrite[] = [];
    for (const item of parsed) {
      if (
        isPlainObject(item) &&
        typeof item.source === 'string' &&
        typeof item.destination === 'string'
      ) {
        rewrites.push({ source: item.source, destination: item.destination });
      }
    }
    return rewrites;
  } catch {
    return [];
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isReservedVanishPath(relativePath: string): boolean {
  const lower = relativePath.toLowerCase();
  return lower === '.vanish' || lower.startsWith('.vanish/');
}

function isValidRewriteSource(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_PATH_LENGTH) {
    return false;
  }
  if (!value.startsWith('/') || /[\x00-\x1F\x7F\s\\?#]/.test(value) || value.includes('//')) {
    return false;
  }
  const segments = value.slice(1).split('/');
  const firstLower = segments[0].toLowerCase();
  if (firstLower === '.vanish' || firstLower.startsWith('.vanish*')) {
    return false;
  }
  return !segments.some(segment => segment === '.' || segment === '..');
}

function isValidRewriteDestination(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_PATH_LENGTH) {
    return false;
  }
  if (!value.startsWith('/') || /[\x00-\x1F\x7F\s\\?#]/.test(value) || value.includes('//')) {
    return false;
  }
  if (value === '/') {
    return true;
  }
  const rel = value.slice(1);
  const normalized = normalizeSitePath(rel);
  return normalized !== null && normalized === rel && !isReservedVanishPath(normalized);
}

function parseIsoDateOrUtcTimestampMs(value: string): number | null {
  const dateMatch = ISO_DATE_RE.exec(value);
  if (dateMatch) {
    const year = Number(dateMatch[1]);
    const month = Number(dateMatch[2]);
    const day = Number(dateMatch[3]);
    const dt = new Date(Date.UTC(year, month - 1, day, 23, 59, 59, 999));
    if (
      dt.getUTCFullYear() === year &&
      dt.getUTCMonth() === month - 1 &&
      dt.getUTCDate() === day
    ) {
      return dt.getTime();
    }
    return null;
  }

  const dtMatch = ISO_UTC_DATETIME_RE.exec(value);
  if (dtMatch) {
    const year = Number(dtMatch[1]);
    const month = Number(dtMatch[2]);
    const day = Number(dtMatch[3]);
    const hour = Number(dtMatch[4]);
    const minute = Number(dtMatch[5]);
    const second = Number(dtMatch[6]);
    const ms = dtMatch[7] ? Number(dtMatch[7].padEnd(3, '0')) : 0;
    const dt = new Date(Date.UTC(year, month - 1, day, hour, minute, second, ms));
    if (
      dt.getUTCFullYear() === year &&
      dt.getUTCMonth() === month - 1 &&
      dt.getUTCDate() === day &&
      dt.getUTCHours() === hour &&
      dt.getUTCMinutes() === minute &&
      dt.getUTCSeconds() === second
    ) {
      return dt.getTime();
    }
    return null;
  }

  return null;
}
