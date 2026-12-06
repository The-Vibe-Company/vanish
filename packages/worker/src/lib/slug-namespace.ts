import type { Env } from '../types.js';
import { PERSONAL_ORG_PREFIX, resourceOrgId } from './orgs.js';
import { RESERVED_SITE_SLUGS } from './site-path.js';

export const COLLECTION_SLUG_TOMBSTONE_DAYS = 30;
const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const SLUG_CLAIM_CONFLICT = 'vanish_slug_claim_conflict';

/**
 * Recognizes the intentional batch-abort error raised by
 * `buildAssertSlugAvailableForSiteStatement` / `buildAssertSlugAvailableForCollectionStatement`.
 */
export function isSlugClaimConflictError(error: unknown): boolean {
  return error instanceof Error && error.message.includes(SLUG_CLAIM_CONFLICT);
}

/**
 * First-statement transaction guard for `DB.batch` site writes (`POST /sites`,
 * `PATCH /sites/:id`, and replacement publish). Aborts the ENTIRE batch via a
 * recognizable SQLite error before any site/file/version/settings write runs
 * if a competing collection (or 30-day different-org tombstone) owns the slug/id.
 */
export function buildAssertSlugAvailableForSiteStatement(
  db: D1Database,
  input: { id?: string | null; slug?: string | null; actorOrgId?: string | null },
): D1PreparedStatement {
  const id = input.id ?? null;
  const slug = input.slug ?? null;
  const actorOrgId = input.actorOrgId ?? null;
  return db.prepare(`
    SELECT CASE WHEN EXISTS (
      SELECT 1 FROM collections
      WHERE (deleted_at IS NULL AND (
        (? IS NOT NULL AND (id = ? OR slug = ?))
        OR (? IS NOT NULL AND (id = ? OR slug = ?))
      ))
      OR (
        ? IS NOT NULL
        AND slug = ?
        AND deleted_at IS NOT NULL
        AND datetime(deleted_at) > datetime('now', '-30 days')
        AND (? IS NULL OR COALESCE(org_id, '${PERSONAL_ORG_PREFIX}' || user_id) != ?)
      )
    ) THEN json_extract('{}', '${SLUG_CLAIM_CONFLICT}') END
  `).bind(id, id, id, slug, slug, slug, slug, slug, actorOrgId, actorOrgId);
}

/**
 * First-statement transaction guard for `DB.batch` collection writes
 * (`POST /collections`, `PATCH /collections/:id`). Aborts the ENTIRE batch before
 * any row is written if a site, reservation, active collection, or 30-day
 * different-org tombstone owns the slug/id.
 */
export function buildAssertSlugAvailableForCollectionStatement(
  db: D1Database,
  input: { id?: string | null; slug: string; excludeCollectionId?: string | null; actorOrgId?: string | null },
): D1PreparedStatement {
  const id = input.id ?? null;
  const slug = input.slug;
  const excludeId = input.excludeCollectionId ?? null;
  const actorOrgId = input.actorOrgId ?? null;
  return db.prepare(`
    SELECT CASE WHEN EXISTS (
      SELECT 1 FROM sites
      WHERE deleted_at IS NULL
        AND ((? IS NOT NULL AND (id = ? OR slug = ?)) OR id = ? OR slug = ?)
    )
    OR EXISTS (
      SELECT 1 FROM domain_reservations
      WHERE (? IS NOT NULL AND slug = ?) OR slug = ?
    )
    OR EXISTS (
      SELECT 1 FROM collections
      WHERE (? IS NULL OR id != ?)
        AND (
          (deleted_at IS NULL AND ((? IS NOT NULL AND (id = ? OR slug = ?)) OR id = ? OR slug = ?))
          OR (
            slug = ?
            AND deleted_at IS NOT NULL
            AND datetime(deleted_at) > datetime('now', '-30 days')
            AND (? IS NULL OR COALESCE(org_id, '${PERSONAL_ORG_PREFIX}' || user_id) != ?)
          )
        )
    ) THEN json_extract('{}', '${SLUG_CLAIM_CONFLICT}') END
  `).bind(
    id, id, id, slug, slug,
    id, id, slug,
    excludeId, excludeId,
    id, id, id, slug, slug,
    slug, actorOrgId, actorOrgId,
  );
}

export type SlugConflictReason =
  | 'invalid'
  | 'reserved'
  | 'site'
  | 'collection'
  | 'reservation'
  | 'tombstone';

export interface CheckSlugOptions {
  /** Exclude a specific site ID (when updating that site's own slug). */
  excludeSiteId?: string;
  /** Exclude a specific collection ID (when updating that collection's own slug). */
  excludeCollectionId?: string;
  /**
   * Acting org ID. Within the 30-day tombstone window after a collection is
   * deleted/expired, members of the same org may reclaim the slug while other orgs are blocked.
   */
  actorOrgId?: string | null;
  /**
   * When validating a parent namespace for a child route below an owned
   * vanish.sh reservation, allow the caller's own org reservation row.
   */
  allowOwnedReservationOrgId?: string;
}

export type SlugAvailability =
  | { available: true; slug: string }
  | { available: false; slug: string | null; reason: SlugConflictReason };

/**
 * Validates a single DNS label against syntax and reserved Vanish names.
 * Used for top-level *.vanish.sh slugs and custom-domain child labels under *.vanish.sh.
 */
export function validateSlugLabel(
  input: string,
): { ok: true; slug: string } | { ok: false; slug: string | null; reason: 'invalid' | 'reserved' } {
  const slug = input.trim().toLowerCase();
  if (!SLUG_PATTERN.test(slug)) {
    return { ok: false, slug: null, reason: 'invalid' };
  }
  if (RESERVED_SITE_SLUGS.has(slug)) {
    return { ok: false, slug, reason: 'reserved' };
  }
  return { ok: true, slug };
}

/**
 * Single shared availability helper for the shared `*.vanish.sh` slug namespace.
 * Every claim path (site custom/random slug, site random ID, domain reservation,
 * custom-domain child/parent validation, collection slug/ID) checks through here
 * against reserved names, `domain_reservations`, `sites`, active `collections`,
 * and 30-day deleted-collection tombstones (scoped by org).
 *
 * Residual race note:
 * Because `sites`, `collections`, and `domain_reservations` are separate tables
 * and this change does not add a D1 migration with cross-table triggers for
 * `collections`, callers also re-check availability inside an atomic
 * `INSERT ... SELECT ... WHERE NOT EXISTS` (or guarded `UPDATE`) statement in
 * `DB.batch(...)` and verify affected rows (`meta.changes === 1`). That shrinks
 * the race to a single statement; a follow-up migration should add `BEFORE INSERT`
 * / `BEFORE UPDATE` triggers on `collections`, `sites`, and `domain_reservations`
 * (mirroring `trg_sites_namespace_claim_*`) to enforce cross-table exclusivity at
 * the SQLite engine level. Host resolution is deterministic: a published site
 * always wins over a collection.
 */
export async function checkSlugAvailability(
  env: Env,
  rawSlug: string,
  options: CheckSlugOptions = {},
): Promise<SlugAvailability> {
  const validated = validateSlugLabel(rawSlug);
  if (!validated.ok) {
    return { available: false, slug: validated.slug, reason: validated.reason };
  }
  const slug = validated.slug;

  // 1. Vanish namespace reservations (domain_reservations)
  try {
    const reservation = await env.DB.prepare(`
      SELECT hostname, user_id, org_id FROM domain_reservations WHERE slug = ? LIMIT 1
    `).bind(slug).first<{ hostname: string; user_id: string | null; org_id?: string | null }>();
    if (
      reservation &&
      (!options.allowOwnedReservationOrgId || resourceOrgId(reservation) !== options.allowOwnedReservationOrgId)
    ) {
      return { available: false, slug, reason: 'reservation' };
    }
  } catch (error) {
    if (!isMissingTableError(error, 'domain_reservations')) {
      throw error;
    }
  }

  // 2. Live/non-deleted sites (id or slug)
  const siteMatch = await env.DB.prepare(`
    SELECT id FROM sites
    WHERE deleted_at IS NULL
      AND (id = ? OR slug = ?)
    LIMIT 1
  `).bind(slug, slug).first<{ id: string }>();
  if (siteMatch && siteMatch.id !== options.excludeSiteId) {
    return { available: false, slug, reason: 'site' };
  }

  // 3. Active collections (id or slug) and 30-day deleted tombstones for different orgs
  try {
    const activeCollection = await env.DB.prepare(`
      SELECT id FROM collections
      WHERE deleted_at IS NULL
        AND (id = ? OR slug = ?)
      LIMIT 1
    `).bind(slug, slug).first<{ id: string }>();
    if (activeCollection && activeCollection.id !== options.excludeCollectionId) {
      return { available: false, slug, reason: 'collection' };
    }

    const actorOrgId = options.actorOrgId ?? null;
    const tombstone = await env.DB.prepare(`
      SELECT id FROM collections
      WHERE slug = ?
        AND deleted_at IS NOT NULL
        AND datetime(deleted_at) > datetime('now', '-30 days')
        AND (? IS NULL OR COALESCE(org_id, '${PERSONAL_ORG_PREFIX}' || user_id) != ?)
      LIMIT 1
    `).bind(slug, actorOrgId, actorOrgId).first<{ id: string }>();
    if (tombstone && tombstone.id !== options.excludeCollectionId) {
      return { available: false, slug, reason: 'tombstone' };
    }
  } catch (error) {
    if (!isMissingTableError(error, 'collections')) {
      throw error;
    }
  }

  return { available: true, slug };
}

function isMissingTableError(error: unknown, table: string): boolean {
  return error instanceof Error && new RegExp(`no such table:\\s*${table}`, 'i').test(error.message);
}
