import type { Env } from '../types.js';
import { PERSONAL_ORG_PREFIX, resourceOrgId } from './orgs.js';
import { RESERVED_CHILD_LABELS, RESERVED_SITE_SLUGS } from './site-path.js';
import { isSlugTombstonedFor, siteSlugTombstoneExists } from './site-slug.js';

export const COLLECTION_SLUG_TOMBSTONE_DAYS = 30;
const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const SLUG_CLAIM_CONFLICT = 'vanish_slug_claim_conflict';
const SLUG_TOMBSTONE_CONFLICT = `${SLUG_CLAIM_CONFLICT}_tombstone`;
const NAMESPACE_SITE_CLAIM_CONFLICT = 'namespace_site_claim_conflict';

function errorContains(error: unknown, marker: string): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== null && current !== undefined; depth++) {
    if (current instanceof Error) {
      if (current.message.includes(marker)) return true;
      current = (current as Error & { cause?: unknown }).cause;
    } else if (typeof current === 'string') {
      return current.includes(marker);
    } else {
      break;
    }
  }
  return false;
}

export function isSlugClaimConflictError(error: unknown): boolean {
  return errorContains(error, SLUG_CLAIM_CONFLICT) || errorContains(error, NAMESPACE_SITE_CLAIM_CONFLICT);
}

export function isSlugTombstoneConflictError(error: unknown): boolean {
  return errorContains(error, SLUG_TOMBSTONE_CONFLICT);
}

export function slugTombstoneError(slug: string) {
  return { error: `Slug "${slug}" is reserved for its previous owner`, code: 'slug_tombstoned' };
}

interface SlugClaim {
  id?: string | null;
  slug?: string | null;
  actorOrgId?: string | null;
  actorUserId?: string | null;
}

function collectionTombstoneExists(slug: string, org: string, excludeId = 'NULL'): string {
  return `EXISTS (
    SELECT 1 FROM collections
    WHERE slug = ${slug} AND id IS NOT ${excludeId} AND deleted_at IS NOT NULL
      AND datetime(deleted_at) > datetime('now', '-${COLLECTION_SLUG_TOMBSTONE_DAYS} days')
      AND (${org} IS NULL OR COALESCE(org_id, '${PERSONAL_ORG_PREFIX}' || user_id) != ${org})
  )`;
}

function retiredSlugConflict(excludeCollectionId = 'NULL'): string {
  return [
    siteSlugTombstoneExists('?1', '?3', '?4'),
    siteSlugTombstoneExists('?2', '?3', '?4'),
    collectionTombstoneExists('?1', '?3', excludeCollectionId),
    collectionTombstoneExists('?2', '?3', excludeCollectionId),
  ].join(' OR ');
}

const ACTIVE_RESERVATION_CONFLICT = `EXISTS (
  SELECT 1 FROM domain_reservations WHERE slug IN (?1, ?2)
)`;

// SQLite CASE evaluates only the chosen branch. The identifiable JSON path error
// aborts the entire D1 batch before any files, snapshots or settings can change.
export function buildAssertSlugAvailableForSiteStatement(
  db: D1Database,
  input: SlugClaim & { excludeSiteId?: string },
): D1PreparedStatement {
  return db.prepare(`
    SELECT CASE
      WHEN ${retiredSlugConflict()} THEN json_extract('{}', '${SLUG_TOMBSTONE_CONFLICT}')
      WHEN EXISTS (
        SELECT 1 FROM collections
        WHERE deleted_at IS NULL AND (id IN (?1, ?2) OR slug IN (?1, ?2))
      ) OR EXISTS (
        SELECT 1 FROM sites
        WHERE deleted_at IS NULL AND id IS NOT ?5 AND (id IN (?1, ?2) OR slug IN (?1, ?2))
      ) OR ${ACTIVE_RESERVATION_CONFLICT} THEN json_extract('{}', '${SLUG_CLAIM_CONFLICT}')
    END
  `).bind(input.id ?? null, input.slug ?? null, input.actorOrgId ?? null, input.actorUserId ?? null, input.excludeSiteId ?? null);
}

export function buildAssertSlugAvailableForCollectionStatement(
  db: D1Database,
  input: SlugClaim & { slug: string; excludeCollectionId?: string | null },
): D1PreparedStatement {
  return buildAssertSlugAvailableForCollectionOrReservation(db, input);
}

export function buildAssertSlugAvailableForReservationStatement(
  db: D1Database,
  input: SlugClaim & { slug: string },
): D1PreparedStatement {
  return buildAssertSlugAvailableForCollectionOrReservation(db, input);
}

function buildAssertSlugAvailableForCollectionOrReservation(
  db: D1Database,
  input: SlugClaim & { slug: string; excludeCollectionId?: string | null },
): D1PreparedStatement {
  return db.prepare(`
    SELECT CASE
      WHEN ${retiredSlugConflict('?5')} THEN json_extract('{}', '${SLUG_TOMBSTONE_CONFLICT}')
      WHEN EXISTS (
        SELECT 1 FROM sites
        WHERE deleted_at IS NULL AND (id IN (?1, ?2) OR slug IN (?1, ?2))
      ) OR ${ACTIVE_RESERVATION_CONFLICT} OR EXISTS (
        SELECT 1 FROM collections
        WHERE deleted_at IS NULL AND id IS NOT ?5 AND (id IN (?1, ?2) OR slug IN (?1, ?2))
      ) THEN json_extract('{}', '${SLUG_CLAIM_CONFLICT}')
    END
  `).bind(input.id ?? null, input.slug, input.actorOrgId ?? null, input.actorUserId ?? null, input.excludeCollectionId ?? null);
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
  actorUserId?: string | null,
) => Promise<boolean>;

const EXTERNAL_TOMBSTONE_CHECKERS: readonly SlugTombstoneChecker[] = [
  (env, slug, actorOrgId, actorUserId) => isSlugTombstonedFor(env.DB, slug, actorOrgId, actorUserId),
];

export interface CheckSlugOptions {
  /** Exclude a specific site ID (when updating that site's own slug). */
  excludeSiteId?: string;
  /** Exclude a specific collection ID (when updating that collection's own slug). */
  excludeCollectionId?: string;
  /**
   * Acting org ID. Within a tombstone window (e.g. 30-day deleted-collection
   * tombstone or 400-day retired-site tombstone), members of the owning
   * org may reclaim the slug while other orgs are blocked.
   */
  actorOrgId?: string | null;
  /** Personal credential acting for an org, for a personal-to-team site move. */
  actorUserId?: string | null;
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
 * `EXTERNAL_TOMBSTONE_CHECKERS` (including 400-day retired site slugs).
 */
export async function isSlugTombstoned(
  env: Env,
  slug: string,
  options: Pick<CheckSlugOptions, 'actorOrgId' | 'actorUserId' | 'excludeCollectionId' | 'tombstoneCheckers'> = {},
): Promise<boolean> {
  const actorOrgId = options.actorOrgId ?? null;

  try {
    const tombstone = await env.DB.prepare(`SELECT ${collectionTombstoneExists('?1', '?2', '?3')} AS reserved`)
      .bind(slug, actorOrgId, options.excludeCollectionId ?? null).first<{ reserved: number }>();
    if (tombstone?.reserved === 1) return true;
  } catch (error) {
    if (!isMissingTableError(error, 'collections')) {
      throw error;
    }
  }

  const checkers = options.tombstoneCheckers?.length
    ? [...EXTERNAL_TOMBSTONE_CHECKERS, ...options.tombstoneCheckers]
    : EXTERNAL_TOMBSTONE_CHECKERS;
  for (const checkTombstone of checkers) {
    if (await checkTombstone(env, slug, actorOrgId, options.actorUserId)) {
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
 * plus 400-day site slug tombstones).
 *
 * Database enforcement:
 * Cross-table exclusivity across live `sites`, live `collections`, and
 * `domain_reservations` is enforced in SQLite by `BEFORE INSERT` / `BEFORE UPDATE`
 * triggers (`trg_collections_slug_claim_*`, `trg_sites_collection_claim_*`,
 * `trg_domain_reservations_collection_claim_*`, `trg_sites_namespace_claim_*`,
 * and `trg_domain_reservations_site_claim_*`), while callers also keep
 * `checkSlugAvailability()` and batch guards for friendly 409 responses and
 * tombstone checks. Host resolution stays deterministic: a published site
 * always wins over a collection if any pre-existing duplicate existed before
 * migration 0007.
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
  let ownedReservation = false;
  try {
    const reservation = await env.DB.prepare(`
      SELECT hostname, user_id, org_id FROM domain_reservations WHERE slug = ? LIMIT 1
    `).bind(slug).first<{ hostname: string; user_id: string | null; org_id?: string | null }>();
    if (reservation) {
      ownedReservation = !!options.allowOwnedReservationOrgId && resourceOrgId(reservation) === options.allowOwnedReservationOrgId;
      if (!ownedReservation) return { available: false, slug, reason: 'reservation' };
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
  // A verified, already-owned namespace may provision child routes even when
  // the reservation originally used a personal-to-team tombstone exception.
  if (!ownedReservation && await isSlugTombstoned(env, slug, options)) {
    return { available: false, slug, reason: 'tombstone' };
  }

  return { available: true, slug };
}

function isMissingTableError(error: unknown, table: string): boolean {
  return error instanceof Error && new RegExp(`no such table:\\s*${table}`, 'i').test(error.message);
}
