import type { Tier } from '../types.js';
import { TIER_LIMITS } from '../types.js';

/**
 * Calculate expiry timestamp based on tier.
 * Returns an ISO 8601 string, or null when the tier has no forced expiry
 * (unlimited plan without an explicit TTL).
 * @param tier - Effective plan of the owning org
 * @param customDays - Optional custom TTL in days (paid tiers only)
 */
export function calculateExpiry(tier: Tier, customDays?: number): string | null {
  const limits = TIER_LIMITS[tier];

  let expiryHours: number;

  if (customDays !== undefined && limits.customTtl) {
    const maxDays = limits.maxCustomExpiryDays;
    const clampedDays = Math.max(1, Math.min(customDays, maxDays));
    expiryHours = clampedDays * 24;
  } else if (limits.maxExpiryHours === null) {
    return null;
  } else {
    expiryHours = limits.maxExpiryHours;
  }

  const expiresAt = new Date(Date.now() + expiryHours * 60 * 60 * 1000);
  return expiresAt.toISOString();
}

/**
 * Check if an upload has expired.
 */
export function isExpired(expiresAt: string | null): boolean {
  if (expiresAt === null) return false; // unlimited
  return new Date(expiresAt) < new Date();
}

export const DAY_MS = 24 * 60 * 60 * 1000;

type SiteDateExpiry =
  | { ok: true; expiresAt: string | null; keepUntil: string }
  | { ok: false; error: string; code: string; status: 400 | 403 };

export function validateSiteDateExpiry(
  tier: Tier,
  until: unknown,
  days: unknown,
  now = Date.now(),
): SiteDateExpiry {
  if (days !== undefined) {
    return { ok: false, error: 'Use either days or until for site retention', code: 'conflicting_retention', status: 400 };
  }

  if (until === 'never' && tier === 'unlimited') {
    return { ok: true, expiresAt: null, keepUntil: 'never' };
  }

  const date = typeof until === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(until)
    ? new Date(`${until}T23:59:59.999Z`)
    : null;
  if (!date || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== until) {
    return { ok: false, error: 'until must be a valid UTC date (YYYY-MM-DD)', code: 'invalid_keep_until', status: 400 };
  }
  if (date.getTime() <= now) {
    return { ok: false, error: 'until must end in the future (UTC)', code: 'invalid_keep_until', status: 400 };
  }

  const limits = TIER_LIMITS[tier];
  const maxExpiry = limits.maxExpiryHours === null ? Infinity
    : now + (limits.customTtl ? limits.maxCustomExpiryDays * DAY_MS : limits.maxExpiryHours * 3600000);
  if (date.getTime() > maxExpiry) {
    const maximumDate = new Date(maxExpiry - DAY_MS + 1).toISOString().slice(0, 10);
    return {
      ok: false,
      error: `The latest keep-until date for the ${tier} tier is ${maximumDate} (UTC)`,
      code: 'keep_until_exceeds_retention',
      status: 403,
    };
  }
  return { ok: true, expiresAt: date.toISOString(), keepUntil: date.toISOString().slice(0, 10) };
}
