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
