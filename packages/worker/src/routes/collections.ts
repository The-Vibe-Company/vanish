import { Hono } from 'hono';
import type { Context } from 'hono';
import type { ActiveOrg, Env, Tier, User } from '../types.js';
import { isPaidTier } from '../types.js';
import { structuredError } from '../lib/api-response.js';
import { PERSONAL_ORG_PREFIX, requestOrgId } from '../lib/orgs.js';
import { getSiteIdentifierFromHost, supportsPathSiteUrls } from '../lib/site-url.js';
import { checkSlugAvailability } from '../lib/slug-namespace.js';
import { rateLimitMiddleware } from '../middleware/rate-limit.js';
import {
  MAX_COLLECTION_SITES,
  buildGuardedCollectionInsertStatements,
  buildGuardedCollectionUpdateStatement,
  canOrgAccessResource,
  countActiveCollectionsForOrg,
  extractIdentifierFromInput,
  generateCollectionId,
  generateCollectionSlug,
  getCollectionByIdentifier,
  hydrateCollection,
  hydrateCollections,
  maxCollectionsForTier,
  parseSiteRefList,
  resolveOwnedPublishedSite,
  sanitizeCollectionTitle,
  sanitizeMemberLabel,
  type CollectionRow,
} from '../lib/collections.js';
import {
  renderCollectionResponse,
  renderExpiredCollectionResponse,
} from '../lib/collection-page.js';

const collections = new Hono<{ Bindings: Env }>();
type AppContext = Context<{ Bindings: Env }>;

const ALLOWED_CREATE_KEYS = new Set(['title', 'slug', 'sites']);
const ALLOWED_PATCH_KEYS = new Set(['title', 'slug', 'sites', 'add', 'remove', 'reorder', 'labels']);

// Subdomain host resolution hook (runs right after sites middleware in index.ts).
// Deterministic precedence: sites.ts only calls next() when NO published site matched.
collections.use('*', async (c, next) => {
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
    return next();
  }

  const identifier = getSiteIdentifierFromHost(c.env.BASE_URL, c.req.header('Host') || null);
  if (!identifier) {
    return next();
  }

  return serveCollectionOrNotFound(c, identifier, new URL(c.req.url).pathname);
});

// Local development path URL fallback (/s/<slug>/) right after sites path handler.
collections.get('/s/:collectionPath{.+}', async (c) => {
  if (!supportsPathSiteUrls(c.env.BASE_URL)) {
    return c.json({ error: 'Not found' }, 404);
  }

  const [identifier, ...pathParts] = c.req.param('collectionPath').split('/');
  const pathname = pathParts.length > 0 ? '/' + pathParts.join('/') : '/';
  return serveCollectionOrNotFound(c, identifier, pathname);
});

collections.post('/collections', rateLimitMiddleware, async (c) => {
  const user = c.get('user');
  const org = c.get('org');
  const orgId = requestOrgId(c);
  if (!user || !org || !orgId) {
    return c.json(structuredError('auth_required', 'Authentication required', 401, { hint: 'Run: vanish login' }), 401);
  }
  const tier = c.get('tier');

  const payload = await readJsonObject(c.req.raw);
  if (!payload) {
    return c.json(structuredError('invalid_json', 'Invalid JSON body', 400), 400);
  }

  for (const key of Object.keys(payload)) {
    if (!ALLOWED_CREATE_KEYS.has(key)) {
      return c.json(structuredError('unknown_key', `Unknown field: "${key}"`, 400), 400);
    }
  }

  const maxCollections = maxCollectionsForTier(tier);
  const activeCount = await countActiveCollectionsForOrg(c.env, orgId);
  if (activeCount >= maxCollections) {
    return c.json(structuredError(
      'collection_limit_exceeded',
      `Collection limit reached (${maxCollections} active collections for ${tier} tier).`,
      403,
      {
        limits: { maxCollections, currentCollections: activeCount },
        upgradeRequired: !isPaidTier(tier),
        hint: isPaidTier(tier)
          ? 'Delete an existing collection with: vanish collection delete <slug>'
          : 'Delete a collection or upgrade with: vanish upgrade',
      },
    ), 403);
  }

  const titleResult = sanitizeCollectionTitle(payload.title);
  if (!titleResult.ok) {
    return c.json(structuredError('invalid_title', titleResult.error, 400), 400);
  }

  let slug: string;
  if (payload.slug !== undefined) {
    if (typeof payload.slug !== 'string') {
      return c.json(structuredError('invalid_slug', 'slug must be a string', 400), 400);
    }
    if (!isPaidTier(tier)) {
      return c.json(structuredError(
        'custom_slug_requires_pro',
        'Custom vanish.sh slugs are only available on paid plans',
        403,
        { upgradeRequired: true, hint: 'Upgrade with: vanish upgrade' },
      ), 403);
    }
    const availability = await checkSlugAvailability(c.env, payload.slug, { actorOrgId: orgId });
    if (!availability.available) {
      if (availability.reason === 'invalid' || availability.reason === 'reserved') {
        return c.json(structuredError(
          'invalid_slug',
          'Invalid slug. Use 1-63 lowercase letters, numbers, or hyphens, and avoid reserved names.',
          400,
        ), 400);
      }
      return c.json(structuredError('slug_already_taken', `Slug "${availability.slug}" is already taken`, 409), 409);
    }
    slug = availability.slug;
  } else {
    slug = await generateCollectionSlug(c.env, orgId);
  }

  const rawSites = payload.sites === undefined ? [] : payload.sites;
  const parsedSites = parseSiteRefList(rawSites);
  if (!parsedSites.ok) {
    return c.json(structuredError(parsedSites.code, parsedSites.error, 400), 400);
  }

  const resolvedMembers: Array<{ siteId: string; label: string | null }> = [];
  const seenSiteIds = new Set<string>();
  for (const item of parsedSites.items) {
    const resolved = await resolveOwnedPublishedSite(c.env, org, item.ref);
    if (!resolved.ok) {
      return c.json(structuredError(resolved.code, resolved.error, resolved.status), resolved.status);
    }
    if (seenSiteIds.has(resolved.site.id)) {
      return c.json(structuredError('duplicate_site', `Duplicate site in collection: ${item.ref}`, 400), 400);
    }
    seenSiteIds.add(resolved.site.id);
    resolvedMembers.push({
      siteId: resolved.site.id,
      label: item.label ?? null,
    });
  }

  const id = await generateCollectionId(c.env, orgId);
  const statements = buildGuardedCollectionInsertStatements(c.env.DB, {
    id,
    userId: user.id,
    orgId,
    slug,
    title: titleResult.title,
    members: resolvedMembers,
  });

  try {
    const batchResults = await c.env.DB.batch(statements);
    const insertedRows = batchResults[0]?.meta?.changes ?? 0;
    if (insertedRows !== 1) {
      return c.json(structuredError('slug_already_taken', `Slug "${slug}" is already taken`, 409), 409);
    }
  } catch (error) {
    if (isUniqueSlugConstraintError(error)) {
      return c.json(structuredError('slug_already_taken', `Slug "${slug}" is already taken`, 409), 409);
    }
    throw error;
  }

  const created = await getCollectionByIdentifier(c.env, id);
  if (!created) {
    return c.json(structuredError('internal_error', 'Failed to load created collection', 500), 500);
  }

  return c.json(await hydrateCollection(c.env, created), 201);
});

collections.get('/collections', async (c) => {
  const user = c.get('user');
  const orgId = requestOrgId(c);
  if (!user || !orgId) {
    return c.json(structuredError('auth_required', 'Authentication required', 401, { hint: 'Run: vanish login' }), 401);
  }

  const limit = parseBoundedInteger(c.req.query('limit'), 50, 1, 100);
  const offset = parseBoundedInteger(c.req.query('offset'), 0, 0, Number.MAX_SAFE_INTEGER);
  const activeOnly = c.req.query('active') !== 'false';

  const result = await c.env.DB.prepare(`
    SELECT id, user_id, org_id, slug, title, created_at, deleted_at
    FROM collections
    WHERE COALESCE(org_id, '${PERSONAL_ORG_PREFIX}' || user_id) = ?
      AND deleted_at IS NULL
    ORDER BY created_at DESC, rowid DESC
  `).bind(orgId).all<CollectionRow>();

  const rows = result.results || [];
  const hydrated = await hydrateCollections(c.env, rows);
  const filtered = activeOnly ? hydrated.filter(col => !col.expired) : hydrated;
  const page = filtered.slice(offset, offset + limit);

  return c.json({ collections: page, limit, offset });
});

collections.get('/collections/:id', async (c) => {
  const loaded = await loadOwnedCollection(c);
  if (!loaded.ok) {
    return loaded.response;
  }

  return c.json(await hydrateCollection(c.env, loaded.collection));
});

collections.patch('/collections/:id', async (c) => {
  const loaded = await loadOwnedCollection(c);
  if (!loaded.ok) {
    return loaded.response;
  }
  const { org, tier, collection } = loaded;

  const payload = await readJsonObject(c.req.raw);
  if (!payload) {
    return c.json(structuredError('invalid_json', 'Invalid JSON body', 400), 400);
  }

  for (const key of Object.keys(payload)) {
    if (!ALLOWED_PATCH_KEYS.has(key)) {
      return c.json(structuredError('unknown_patch_key', `Unknown field: "${key}"`, 400), 400);
    }
  }

  if (
    payload.sites !== undefined &&
    (payload.add !== undefined || payload.remove !== undefined || payload.reorder !== undefined)
  ) {
    return c.json(structuredError(
      'conflicting_site_operations',
      'Cannot combine "sites" with "add", "remove", or "reorder" in the same request',
      400,
    ), 400);
  }

  let nextTitle = collection.title;
  if (payload.title !== undefined) {
    const titleResult = sanitizeCollectionTitle(payload.title);
    if (!titleResult.ok) {
      return c.json(structuredError('invalid_title', titleResult.error, 400), 400);
    }
    nextTitle = titleResult.title;
  }

  let nextSlug = collection.slug;
  if (payload.slug !== undefined) {
    if (typeof payload.slug !== 'string') {
      return c.json(structuredError('invalid_slug', 'slug must be a string', 400), 400);
    }
    if (!isPaidTier(tier)) {
      return c.json(structuredError(
        'custom_slug_requires_pro',
        'Custom vanish.sh slugs are only available on paid plans',
        403,
        { upgradeRequired: true, hint: 'Upgrade with: vanish upgrade' },
      ), 403);
    }
    const availability = await checkSlugAvailability(c.env, payload.slug, {
      excludeCollectionId: collection.id,
      actorOrgId: org.id,
    });
    if (!availability.available) {
      if (availability.reason === 'invalid' || availability.reason === 'reserved') {
        return c.json(structuredError(
          'invalid_slug',
          'Invalid slug. Use 1-63 lowercase letters, numbers, or hyphens, and avoid reserved names.',
          400,
        ), 400);
      }
      return c.json(structuredError('slug_already_taken', `Slug "${availability.slug}" is already taken`, 409), 409);
    }
    nextSlug = availability.slug;
  }

  const currentHydrated = await hydrateCollection(c.env, collection);
  let members: Array<{ siteId: string; slug: string | null; label: string | null }> =
    currentHydrated.sites.map(member => ({
      siteId: member.siteId,
      slug: member.slug,
      label: member.label,
    }));
  let membersDirty = false;

  if (payload.sites !== undefined) {
    const parsedSites = parseSiteRefList(payload.sites);
    if (!parsedSites.ok) {
      return c.json(structuredError(parsedSites.code, parsedSites.error, 400), 400);
    }

    const existingLabels = new Map<string, string | null>(members.map(m => [m.siteId, m.label]));
    const nextMembers: Array<{ siteId: string; slug: string | null; label: string | null }> = [];
    const seen = new Set<string>();

    for (const item of parsedSites.items) {
      const resolved = await resolveOwnedPublishedSite(c.env, org, item.ref);
      if (!resolved.ok) {
        return c.json(structuredError(resolved.code, resolved.error, resolved.status), resolved.status);
      }
      if (seen.has(resolved.site.id)) {
        return c.json(structuredError('duplicate_site', `Duplicate site in collection: ${item.ref}`, 400), 400);
      }
      seen.add(resolved.site.id);
      const label = item.label !== undefined
        ? item.label
        : (existingLabels.get(resolved.site.id) ?? null);
      nextMembers.push({ siteId: resolved.site.id, slug: resolved.site.slug, label });
    }

    members = nextMembers;
    membersDirty = true;
  }

  if (payload.remove !== undefined) {
    if (!Array.isArray(payload.remove) || payload.remove.some(item => typeof item !== 'string')) {
      return c.json(structuredError('invalid_remove', 'remove must be an array of site identifiers', 400), 400);
    }
    for (const rawRef of payload.remove) {
      const ref = extractIdentifierFromInput(rawRef);
      const matchIndex = members.findIndex(m => m.siteId === ref || (m.slug !== null && m.slug === ref));
      if (matchIndex === -1) {
        return c.json(structuredError('site_not_in_collection', `Site is not in this collection: ${ref || rawRef}`, 404), 404);
      }
      members.splice(matchIndex, 1);
    }
    membersDirty = true;
  }

  if (payload.add !== undefined) {
    const parsedAdd = parseSiteRefList(payload.add);
    if (!parsedAdd.ok) {
      return c.json(structuredError(parsedAdd.code, parsedAdd.error, 400), 400);
    }
    const existingIds = new Set(members.map(m => m.siteId));
    const batchIds = new Set<string>();

    for (const item of parsedAdd.items) {
      const resolved = await resolveOwnedPublishedSite(c.env, org, item.ref);
      if (!resolved.ok) {
        return c.json(structuredError(resolved.code, resolved.error, resolved.status), resolved.status);
      }
      if (existingIds.has(resolved.site.id)) {
        return c.json(structuredError('site_already_in_collection', `Site is already in this collection: ${item.ref}`, 409), 409);
      }
      if (batchIds.has(resolved.site.id)) {
        return c.json(structuredError('duplicate_site', `Duplicate site in add list: ${item.ref}`, 400), 400);
      }
      batchIds.add(resolved.site.id);
      members.push({
        siteId: resolved.site.id,
        slug: resolved.site.slug,
        label: item.label ?? null,
      });
    }
    membersDirty = true;
  }

  if (members.length > MAX_COLLECTION_SITES) {
    return c.json(structuredError('too_many_sites', `A collection can include at most ${MAX_COLLECTION_SITES} sites`, 400), 400);
  }

  if (payload.reorder !== undefined) {
    if (!Array.isArray(payload.reorder) || payload.reorder.some(item => typeof item !== 'string')) {
      return c.json(structuredError('invalid_reorder', 'reorder must be an array of site identifiers', 400), 400);
    }
    if (payload.reorder.length !== members.length) {
      return c.json(structuredError('invalid_reorder', 'reorder must list every site currently in the collection exactly once', 400), 400);
    }

    const reordered: typeof members = [];
    const usedIds = new Set<string>();
    for (const rawRef of payload.reorder) {
      const ref = extractIdentifierFromInput(rawRef);
      const found = members.find(m => m.siteId === ref || (m.slug !== null && m.slug === ref));
      if (!found || usedIds.has(found.siteId)) {
        return c.json(structuredError('invalid_reorder', `Invalid reorder entry: ${ref || rawRef}`, 400), 400);
      }
      usedIds.add(found.siteId);
      reordered.push(found);
    }
    members = reordered;
    membersDirty = true;
  }

  if (payload.labels !== undefined) {
    if (!isPlainObject(payload.labels)) {
      return c.json(structuredError('invalid_labels', 'labels must be an object mapping site identifiers to labels', 400), 400);
    }
    for (const [rawKey, rawLabel] of Object.entries(payload.labels)) {
      const ref = extractIdentifierFromInput(rawKey);
      const found = members.find(m => m.siteId === ref || (m.slug !== null && m.slug === ref));
      if (!found) {
        return c.json(structuredError('site_not_in_collection', `Site is not in this collection: ${ref || rawKey}`, 404), 404);
      }
      const parsedLabel = sanitizeMemberLabel(rawLabel);
      if (!parsedLabel.ok) {
        return c.json(structuredError('invalid_label', parsedLabel.error, 400), 400);
      }
      found.label = parsedLabel.label;
    }
    membersDirty = true;
  }

  const slugChanged = nextSlug !== collection.slug;
  const metaChanged = nextTitle !== collection.title || slugChanged;
  const statements: D1PreparedStatement[] = [];

  if (slugChanged && nextSlug) {
    statements.push(buildGuardedCollectionUpdateStatement(c.env.DB, {
      id: collection.id,
      orgId: org.id,
      title: nextTitle,
      slug: nextSlug,
    }));
  } else if (metaChanged) {
    statements.push(
      c.env.DB.prepare(`
        UPDATE collections
        SET title = ?
        WHERE id = ? AND deleted_at IS NULL
      `).bind(nextTitle, collection.id),
    );
  }

  if (membersDirty) {
    if (slugChanged && nextSlug) {
      statements.push(
        c.env.DB.prepare(`
          DELETE FROM collection_sites
          WHERE collection_id = ?
            AND EXISTS (SELECT 1 FROM collections WHERE id = ? AND slug = ? AND deleted_at IS NULL)
        `).bind(collection.id, collection.id, nextSlug),
      );
      members.forEach((member, position) => {
        statements.push(
          c.env.DB.prepare(`
            INSERT INTO collection_sites (collection_id, site_id, position, label)
            SELECT ?, ?, ?, ?
            WHERE EXISTS (SELECT 1 FROM collections WHERE id = ? AND slug = ? AND deleted_at IS NULL)
          `).bind(collection.id, member.siteId, position, member.label, collection.id, nextSlug),
        );
      });
    } else {
      statements.push(
        c.env.DB.prepare('DELETE FROM collection_sites WHERE collection_id = ?').bind(collection.id),
      );
      members.forEach((member, position) => {
        statements.push(
          c.env.DB.prepare(`
            INSERT INTO collection_sites (collection_id, site_id, position, label)
            VALUES (?, ?, ?, ?)
          `).bind(collection.id, member.siteId, position, member.label),
        );
      });
    }
  }

  if (statements.length > 0) {
    try {
      const batchResults = await c.env.DB.batch(statements);
      if (slugChanged && (batchResults[0]?.meta?.changes ?? 0) !== 1) {
        return c.json(structuredError('slug_already_taken', `Slug "${nextSlug}" is already taken`, 409), 409);
      }
    } catch (error) {
      if (isUniqueSlugConstraintError(error)) {
        return c.json(structuredError('slug_already_taken', `Slug "${nextSlug}" is already taken`, 409), 409);
      }
      throw error;
    }
  }

  const updated = await getCollectionByIdentifier(c.env, collection.id);
  if (!updated) {
    return c.json(structuredError('collection_not_found', 'Collection not found', 404), 404);
  }

  return c.json(await hydrateCollection(c.env, updated));
});

collections.delete('/collections/:id', async (c) => {
  const loaded = await loadOwnedCollection(c);
  if (!loaded.ok) {
    return loaded.response;
  }

  await c.env.DB.batch([
    c.env.DB.prepare(`
      UPDATE collections
      SET deleted_at = datetime('now')
      WHERE id = ? AND deleted_at IS NULL
    `).bind(loaded.collection.id),
    c.env.DB.prepare(`
      DELETE FROM collection_sites
      WHERE collection_id = ?
    `).bind(loaded.collection.id),
  ]);

  return c.json({ ok: true, id: loaded.collection.id });
});

async function serveCollectionOrNotFound(
  c: AppContext,
  identifier: string,
  pathname: string,
): Promise<Response> {
  const collection = await getCollectionByIdentifier(c.env, identifier);
  if (!collection) {
    c.header('Cache-Control', 'no-store');
    return c.json({ error: 'Site not found' }, 404);
  }

  if (pathname !== '/' && pathname !== '/index.html') {
    c.header('Cache-Control', 'no-store');
    return c.json({ error: 'Not found' }, 404);
  }

  const hydrated = await hydrateCollection(c.env, collection);
  const response = hydrated.expired
    ? renderExpiredCollectionResponse(hydrated)
    : renderCollectionResponse(hydrated, c.env.BASE_URL);

  if (c.req.method === 'HEAD') {
    return new Response(null, { status: response.status, headers: response.headers });
  }
  return response;
}

async function loadOwnedCollection(
  c: AppContext,
): Promise<
  | { ok: true; user: User; org: ActiveOrg; tier: Tier; collection: CollectionRow }
  | { ok: false; response: Response }
> {
  const user = c.get('user');
  const org = c.get('org');
  if (!user || !org) {
    return {
      ok: false,
      response: c.json(structuredError('auth_required', 'Authentication required', 401, { hint: 'Run: vanish login' }), 401),
    };
  }

  const idParam = c.req.param('id');
  const collection = idParam ? await getCollectionByIdentifier(c.env, idParam) : null;
  if (!collection || !canOrgAccessResource(org, collection)) {
    return {
      ok: false,
      response: c.json(structuredError('collection_not_found', 'Collection not found', 404), 404),
    };
  }

  return { ok: true, user, org, tier: c.get('tier'), collection };
}

async function readJsonObject(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const parsed = await request.json() as unknown;
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function parseBoundedInteger(value: string | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined) {
    return fallback;
  }
  const parsed = parseInt(value, 10);
  if (!Number.isSafeInteger(parsed) || parsed < min) {
    return fallback;
  }
  return Math.min(parsed, max);
}

function isUniqueSlugConstraintError(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed/i.test(error.message);
}

export default collections;
