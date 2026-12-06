import type { Env } from '../types.js';
import { PERSONAL_ORG_PREFIX, resourceOrgId } from './orgs.js';
import { RESERVED_CHILD_LABELS, RESERVED_SITE_SLUGS } from './site-path.js';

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
 *
 * When PR #93 (`lib/site-slug.ts`) lands on `main`, its SQL predicate
 * `siteSlugTombstoneExists` can also be OR'd into this guard alongside
 * `EXTERNAL_TOMBSTONE_CHECKERS`.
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
 *
 * When PR #93 (`lib/site-slug.ts`) lands on `main`, its SQL predicate
 * `siteSlugTombstoneExists` can also be OR'd into this guard so a retired site
 * slug cannot be claimed by a collection even under a concurrent race.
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

export type SlugTombstoneChecker = (
  env: Env,
  slug: string,
  actorOrgId: string | null,
) => Promise<boolean>;

/**
 * Extension point for external slug tombstones (e.g. PR #93 `lib/site-slug.ts`
 * `isSiteSlugTombstoned`, which holds retired site slugs for 400 days across orgs).
 *
 * One function (`isSlugTombstoned`), one call site (`checkSlugAvailability`):
 * once `lib/site-slug.ts` is on `main`, import `isSiteSlugTombstoned` and add it
 * to `EXTERNAL_TOMBSTONE_CHECKERS` below so retired site slugs cannot be claimed
 * by collections, sites, or domain reservations belonging to another org.
 */
const EXTERNAL_TOMBSTONE_CHECKERS: readonly SlugTombstoneChecker[] = [
  // PR #93 (`lib/site-slug.ts`): isSiteSlugTombstoned,
];

export interface CheckSlugOptions {
  /** Exclude a specific site ID (when updating that site's own slug). */
  excludeSiteId?: string;
  /** Exclude a specific collection ID (when updating that collection's own slug). */
  excludeCollectionId?: string;
  /**
   * Acting org ID. Within a tombstone window (e.g. 30-day deleted-collection
   * tombstone or PR #93's 400-day retired-site tombstone), members of the owning
   * org may reclaim the slug while other orgs are blocked.
   */
  actorOrgId?: string | null;
  /**
   * When validating a parent namespace for a child route below an owned
   * vanish.sh reservation, allow the caller's own org reservation row.
   */
  allowOwnedReservationOrgId?: string;
  /**
   * Optional additional tombstone checkers appended to `EXTERNAL_TOMBSTONE_CHECKERS`
   * (primarily for plugging in or testing external tombstone rules).
   */
  tombstoneCheckers?: readonly SlugTombstoneChecker[];
}

/**
 * Unified tombstone check called from `checkSlugAvailability()` (single call site).
 * Enforces 30-day deleted-collection tombstones plus any checkers registered in
 * `EXTERNAL_TOMBSTONE_CHECKERS` (the plug-in point for PR #93 site slug tombstones).
 */
export async function isSlugTombstoned(
  env: Env,
  slug: string,
  options: Pick<CheckSlugOptions, 'actorOrgId' | 'excludeCollectionId' | 'tombstoneCheckers'> = {},
): Promise<boolean> {
  const actorOrgId = options.actorOrgId ?? null;

  try {
    const tombstone = await env.DB.prepare(`
      SELECT id FROM collections
      WHERE slug = ?
        AND deleted_at IS NOT NULL
        AND datetime(deleted_at) > datetime('now', '-30 days')
        AND (? IS NULL OR COALESCE(org_id, '${PERSONAL_ORG_PREFIX}' || user_id) != ?)
      LIMIT 1
    `).bind(slug, actorOrgId, actorOrgId).first<{ id: string }>();
    if (tombstone && tombstone.id !== options.excludeCollectionId) {
      return true;
    }
  } catch (error) {
    if (!isMissingTableError(error, 'collections')) {
      throw error;
    }
  }

  const checkers = options.tombstoneCheckers?.length
    ? [...EXTERNAL_TOMBSTONE_CHECKERS, ...options.tombstoneCheckers]
    : EXTERNAL_TOMBSTONE_CHECKERS;
  for (const checkTombstone of checkers) {
    if (await checkTombstone(env, slug, actorOrgId)) {
      return true;
    }
  }

  return false;
}

export type SlugAvailability =
  | { available: true; slug: string }
  | { available: false; slug: string | null; reason: SlugConflictReason };

/**
 * Validates a single DNS label against syntax and top-level reserved Vanish names.
 * Used for top-level `*.vanish.sh` slugs (sites, collections, namespace reservations).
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
 * Validates a child subdomain label beneath an owned custom domain or reserved
 * `*.vanish.sh` namespace (e.g. `docs.studio.example.com`, `app.studio.vanish.sh`).
 * Uses the smaller `RESERVED_CHILD_LABELS` set so customers can route common
 * subdomains (`docs`, `app`, `blog`, `demo`, etc.) under namespaces they own.
 */
export function validateChildDomainLabel(
  input: string,
): { ok: true; slug: string } | { ok: false; slug: string | null; reason: 'invalid' | 'reserved' } {
  const slug = input.trim().toLowerCase();
  if (!SLUG_PATTERN.test(slug)) {
    return { ok: false, slug: null, reason: 'invalid' };
  }
  if (RESERVED_CHILD_LABELS.has(slug)) {
    return { ok: false, slug, reason: 'reserved' };
  }
  return { ok: true, slug };
}

/**
 * Single shared availability helper for the shared `*.vanish.sh` slug namespace.
 * Every claim path (site custom/random slug, site random ID, domain reservation,
 * custom-domain child/parent validation, collection slug/ID) checks through here
 * against reserved names, `domain_reservations`, `sites`, active `collections`,
 * and tombstones via `isSlugTombstoned()` (30-day deleted-collection tombstones
 * plus the plug-in point for PR #93's 400-day site slug tombstones).
 *
 * Residual race note:
 * Because `sites`, `collections`, and `domain_reservations` are separate tables
 * and this change does not add a D1 migration with cross-table triggers for
 * `collections`, callers also run a first-statement transaction-abort guard
 * (`buildAssertSlugAvailableForSiteStatement` /
 * `buildAssertSlugAvailableForCollectionStatement`) inside `DB.batch(...)` so a
 * mid-flight collision aborts the whole batch before any write commits. A
 * follow-up migration should add `BEFORE INSERT` / `BEFORE UPDATE` triggers on
 * `collections`, `sites`, and `domain_reservations` (mirroring
 * `trg_sites_namespace_claim_*`) to enforce cross-table exclusivity at the
 * SQLite engine level. Host resolution is deterministic: a published site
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

  // 3. Active collections (id or slug)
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
  } catch (error) {
    if (!isMissingTableError(error, 'collections')) {
      throw error;
    }
  }

  // 4. Tombstones (single call site: 30-day collection tombstones + pluggable site tombstones)
  if (await isSlugTombstoned(env, slug, options)) {
    return { available: false, slug, reason: 'tombstone' };
  }

  return { available: true, slug };
}

function isMissingTableError(error: unknown, table: string): boolean {
  return error instanceof Error && new RegExp(`no such table:\\s*${table}`, 'i').test(error.message);
}
