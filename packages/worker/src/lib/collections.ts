import { customAlphabet } from 'nanoid';
import type { AccessMode, ActiveOrg, Env, Presentation, Site, Tier } from '../types.js';
import { isExpired } from './expiry.js';
import { PERSONAL_ORG_PREFIX, orgOwnsResource } from './orgs.js';
import { getSiteSettingsMap, defaultSiteSettings } from './site-settings.js';
import { buildSiteUrl } from './site-url.js';
import { checkSlugAvailability, validateSlugLabel } from './slug-namespace.js';

const COLLECTION_ID = customAlphabet('0123456789abcdefghijklmnopqrstuvwxyz', 12);
const SLUG_SUFFIX = customAlphabet('0123456789abcdefghijklmnopqrstuvwxyz', 2);

const SLUG_ADJECTIVES = [
  'amber', 'brave', 'calm', 'clear', 'cosmic', 'crisp', 'daring', 'dusky',
  'fuzzy', 'gentle', 'golden', 'happy', 'hidden', 'lively', 'lucky', 'mellow',
  'neon', 'nimble', 'quiet', 'rapid', 'silver', 'solar', 'tiny', 'velvet',
];
const SLUG_NOUNS = [
  'atlas', 'brook', 'canyon', 'comet', 'delta', 'ember', 'field', 'forest',
  'harbor', 'island', 'lagoon', 'meadow', 'nova', 'orbit', 'pixel', 'river',
  'signal', 'spark', 'stone', 'summit', 'tempo', 'valley', 'wave', 'willow',
];

export const MAX_COLLECTION_SITES = 24;
export const EMPTY_COLLECTION_EXPIRY_HOURS = 24;
export const MAX_COLLECTION_TITLE_LENGTH = 120;
export const MAX_COLLECTION_LABEL_LENGTH = 120;

export const COLLECTION_LIMITS_BY_TIER: Record<Tier, number> = {
  anonymous: 0,
  free: 3,
  pro: 50,
  unlimited: 1000,
};

export interface CollectionRow {
  id: string;
  user_id: string;
  org_id: string | null;
  slug: string | null;
  title: string;
  created_at: string;
  deleted_at: string | null;
}

export interface CollectionMemberRow {
  collection_id: string;
  site_id: string;
  position: number;
  label: string | null;
  site_name: string | null;
  site_slug: string | null;
  site_expires_at: string | null;
  site_published_at: string | null;
  site_deleted_at: string | null;
  access_mode: AccessMode | null;
}

export interface CollectionMemberJson {
  siteId: string;
  slug: string | null;
  name: string;
  url: string;
  label: string | null;
  position: number;
  presentation: Presentation;
  accessMode: AccessMode;
  expiresAt: string | null;
  expired: boolean;
  deleted: boolean;
}

export interface CollectionJson {
  id: string;
  slug: string;
  title: string;
  url: string;
  createdAt: string;
  expiresAt: string | null;
  expired: boolean;
  siteCount: number;
  liveSiteCount: number;
  sites: CollectionMemberJson[];
}

export interface CollectionSiteRefInput {
  ref: string;
  label?: string | null;
}

/**
 * Single org-scoped ownership check for collections and their member sites.
 * Delegates to the repository's shared `orgOwnsResource` helper so any member
 * of the owning org can manage the org's collections and include its sites.
 */
export function canOrgAccessResource(
  org: Pick<ActiveOrg, 'id'> | null | undefined,
  row: { user_id: string | null; org_id?: string | null },
): boolean {
  return orgOwnsResource(org, row);
}

export function maxCollectionsForTier(tier: Tier): number {
  return COLLECTION_LIMITS_BY_TIER[tier] ?? 0;
}

export async function generateCollectionId(env: Env, actorOrgId?: string | null): Promise<string> {
  for (let attempt = 0; attempt < 15; attempt++) {
    const candidate = COLLECTION_ID();
    const check = await checkSlugAvailability(env, candidate, { actorOrgId });
    if (check.available) {
      return candidate;
    }
  }
  return COLLECTION_ID();
}

export function sanitizeCollectionTitle(input: unknown): { ok: true; title: string } | { ok: false; error: string } {
  if (input === undefined) {
    return { ok: true, title: '' };
  }
  if (typeof input !== 'string') {
    return { ok: false, error: 'title must be a string' };
  }
  const trimmed = input.trim();
  if (trimmed.length > MAX_COLLECTION_TITLE_LENGTH) {
    return { ok: false, error: `title must be at most ${MAX_COLLECTION_TITLE_LENGTH} characters` };
  }
  return { ok: true, title: trimmed };
}

export function sanitizeMemberLabel(input: unknown): { ok: true; label: string | null } | { ok: false; error: string } {
  if (input === undefined || input === null) {
    return { ok: true, label: null };
  }
  if (typeof input !== 'string') {
    return { ok: false, error: 'label must be a string or null' };
  }
  const trimmed = input.trim();
  if (!trimmed) {
    return { ok: true, label: null };
  }
  if (trimmed.length > MAX_COLLECTION_LABEL_LENGTH) {
    return { ok: false, error: `label must be at most ${MAX_COLLECTION_LABEL_LENGTH} characters` };
  }
  return { ok: true, label: trimmed };
}

/**
 * Accepts a bare site ID/slug or a Vanish site URL (https://<slug>.vanish.sh/ or /s/<slug>/).
 */
export function extractIdentifierFromInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    return '';
  }

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const pathMatch = /^\/s\/([^/?#]+)/.exec(parsed.pathname);
      if (pathMatch?.[1]) {
        return decodeURIComponent(pathMatch[1]);
      }
      const hostParts = parsed.hostname.toLowerCase().split('.');
      if (hostParts.length === 3 && hostParts[0] && hostParts[0] !== 'www') {
        return hostParts[0];
      }
      if (hostParts.length === 2 && hostParts[1] === 'localhost' && hostParts[0]) {
        return hostParts[0];
      }
    } catch {
      return trimmed;
    }
  }

  return trimmed.replace(/^\/+|\/+$/g, '');
}

export function parseSiteRefList(
  input: unknown,
): { ok: true; items: CollectionSiteRefInput[] } | { ok: false; code: string; error: string } {
  if (!Array.isArray(input)) {
    return { ok: false, code: 'invalid_sites', error: 'sites must be an array of site identifiers or { site, label } objects' };
  }

  if (input.length > MAX_COLLECTION_SITES) {
    return { ok: false, code: 'too_many_sites', error: `A collection can include at most ${MAX_COLLECTION_SITES} sites` };
  }

  const items: CollectionSiteRefInput[] = [];
  for (const entry of input) {
    if (typeof entry === 'string') {
      const ref = extractIdentifierFromInput(entry);
      if (!ref) {
        return { ok: false, code: 'invalid_sites', error: 'Each site identifier must be a non-empty string' };
      }
      items.push({ ref });
      continue;
    }

    if (typeof entry === 'object' && entry !== null && !Array.isArray(entry)) {
      const record = entry as Record<string, unknown>;
      for (const key of Object.keys(record)) {
        if (key !== 'site' && key !== 'siteId' && key !== 'label') {
          return { ok: false, code: 'invalid_sites', error: `Unknown site entry key: "${key}"` };
        }
      }
      const rawRef = record.site ?? record.siteId;
      if (typeof rawRef !== 'string') {
        return { ok: false, code: 'invalid_sites', error: 'Each site object must have a string site or siteId' };
      }
      const ref = extractIdentifierFromInput(rawRef);
      if (!ref) {
        return { ok: false, code: 'invalid_sites', error: 'Each site identifier must be a non-empty string' };
      }
      if (record.label !== undefined) {
        const parsedLabel = sanitizeMemberLabel(record.label);
        if (!parsedLabel.ok) {
          return { ok: false, code: 'invalid_label', error: parsedLabel.error };
        }
        items.push({ ref, label: parsedLabel.label });
      } else {
        items.push({ ref });
      }
      continue;
    }

    return { ok: false, code: 'invalid_sites', error: 'Each site must be a string identifier or { site, label } object' };
  }

  return { ok: true, items };
}

export async function generateCollectionSlug(env: Env, actorOrgId?: string | null): Promise<string> {
  for (let attempt = 0; attempt < 25; attempt++) {
    const adjective = SLUG_ADJECTIVES[Math.floor(Math.random() * SLUG_ADJECTIVES.length)];
    const noun = SLUG_NOUNS[Math.floor(Math.random() * SLUG_NOUNS.length)];
    const candidate = `${adjective}-${noun}-${SLUG_SUFFIX()}`;
    if (validateSlugLabel(candidate).ok) {
      const availability = await checkSlugAvailability(env, candidate, { actorOrgId });
      if (availability.available) {
        return availability.slug;
      }
    }
  }

  for (let attempt = 0; attempt < 15; attempt++) {
    const fallback = `col-${COLLECTION_ID()}`;
    const availability = await checkSlugAvailability(env, fallback, { actorOrgId });
    if (availability.available) {
      return availability.slug;
    }
  }

  return `col-${COLLECTION_ID()}`;
}

/**
 * Single-query lookup by collection ID or slug (preferring ID match).
 * Used on host resolution so a non-site host costs at most one extra D1 query.
 */
export async function getCollectionByIdentifier(env: Env, identifier: string): Promise<CollectionRow | null> {
  return env.DB.prepare(`
    SELECT id, user_id, org_id, slug, title, created_at, deleted_at
    FROM collections
    WHERE deleted_at IS NULL
      AND (id = ? OR slug = ?)
    ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END
    LIMIT 1
  `).bind(identifier, identifier, identifier).first<CollectionRow>();
}

export async function countActiveCollectionsForOrg(
  env: Env,
  orgId: string,
  now: Date = new Date(),
): Promise<number> {
  const result = await env.DB.prepare(`
    SELECT id, user_id, org_id, slug, title, created_at, deleted_at
    FROM collections
    WHERE COALESCE(org_id, '${PERSONAL_ORG_PREFIX}' || user_id) = ?
      AND deleted_at IS NULL
  `).bind(orgId).all<CollectionRow>();

  const rows = result.results || [];
  if (rows.length === 0) {
    return 0;
  }

  const hydrated = await hydrateCollections(env, rows, now);
  return hydrated.filter(col => !col.expired).length;
}

export async function resolveOwnedPublishedSite(
  env: Env,
  org: Pick<ActiveOrg, 'id'>,
  rawRef: string,
): Promise<
  | { ok: true; site: Site }
  | { ok: false; status: 400 | 403 | 404; code: string; error: string }
> {
  const ref = extractIdentifierFromInput(rawRef);
  if (!ref) {
    return { ok: false, status: 400, code: 'invalid_sites', error: 'Site identifier is required' };
  }

  const site = await env.DB.prepare(`
    SELECT id, user_id, org_id, name, root_path, slug, upload_token, size_bytes, file_count,
           expected_file_count, expires_at, published_at, created_at, last_activity_at, deleted_at
    FROM sites
    WHERE deleted_at IS NULL
      AND (id = ? OR slug = ?)
    ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END
    LIMIT 1
  `).bind(ref, ref, ref).first<Site>();

  if (!site) {
    return { ok: false, status: 404, code: 'site_not_found', error: `Site not found: ${ref}` };
  }

  if (!canOrgAccessResource(org, site)) {
    return { ok: false, status: 403, code: 'site_not_owned', error: `Not authorized to include site: ${ref}` };
  }

  if (!site.published_at) {
    return { ok: false, status: 400, code: 'site_not_published', error: `Site is not published yet: ${ref}` };
  }

  return { ok: true, site };
}

/**
 * Atomic insert guarded with `WHERE NOT EXISTS` across `sites`, `domain_reservations`,
 * and `collections` (active + 30-day different-org tombstones) inside one `DB.batch`.
 * Member inserts check `EXISTS` on the newly inserted collection so zero orphan rows
 * are written if a concurrent claim won the slug.
 */
export function buildGuardedCollectionInsertStatements(
  db: D1Database,
  input: {
    id: string;
    userId: string;
    orgId: string;
    slug: string;
    title: string;
    members: Array<{ siteId: string; label: string | null }>;
  },
): D1PreparedStatement[] {
  const statements: D1PreparedStatement[] = [
    db.prepare(`
      INSERT INTO collections (id, user_id, org_id, slug, title)
      SELECT ?, ?, ?, ?, ?
      WHERE NOT EXISTS (
        SELECT 1 FROM sites
        WHERE deleted_at IS NULL AND (id = ? OR slug = ? OR id = ? OR slug = ?)
      )
      AND NOT EXISTS (
        SELECT 1 FROM domain_reservations
        WHERE slug = ? OR slug = ?
      )
      AND NOT EXISTS (
        SELECT 1 FROM collections
        WHERE (deleted_at IS NULL AND (id = ? OR slug = ? OR id = ? OR slug = ?))
           OR (slug = ? AND deleted_at IS NOT NULL AND datetime(deleted_at) > datetime('now', '-30 days') AND COALESCE(org_id, '${PERSONAL_ORG_PREFIX}' || user_id) != ?)
      )
    `).bind(
      input.id,
      input.userId,
      input.orgId,
      input.slug,
      input.title,
      input.id,
      input.id,
      input.slug,
      input.slug,
      input.id,
      input.slug,
      input.id,
      input.id,
      input.slug,
      input.slug,
      input.slug,
      input.orgId,
    ),
  ];

  input.members.forEach((member, position) => {
    statements.push(
      db.prepare(`
        INSERT INTO collection_sites (collection_id, site_id, position, label)
        SELECT ?, ?, ?, ?
        WHERE EXISTS (SELECT 1 FROM collections WHERE id = ? AND deleted_at IS NULL)
      `).bind(input.id, member.siteId, position, member.label, input.id),
    );
  });

  return statements;
}

export function buildGuardedCollectionUpdateStatement(
  db: D1Database,
  input: {
    id: string;
    orgId: string;
    title: string;
    slug: string;
  },
): D1PreparedStatement {
  return db.prepare(`
    UPDATE collections
    SET title = ?, slug = ?
    WHERE id = ?
      AND deleted_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM sites
        WHERE deleted_at IS NULL AND (id = ? OR slug = ?)
      )
      AND NOT EXISTS (
        SELECT 1 FROM domain_reservations
        WHERE slug = ?
      )
      AND NOT EXISTS (
        SELECT 1 FROM collections
        WHERE id != ?
          AND (
            (deleted_at IS NULL AND (id = ? OR slug = ?))
            OR (slug = ? AND deleted_at IS NOT NULL AND datetime(deleted_at) > datetime('now', '-30 days') AND COALESCE(org_id, '${PERSONAL_ORG_PREFIX}' || user_id) != ?)
          )
      )
  `).bind(
    input.title,
    input.slug,
    input.id,
    input.slug,
    input.slug,
    input.slug,
    input.id,
    input.slug,
    input.slug,
    input.slug,
    input.orgId,
  );
}

export async function hydrateCollection(
  env: Env,
  collection: CollectionRow,
  now: Date = new Date(),
): Promise<CollectionJson> {
  const hydrated = await hydrateCollections(env, [collection], now);
  return hydrated[0];
}

export async function hydrateCollections(
  env: Env,
  collections: CollectionRow[],
  now: Date = new Date(),
): Promise<CollectionJson[]> {
  if (collections.length === 0) {
    return [];
  }

  const collectionIds = collections.map(col => col.id);
  const memberRows: CollectionMemberRow[] = [];

  for (let offset = 0; offset < collectionIds.length; offset += 100) {
    const chunk = collectionIds.slice(offset, offset + 100);
    const placeholders = chunk.map(() => '?').join(', ');
    const queryResult = await env.DB.prepare(`
      SELECT
        cs.collection_id,
        cs.site_id,
        cs.position,
        cs.label,
        s.name AS site_name,
        s.slug AS site_slug,
        s.expires_at AS site_expires_at,
        s.published_at AS site_published_at,
        s.deleted_at AS site_deleted_at,
        COALESCE((SELECT sa.mode FROM site_access sa WHERE sa.site_id = cs.site_id), 'link') AS access_mode
      FROM collection_sites cs
      LEFT JOIN sites s ON s.id = cs.site_id
      WHERE cs.collection_id IN (${placeholders})
      ORDER BY cs.collection_id ASC, cs.position ASC, cs.site_id ASC
    `).bind(...chunk).all<CollectionMemberRow>();

    memberRows.push(...(queryResult.results || []));
  }

  const allSiteIds = memberRows.map(row => row.site_id);
  const settingsMap = await getSiteSettingsMap(env.DB, allSiteIds);

  const grouped = new Map<string, CollectionMemberRow[]>();
  for (const row of memberRows) {
    const existing = grouped.get(row.collection_id);
    if (existing) {
      existing.push(row);
    } else {
      grouped.set(row.collection_id, [row]);
    }
  }

  const nowMs = now.getTime();
  return collections.map(col => {
    const rows = grouped.get(col.id) || [];
    const members: CollectionMemberJson[] = rows.map(row => {
      const deleted = row.site_deleted_at !== null || row.site_name === null;
      const expiredByTime = row.site_expires_at !== null && isExpiredAt(row.site_expires_at, nowMs);
      const unpublished = row.site_published_at === null;
      const expired = deleted || expiredByTime || unpublished;
      const identifier = row.site_slug || row.site_id;
      const settings = settingsMap.get(row.site_id) ?? defaultSiteSettings();
      const accessMode: AccessMode =
        row.access_mode === 'password' || row.access_mode === 'email' ? row.access_mode : 'link';

      return {
        siteId: row.site_id,
        slug: row.site_slug,
        name: row.site_name || row.site_id,
        url: buildSiteUrl(env.BASE_URL, identifier),
        label: row.label,
        position: row.position,
        presentation: settings.presentation,
        accessMode,
        expiresAt: row.site_expires_at,
        expired,
        deleted,
      };
    });

    const expirySummary = computeCollectionExpiry(members, col.created_at, now);
    const identifier = col.slug || col.id;
    return {
      id: col.id,
      slug: identifier,
      title: col.title,
      url: buildSiteUrl(env.BASE_URL, identifier),
      createdAt: col.created_at,
      expiresAt: expirySummary.expiresAt,
      expired: expirySummary.expired,
      siteCount: members.length,
      liveSiteCount: expirySummary.liveSiteCount,
      sites: members,
    };
  });
}

export function computeCollectionExpiry(
  members: CollectionMemberJson[],
  createdAt?: string,
  now: Date = new Date(),
): {
  expiresAt: string | null;
  expired: boolean;
  liveSiteCount: number;
} {
  if (members.length === 0) {
    if (!createdAt) {
      return { expiresAt: null, expired: false, liveSiteCount: 0 };
    }
    const createdMs = parseUtcTimestampMs(createdAt);
    if (Number.isNaN(createdMs)) {
      return { expiresAt: null, expired: false, liveSiteCount: 0 };
    }
    const emptyExpiresMs = createdMs + EMPTY_COLLECTION_EXPIRY_HOURS * 60 * 60 * 1000;
    return {
      expiresAt: new Date(emptyExpiresMs).toISOString(),
      expired: emptyExpiresMs < now.getTime(),
      liveSiteCount: 0,
    };
  }

  const liveMembers = members.filter(member => !member.expired);
  const liveSiteCount = liveMembers.length;

  if (liveSiteCount === 0) {
    const latestExpired = findLatestIsoDate(members.map(member => member.expiresAt));
    return { expiresAt: latestExpired, expired: true, liveSiteCount: 0 };
  }

  // If any live site never expires, the collection never expires.
  if (liveMembers.some(member => member.expiresAt === null)) {
    return { expiresAt: null, expired: false, liveSiteCount };
  }

  return {
    expiresAt: findLatestIsoDate(liveMembers.map(member => member.expiresAt)),
    expired: false,
    liveSiteCount,
  };
}

function parseUtcTimestampMs(value: string): number {
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)
    ? value.replace(' ', 'T') + 'Z'
    : value;
  return Date.parse(normalized);
}

function isExpiredAt(expiresAt: string | null, nowMs: number): boolean {
  if (!expiresAt) return false;
  const ms = parseUtcTimestampMs(expiresAt);
  if (Number.isNaN(ms)) {
    return isExpired(expiresAt);
  }
  return ms < nowMs;
}

function findLatestIsoDate(values: Array<string | null>): string | null {
  let latest: string | null = null;
  let latestMs = -Infinity;
  for (const value of values) {
    if (!value) continue;
    const ms = parseUtcTimestampMs(value);
    if (!Number.isNaN(ms) && ms > latestMs) {
      latestMs = ms;
      latest = value;
    }
  }
  return latest;
}
