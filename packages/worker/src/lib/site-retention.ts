import { buildAssertSlugAvailableForSiteStatement } from './slug-namespace.js';
import type { Site, Tier } from '../types.js';
import { TIER_LIMITS } from '../types.js';
import { calculateExpiry, DAY_MS, validateSiteDateExpiry } from './expiry.js';
import { buildUpsertSiteSettingsStatement, type SiteSettingsInput } from './site-settings.js';
import { generatedSlugSql, markCustomSiteSlug } from './site-slug.js';

// Queries using this predicate expose the site row as s.
export const DURABLE_SITE_SQL = `(
  EXISTS (SELECT 1 FROM site_settings settings WHERE settings.site_id = s.id AND settings.keep_until IS NOT NULL)
  OR EXISTS (SELECT 1 FROM site_channels c WHERE c.site_id = s.id)
  OR EXISTS (SELECT 1 FROM events slug WHERE slug.id = 'site_custom_slug:' || s.id)
  OR (s.slug IS NOT NULL AND NOT ${generatedSlugSql('s.slug')})
)`;

export function expiryFromSettings(settings: SiteSettingsInput | null): string | null | undefined {
  const date = settings?.keepUntil;
  if (date === 'never') return null;
  return date ? new Date(date.length === 10 ? `${date}T23:59:59.999Z` : date).toISOString() : undefined;
}

export function preserveRelativeKeepUntil(db: D1Database, siteId: string, requirePreviousChange = false): D1PreparedStatement {
  return db.prepare(`
    INSERT INTO site_settings (site_id, keep_until, updated_at)
    SELECT s.id, s.expires_at, datetime('now')
    FROM sites s
    WHERE s.id = ? AND s.deleted_at IS NULL AND s.expires_at IS NOT NULL
      AND ${DURABLE_SITE_SQL}
      ${requirePreviousChange ? 'AND changes() = 1' : ''}
    ON CONFLICT(site_id) DO UPDATE SET keep_until = excluded.keep_until, updated_at = excluded.updated_at
  `).bind(siteId);
}

// A complete UTC day 364 days out fits within Pro's rolling 365-day limit.
export function renewalDate(now: number): string {
  return new Date(now + 364 * DAY_MS).toISOString().slice(0, 10);
}

export function validateRetentionPatch(tier: Tier, options: { until?: string; days?: number }):
  | { ok: true; expiresAt?: string | null; keepUntil?: string }
  | { ok: false; error: string; code?: string; status: 400 | 403 } {
  if (options.until !== undefined) return validateSiteDateExpiry(tier, options.until, options.days);
  const { days } = options;
  if (days === undefined) return { ok: true };
  if (!Number.isSafeInteger(days) || days < 1) {
    return { ok: false, error: 'days must be a positive integer', status: 400 };
  }
  const limits = TIER_LIMITS[tier];
  if (!limits.customTtl) return { ok: false, error: 'Custom TTL is only available on paid plans', status: 403 };
  if (days > limits.maxCustomExpiryDays) {
    return { ok: false, error: `Maximum custom TTL is ${limits.maxCustomExpiryDays} days.`, status: 400 };
  }
  return { ok: true, expiresAt: calculateExpiry(tier, days) };
}

interface SiteConfigPatch {
  rootPath?: string;
  slug?: string;
  expiresAt?: string | null;
  keepUntil?: string;
}

export function buildSiteConfigUpdate(
  db: D1Database, site: Pick<Site, 'id' | 'slug'>, orgId: string | null, actorId: string | null, patch: SiteConfigPatch, relativeExpiry: boolean,
): D1PreparedStatement[] {
  const newSlug = patch.slug === site.slug ? undefined : patch.slug;
  const siteId = site.id;
  const statements = newSlug ? [buildAssertSlugAvailableForSiteStatement(db, {
    slug: newSlug, actorOrgId: orgId, actorUserId: actorId, excludeSiteId: siteId,
  })] : [];
  statements.push(db.prepare(`
    UPDATE sites
    SET root_path = COALESCE(?, root_path), slug = COALESCE(?, slug),
        expires_at = CASE WHEN ? THEN ? ELSE expires_at END
    WHERE id = ? AND deleted_at IS NULL AND (expires_at IS NULL OR julianday(expires_at) > julianday('now'))
  `).bind(patch.rootPath ?? null, newSlug ?? null, Number(patch.expiresAt !== undefined), patch.expiresAt ?? null, siteId));
  if (patch.keepUntil !== undefined) {
    statements.push(buildUpsertSiteSettingsStatement(db, siteId, { keepUntil: patch.keepUntil }, { requirePreviousChange: true }));
  } else if (relativeExpiry) {
    statements.push(preserveRelativeKeepUntil(db, siteId, true));
  }
  if (newSlug) statements.push(markCustomSiteSlug(db, siteId));
  return statements;
}

export function expiringWindow(value: string | undefined, now = Date.now()): string[] | null {
  if (value === undefined) return [];
  const days = /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(days) || days < 1) return null;

  const end = Math.min(now + days * DAY_MS, Date.UTC(9999, 11, 31));
  return [new Date(now).toISOString(), new Date(end).toISOString()];
}
