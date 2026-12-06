import { customAlphabet } from 'nanoid';
import type { AccessMode, Env, Presentation, Site, User } from '../types.js';
import { isExpired } from './expiry.js';
import { normalizeSiteSlug } from './site-path.js';
import { getSiteSettingsMap, defaultSiteSettings } from './site-settings.js';
import { buildSiteUrl } from './site-url.js';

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

export const MAX_COLLECTION_SITES = 50;
export const MAX_COLLECTION_TITLE_LENGTH = 120;
export const MAX_COLLECTION_LABEL_LENGTH = 120;

export interface CollectionRow {
  id: string;
  user_id: string;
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
 * Single ownership check for collections and their member sites.
 * Today ownership is per-user; when organizations exist, extend this check
 * to allow callers within the same organization.
 */
export function canUserAccessResource(
  actor: Pick<User, 'id'>,
  ownerUserId: string | null,
): boolean {
  return ownerUserId !== null && ownerUserId === actor.id;
}

export function generateCollectionId(): string {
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

export async function hasCollectionSlugConflict(
  env: Env,
  slug: string,
  excludeCollectionId?: string,
): Promise<boolean> {
  try {
    const existing = await env.DB.prepare(`
      SELECT id FROM collections
      WHERE deleted_at IS NULL
        AND (id = ? OR slug = ?)
      LIMIT 1
    `).bind(slug, slug).first<{ id: string }>();

    if (!existing) {
      return false;
    }

    return existing.id !== excludeCollectionId;
  } catch (error) {
    if (error instanceof Error && /no such table:\s*collections/i.test(error.message)) {
      return false;
    }
    throw error;
  }
}

export async function hasNamespaceSlugConflict(
  env: Env,
  slug: string,
  options: { excludeSiteId?: string; excludeCollectionId?: string } = {},
): Promise<boolean> {
  try {
    const reservation = await env.DB.prepare(`
      SELECT hostname FROM domain_reservations WHERE slug = ? LIMIT 1
    `).bind(slug).first<{ hostname: string }>();
    if (reservation) {
      return true;
    }
  } catch (error) {
    if (!(error instanceof Error && /no such table:\s*domain_reservations/i.test(error.message))) {
      throw error;
    }
  }

  const siteMatch = await env.DB.prepare(`
    SELECT id FROM sites
    WHERE deleted_at IS NULL
      AND (id = ? OR slug = ?)
    LIMIT 1
  `).bind(slug, slug).first<{ id: string }>();
  if (siteMatch && siteMatch.id !== options.excludeSiteId) {
    return true;
  }

  return hasCollectionSlugConflict(env, slug, options.excludeCollectionId);
}

export async function generateCollectionSlug(env: Env): Promise<string> {
  for (let attempt = 0; attempt < 25; attempt++) {
    const adjective = SLUG_ADJECTIVES[Math.floor(Math.random() * SLUG_ADJECTIVES.length)];
    const noun = SLUG_NOUNS[Math.floor(Math.random() * SLUG_NOUNS.length)];
    const candidate = `${adjective}-${noun}-${SLUG_SUFFIX()}`;
    if (normalizeSiteSlug(candidate) && !(await hasNamespaceSlugConflict(env, candidate))) {
      return candidate;
    }
  }

  return `col-${COLLECTION_ID()}`;
}

export async function getCollectionByIdentifier(env: Env, identifier: string): Promise<CollectionRow | null> {
  const byId = await env.DB.prepare(`
    SELECT id, user_id, slug, title, created_at, deleted_at
    FROM collections
    WHERE id = ? AND deleted_at IS NULL
    LIMIT 1
  `).bind(identifier).first<CollectionRow>();
  if (byId) {
    return byId;
  }

  return env.DB.prepare(`
    SELECT id, user_id, slug, title, created_at, deleted_at
    FROM collections
    WHERE slug = ? AND deleted_at IS NULL
    LIMIT 1
  `).bind(identifier).first<CollectionRow>();
}

export async function resolveOwnedPublishedSite(
  env: Env,
  actor: Pick<User, 'id'>,
  rawRef: string,
): Promise<
  | { ok: true; site: Site }
  | { ok: false; status: 400 | 403 | 404; code: string; error: string }
> {
  const ref = extractIdentifierFromInput(rawRef);
  if (!ref) {
    return { ok: false, status: 400, code: 'invalid_sites', error: 'Site identifier is required' };
  }

  const byId = await env.DB.prepare(`
    SELECT id, user_id, name, root_path, slug, upload_token, size_bytes, file_count,
           expected_file_count, expires_at, published_at, created_at, last_activity_at, deleted_at
    FROM sites
    WHERE id = ? AND deleted_at IS NULL
    LIMIT 1
  `).bind(ref).first<Site>();

  const site = byId ?? await env.DB.prepare(`
    SELECT id, user_id, name, root_path, slug, upload_token, size_bytes, file_count,
           expected_file_count, expires_at, published_at, created_at, last_activity_at, deleted_at
    FROM sites
    WHERE slug = ? AND deleted_at IS NULL
    LIMIT 1
  `).bind(ref).first<Site>();

  if (!site) {
    return { ok: false, status: 404, code: 'site_not_found', error: `Site not found: ${ref}` };
  }

  if (!canUserAccessResource(actor, site.user_id)) {
    return { ok: false, status: 403, code: 'site_not_owned', error: `Not authorized to include site: ${ref}` };
  }

  if (!site.published_at) {
    return { ok: false, status: 400, code: 'site_not_published', error: `Site is not published yet: ${ref}` };
  }

  return { ok: true, site };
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

    const expirySummary = computeCollectionExpiry(members);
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

export function computeCollectionExpiry(members: CollectionMemberJson[]): {
  expiresAt: string | null;
  expired: boolean;
  liveSiteCount: number;
} {
  if (members.length === 0) {
    return { expiresAt: null, expired: false, liveSiteCount: 0 };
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
