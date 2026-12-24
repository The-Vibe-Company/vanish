import { Hono } from 'hono';
import type { Context } from 'hono';
import { customAlphabet, nanoid } from 'nanoid';
import type { Env, Site, SiteSettings, Tier } from '../types.js';
import { BLOCKED_EXTENSIONS, TIER_LIMITS, isPaidTier } from '../types.js';
import { calculateExpiry, isExpired, validateSiteDateExpiry } from '../lib/expiry.js';
import { markCustomSiteSlug, SLUG_ADJECTIVES, SLUG_NOUNS, siteSlugActorId } from '../lib/site-slug.js';
import { buildSiteConfigUpdate, expiryFromSettings, expiringWindow, preserveRelativeKeepUntil, validateRetentionPatch } from '../lib/site-retention.js';
import { guessContentType } from '../lib/content-type.js';
import { ensureStorageAvailable } from '../lib/storage.js';
import { getSizedRequestBody } from '../lib/request-body.js';
import { normalizeSitePath } from '../lib/site-path.js';
import { buildSiteUrl, getSiteIdentifierFromHost, supportsPathSiteUrls } from '../lib/site-url.js';
import { getRateLimitIdentifier } from '../lib/rate-limit.js';
import { logProductEvent, productEventsEnabled } from '../lib/events.js';
import {
  getSiteAccess,
  describeAccess,
  prepareAccessPolicy,
} from '../lib/site-access.js';
import { deleteSiteObjectsAndMarkDeleted, serveSiteIfFound } from '../lib/site-serve.js';
import { forgetSiteId, revokeCachedSite } from '../lib/site-cache.js';
import { decodeSiteUrlPath, findSiteFile, normalizeSiteRootPath } from '../lib/site-routing.js';
import {
  buildAssertSlugAvailableForSiteStatement,
  checkSlugAvailability,
  isSlugClaimConflictError,
  isSlugTombstoneConflictError,
  slugTombstoneError,
  validateSlugLabel,
} from '../lib/slug-namespace.js';
import {
  buildUpsertSiteSettingsStatement,
  defaultSiteSettings,
  getSiteSettings,
  getSiteSettingsMap,
  hasSettingsPatch,
  isSiteRewriteConflict,
  mergeSiteSettings,
  prepareSiteRoutingPublish,
  validateSettingsInput,
  type SiteSettingsInput,
} from '../lib/site-settings.js';
import {
  buildLegacyBackfillVersionStatements,
  buildPruneSiteVersionsStatements,
  buildSnapshotSiteVersionStatements,
  countSiteVersions,
  deleteSiteVersionsAndObjects,
  drainPendingR2Candidates,
  getPrunableVersionBytes,
  getSiteVersionById,
  getSiteVersionsBytes,
  listPrunableVersionObjectKeys,
  serializeSiteVersion,
  validateVersionLabel,
} from '../lib/site-versions.js';
import { utcDay, visitDayLimit } from '../lib/visits.js';
import { archiveRetiredChannel, retireSiteChannel } from '../lib/site-health.js';
import { siteHealthResponse } from './site-health.js';
import { rateLimitMiddleware } from '../middleware/rate-limit.js';
import { orgOwnsResource, personalOrgId, requestOrgId, resolveChannelHolder } from '../lib/orgs.js';
import {
  getIdempotencyKey,
  getIdempotencyOwner,
  getIdempotentReplay,
  clearIdempotencyReservation,
  reserveIdempotencyKey,
  structuredError,
} from '../lib/api-response.js';

const SITE_ID = customAlphabet('0123456789abcdefghijklmnopqrstuvwxyz', 12);
const SLUG_SUFFIX = customAlphabet('0123456789abcdefghijklmnopqrstuvwxyz', 2);
const SITE_TOKEN_PREFIX = 'vnst_';
const REPLACEMENT_NAME_PREFIX = '__replace__:';
const sites = new Hono<{ Bindings: Env }>();
type AppContext = Context<{ Bindings: Env }>;

interface CreateSiteRequest {
  name?: string;
  rootPath?: string;
  fileCount?: number;
  totalBytes?: number;
  slug?: string;
  days?: number;
  until?: string;
  channel?: string;
  settings?: unknown;
}

interface PatchSiteRequest {
  rootPath?: string;
  slug?: string;
  days?: number;
  until?: string;
  access?: SiteAccessRequest;
}

interface PublishReplacementRequest extends PatchSiteRequest {
  settings?: unknown;
  label?: unknown;
}

interface SiteAccessRequest {
  mode?: string;
  password?: string;
  emails?: unknown;
}

interface PublishSiteRequest {
  access?: SiteAccessRequest;
  settings?: unknown;
  label?: unknown;
}

sites.use('*', async (c, next) => {
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
    return next();
  }

  const identifier = getSiteIdentifierFromHost(c.env.BASE_URL, c.req.header('Host') || new URL(c.req.url).host);
  if (!identifier) {
    return next();
  }

  const response = await serveSiteIfFound(c, identifier, new URL(c.req.url).pathname);
  if (!response) {
    return next();
  }
  return response;
});

sites.post('/sites', rateLimitMiddleware, async (c) => {
  const tier = c.get('tier');
  const user = c.get('user');
  const orgId = requestOrgId(c);
  const limits = TIER_LIMITS[tier];
  const idempotencyKey = getIdempotencyKey(c.req.raw);
  const idempotencyOwner = getIdempotencyOwner(
    user,
    c.req.header('CF-Connecting-IP') || null,
    c.req.header('X-Forwarded-For') || null,
    orgId,
    c.get('apiKeyKind'),
  );

  if ((c.req.header('Idempotency-Key') || c.req.header('X-Idempotency-Key')) && !idempotencyKey) {
    return c.json(structuredError('invalid_idempotency_key', 'Invalid idempotency key', 400), 400);
  }

  if (idempotencyKey) {
    const replay = await getIdempotentReplay(c.env, 'site-create', idempotencyOwner, idempotencyKey);
    if (replay) {
      return c.json(replay.body, replay.status as 201);
    }
  }

  const payload = await readJson<CreateSiteRequest>(c.req.raw);

  if (!payload) {
    return c.json(structuredError('invalid_json', 'Invalid JSON body', 400), 400);
  }

  const rootPath = payload.rootPath ? normalizeSiteRootPath(payload.rootPath) : null;
  if (!rootPath) {
    return c.json(structuredError('invalid_root_path', 'rootPath is required and must be a relative file path inside the site folder', 400), 400);
  }

  const totalBytes = parsePositiveInteger(payload.totalBytes);
  if (totalBytes === null) {
    return c.json({ error: 'totalBytes is required and must be a positive integer' }, 400);
  }

  const plannedFileCount = parsePositiveInteger(payload.fileCount);
  if (plannedFileCount === null) {
    return c.json({ error: 'fileCount is required and must be a positive integer' }, 400);
  }
  if (plannedFileCount > limits.maxSiteFiles) {
    return c.json({
      error: `Too many files. Max ${limits.maxSiteFiles} files for ${tier} tier.`,
      maxFiles: limits.maxSiteFiles,
    }, 413);
  }

  const dateExpiry = payload.until === undefined ? null : validateSiteDateExpiry(tier, payload.until, payload.days);
  if (dateExpiry && !dateExpiry.ok) {
    return c.json(structuredError(dateExpiry.code, dateExpiry.error, dateExpiry.status), dateExpiry.status);
  }

  let customDays: number | undefined;
  if (payload.days !== undefined) {
    customDays = parsePositiveInteger(payload.days) ?? undefined;
    if (!customDays) {
      return c.json({ error: 'days must be a positive integer' }, 400);
    }
    if (!limits.customTtl) {
      return c.json({
        error: `Custom TTL is only available on paid plans. Current tier: ${tier}.`,
        hint: user ? 'Upgrade with: vanish upgrade' : 'Login and upgrade with: vanish login && vanish upgrade',
      }, 403);
    }
    if (customDays > limits.maxCustomExpiryDays) {
      return c.json({
        error: `Maximum custom TTL is ${limits.maxCustomExpiryDays} days.`,
      }, 400);
    }
  }

  let settingsPatch: SiteSettingsInput | null = null;
  if (payload.settings !== undefined) {
    const validatedSettings = validateSettingsInput(payload.settings, { tier });
    if (!validatedSettings.ok) {
      return c.json(structuredError(validatedSettings.code, validatedSettings.error, validatedSettings.status), validatedSettings.status);
    }
    settingsPatch = validatedSettings.value;
  }

  if (dateExpiry) {
    settingsPatch = { ...settingsPatch, keepUntil: dateExpiry.keepUntil };
  }

  const slugActor = siteSlugActorId(c);
  let slug: string | null;
  if (payload.slug) {
    if (!isPaidTier(tier) || !user) {
      return c.json({ error: 'Custom vanish.sh slugs are only available on paid plans' }, 403);
    }

    const claim = { actorOrgId: orgId, actorUserId: slugActor };
    let availability = await checkSlugAvailability(c.env, payload.slug, claim);
    if (!availability.available && availability.reason === 'site' && availability.slug) {
      const existing = await getSiteByIdentifier(c.env, availability.slug);
      if (existing?.slug === availability.slug && isExpired(existing.expires_at)) {
        const personalMove = slugActor && existing.user_id === slugActor && existing.org_id === personalOrgId(slugActor);
        if (!(orgOwnsResource(c.get('org'), existing) || personalMove)) {
          return c.json(slugTombstoneError(availability.slug), 409);
        }
        await deleteSiteAndVersions(c.env, existing.id);
        availability = await checkSlugAvailability(c.env, payload.slug, claim);
      }
    }
    if (!availability.available) {
      if (availability.reason === 'invalid' || availability.reason === 'reserved') {
        return c.json({
          error: 'Invalid slug. Use 1-63 lowercase letters, numbers, or hyphens, and avoid reserved names.',
        }, 400);
      }
      if (availability.reason === 'tombstone' && availability.slug) {
        return c.json(slugTombstoneError(availability.slug), 409);
      }
      return c.json({ error: `Slug "${availability.slug}" is already taken` }, 409);
    }
    slug = availability.slug;
  } else {
    slug = await generateReadableSlug(c.env, orgId);
  }

  let channel: string | null = null;
  let channelHolderUserId: string | null = null;
  if (payload.channel !== undefined) {
    if (!user) {
      return c.json(structuredError(
        'channel_requires_auth',
        'Channels require login because they update an owned URL.',
        401,
        { hint: 'Run: vanish login' },
      ), 401);
    }

    channel = normalizeChannel(payload.channel);
    if (!channel) {
      return c.json(structuredError('invalid_channel', 'Invalid channel. Use 1-80 letters, numbers, dots, underscores, or hyphens.', 400), 400);
    }

    const existingChannelSite = orgId ? await getSiteByChannel(c.env, orgId, channel) : null;
    if (existingChannelSite) {
      const existingSettings = await getSiteSettings(c.env.DB, existingChannelSite.id);
      return c.json({
        ...structuredError('channel_already_exists', `Channel "${channel}" already points at a site. Update it instead.`, 409),
        site: siteToJson(c.env.BASE_URL)({ ...existingChannelSite, settings: existingSettings }),
      }, 409);
    }
    if (orgId) {
      const holder = await resolveChannelHolder(c.env, user.id, orgId, channel, c.get('apiKeyKind'));
      if (!holder.ok) {
        return c.json(structuredError(holder.code, holder.message, 409), 409);
      }
      channelHolderUserId = holder.userId;
    } else {
      channelHolderUserId = user.id;
    }
  }

  const quota = await ensureStorageAvailable(c.env, tier, orgId, totalBytes);
  if (!quota.ok) {
    return c.json(quota, 413);
  }

  const id = await generateAvailableSiteId(c.env, orgId);
  const uploadToken = SITE_TOKEN_PREFIX + nanoid(32);
  const configuredExpiry = expiryFromSettings(settingsPatch);
  const expiresAt = dateExpiry ? dateExpiry.expiresAt
    : configuredExpiry === undefined ? calculateExpiry(tier, customDays) : configuredExpiry;
  const name = sanitizeSiteName(payload.name || id);
  const identifier = slug || id;
  const settings = settingsPatch
    ? mergeSiteSettings(defaultSiteSettings(), settingsPatch)
    : defaultSiteSettings();
  const result = {
    id,
    token: uploadToken,
    url: buildSiteUrl(c.env.BASE_URL, identifier),
    name,
    rootPath,
    slug,
    fileCount: plannedFileCount,
    maxFiles: limits.maxSiteFiles,
    maxBytes: tier === 'anonymous' ? TIER_LIMITS.anonymous.maxSiteSize : limits.maxTotalStorage,
    expires: expiresAt,
    settings,
    ...(channel ? { channel } : {}),
  };

  if (idempotencyKey) {
    const reservation = await reserveIdempotencyKey(c.env, 'site-create', idempotencyOwner, idempotencyKey);
    if (!reservation.ok) {
      return c.json(reservation.body, reservation.status as 201 | 409);
    }
  }

  try {
    const actorUserId = user?.id ?? null;
    const statements: D1PreparedStatement[] = [
      buildAssertSlugAvailableForSiteStatement(c.env.DB, { id, slug, actorOrgId: orgId, actorUserId: slugActor }),
      c.env.DB.prepare(`
        INSERT INTO sites (id, user_id, org_id, name, root_path, slug, upload_token, size_bytes, file_count, expected_file_count, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)
      `).bind(id, actorUserId, orgId, name, rootPath, slug, uploadToken, plannedFileCount, expiresAt),
    ];

    if (settingsPatch && hasSettingsPatch(settingsPatch)) {
      statements.push(buildUpsertSiteSettingsStatement(c.env.DB, id, settingsPatch, { requirePreviousChange: true }));
    }

    if (user && channel && channelHolderUserId && orgId) {
      statements.push(archiveRetiredChannel(c.env.DB, orgId, channel));
      statements.push(c.env.DB.prepare(`
        DELETE FROM site_channels
        WHERE ((user_id = ? AND channel = ?) OR (org_id = ? AND channel = ?))
          AND NOT EXISTS (
            SELECT 1 FROM sites s
            WHERE s.id = site_channels.site_id
              AND s.deleted_at IS NULL
              AND (s.expires_at IS NULL OR datetime(s.expires_at) > datetime('now'))
          )
      `).bind(channelHolderUserId, channel, orgId, channel));
      statements.push(c.env.DB.prepare(`
        INSERT INTO site_channels (user_id, org_id, channel, site_id, updated_at)
        VALUES (?, ?, ?, ?, datetime('now'))
      `).bind(channelHolderUserId, orgId, channel, id));
    }

    if (idempotencyKey) {
      statements.push(c.env.DB.prepare(`
        UPDATE idempotency_keys
        SET status = ?,
            response_json = ?,
            expires_at = datetime('now', '+48 hours')
        WHERE scope = ?
          AND owner = ?
          AND idempotency_key = ?
          AND status = 409
          AND EXISTS (SELECT 1 FROM sites WHERE id = ?)
      `).bind(201, JSON.stringify(result), 'site-create', idempotencyOwner, idempotencyKey, id));
    }

    if (payload.slug) statements.push(markCustomSiteSlug(c.env.DB, id));
    await c.env.DB.batch(statements);
  } catch (err) {
    if (idempotencyKey) {
      await clearIdempotencyReservation(c.env, 'site-create', idempotencyOwner, idempotencyKey).catch(clearErr => {
        console.error('Failed to clear site create idempotency reservation:', clearErr);
      });
    }
    if (isSlugTombstoneConflictError(err)) return c.json(slugTombstoneError(slug), 409);
    if (isSlugClaimConflictError(err)) {
      return c.json(structuredError('slug_already_taken', `Slug "${slug}" is already taken`, 409), 409);
    }
    if (isNamespaceClaimConflict(err)) {
      return c.json(structuredError('slug_already_taken', `Slug "${slug}" is reserved as a Vanish namespace`, 409), 409);
    }
    if (isSiteSlugClaimConflict(err)) {
      return c.json(structuredError('slug_already_taken', `Slug "${slug}" is already taken`, 409), 409);
    }
    if (channel && isChannelConflict(err)) {
      const existingInOrg = orgId ? await getSiteByChannel(c.env, orgId, channel) : null;
      if (existingInOrg) {
        return c.json(structuredError('channel_already_exists', `Channel "${channel}" already points at a site. Update it instead.`, 409), 409);
      }
      return c.json(structuredError('channel_unavailable', `Channel "${channel}" is unavailable. Pick another channel name.`, 409), 409);
    }
    throw err;
  }

  await logProductEvent(c.env, {
    name: 'site_publish_started',
    userId: user?.id || null,
    siteId: id,
    properties: {
      tier,
      file_count: plannedFileCount,
      total_bytes: totalBytes,
      max_bytes: tier === 'anonymous' ? TIER_LIMITS.anonymous.maxSiteSize : limits.maxTotalStorage,
      slug_requested: Boolean(payload.slug),
      custom_ttl_requested: customDays !== undefined,
    },
  });

  return c.json(result, 201);
});

sites.patch('/sites/:id', async (c) => {
  const user = c.get('user');
  if (!user) {
    return c.json({ error: 'Authentication required' }, 401);
  }

  const site = await getSiteByIdentifier(c.env, c.req.param('id'));
  if (!site) {
    return c.json({ error: 'Site not found' }, 404);
  }
  if (!orgOwnsResource(c.get('org'), site)) {
    return c.json({ error: 'Site not found' }, 404);
  }
  if (isExpired(site.expires_at)) {
    await deleteSiteAndVersions(c.env, site.id);
    return c.json({ error: 'This site has expired' }, 410);
  }

  const payload = await readJson<PatchSiteRequest>(c.req.raw);
  if (!payload) {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }
  if ('settings' in payload && (payload as Record<string, unknown>).settings !== undefined) {
    return c.json(
      structuredError('use_settings_endpoint', 'Site settings must be updated via PATCH /sites/:id/settings', 400),
      400,
    );
  }

  const patch = await validateSiteConfigPatch(c, site, payload);
  if (!patch.ok) {
    return c.json({ error: patch.error, code: patch.code }, patch.status);
  }

  // Slug and expiry changes must not be undone by a cached resolution.
  await revokeCachedSite(c.env, site.id);
  try {
    await c.env.DB.batch(buildSiteConfigUpdate(c.env.DB, site, requestOrgId(c), siteSlugActorId(c), patch, payload.days !== undefined));
    const updated = await getSite(c.env, site.id);
    if (!updated || isExpired(updated.expires_at)) {
      return c.json({ error: 'This site has expired or was deleted', code: 'site_unavailable' }, 410);
    }
    return c.json(siteToJson(c.env.BASE_URL)({ ...updated, settings: await getSiteSettings(c.env.DB, site.id) }));
  } catch (error) {
    if (patch.slug && isSlugTombstoneConflictError(error)) return c.json(slugTombstoneError(patch.slug), 409);
    if (isSlugClaimConflictError(error)) {
      return c.json(structuredError('slug_already_taken', `Slug "${patch.slug}" is already taken`, 409), 409);
    }
    if (isNamespaceClaimConflict(error)) {
      return c.json(structuredError('slug_already_taken', `Slug "${patch.slug}" is reserved as a Vanish namespace`, 409), 409);
    }
    if (isSiteSlugClaimConflict(error)) {
      return c.json(structuredError('slug_already_taken', `Slug "${patch.slug}" is already taken`, 409), 409);
    }
    throw error;
  }
});

sites.patch('/sites/:id/settings', async (c) => {
  const user = c.get('user');
  if (!user) {
    return c.json(structuredError('auth_required', 'Authentication required', 401), 401);
  }

  const site = await getSiteByIdentifier(c.env, c.req.param('id'));
  if (!site) {
    return c.json(structuredError('site_not_found', 'Site not found', 404), 404);
  }
  if (!orgOwnsResource(c.get('org'), site)) {
    return c.json(structuredError('site_not_found', 'Site not found', 404), 404);
  }
  if (isExpired(site.expires_at)) {
    await deleteSiteAndVersions(c.env, site.id);
    return c.json(structuredError('site_expired', 'This site has expired', 410), 410);
  }

  let payload: unknown;
  try {
    payload = await c.req.raw.json();
  } catch {
    return c.json(structuredError('invalid_json', 'Invalid JSON body', 400), 400);
  }

  const validated = validateSettingsInput(payload, { tier: user.tier });
  if (!validated.ok) {
    return c.json(structuredError(validated.code, validated.error, validated.status), validated.status);
  }

  const expiresAt = expiryFromSettings(validated.value);
  const statements = [c.env.DB.prepare(`
    UPDATE sites SET expires_at = CASE WHEN ? THEN ? ELSE expires_at END
    WHERE id = ? AND deleted_at IS NULL
      AND (expires_at IS NULL OR julianday(expires_at) > julianday('now'))
  `).bind(Number(expiresAt !== undefined), expiresAt ?? null, site.id), buildUpsertSiteSettingsStatement(
    c.env.DB, site.id, validated.value, { requirePreviousChange: true },
  )];
  // An expiry change must not be undone by a cached resolution elsewhere;
  // presentation and routing changes reach other isolates within the cache TTL.
  if (expiresAt !== undefined) await revokeCachedSite(c.env, site.id);
  else forgetSiteId(site.id);
  const [updated] = await c.env.DB.batch(statements);
  if (!updated.meta.changes) {
    return c.json(structuredError('site_unavailable', 'This site has expired or was deleted', 410), 410);
  }
  return c.json({ siteId: site.id, settings: await getSiteSettings(c.env.DB, site.id) });
});

sites.post('/sites/:id/replacements', async (c) => {
  const user = c.get('user');
  if (!user) {
    return c.json({ error: 'Authentication required' }, 401);
  }

  const target = await getSiteByIdentifier(c.env, c.req.param('id'));
  if (!target) {
    return c.json({ error: 'Site not found' }, 404);
  }
  if (!orgOwnsResource(c.get('org'), target)) {
    return c.json({ error: 'Site not found' }, 404);
  }
  if (!target.published_at) {
    return c.json({ error: 'Only published sites can be updated' }, 409);
  }
  if (isExpired(target.expires_at)) {
    await deleteSiteAndVersions(c.env, target.id);
    return c.json({ error: 'This site has expired' }, 410);
  }

  const payload = await readJson<Omit<CreateSiteRequest, 'settings'>>(c.req.raw);
  if (!payload) {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }
  if ('settings' in payload && (payload as Record<string, unknown>).settings !== undefined) {
    return c.json(
      structuredError(
        'use_settings_endpoint',
        'Pass settings to POST /sites/:id/replacements/:draftId/publish or PATCH /sites/:id/settings instead',
        400,
      ),
      400,
    );
  }

  const rootPath = payload.rootPath ? normalizeSiteRootPath(payload.rootPath) : null;
  if (!rootPath) {
    return c.json({ error: 'rootPath is required and must be a relative file path inside the site folder' }, 400);
  }

  const totalBytes = parsePositiveInteger(payload.totalBytes);
  if (totalBytes === null) {
    return c.json({ error: 'totalBytes is required and must be a positive integer' }, 400);
  }

  const plannedFileCount = parsePositiveInteger(payload.fileCount);
  if (plannedFileCount === null) {
    return c.json({ error: 'fileCount is required and must be a positive integer' }, 400);
  }

  const limits = TIER_LIMITS[user.tier];
  if (plannedFileCount > limits.maxSiteFiles) {
    return c.json({
      error: `Too many files. Max ${limits.maxSiteFiles} files for ${user.tier} tier.`,
      maxFiles: limits.maxSiteFiles,
    }, 413);
  }

  if (payload.until !== undefined) {
    const dateExpiry = validateSiteDateExpiry(user.tier, payload.until, payload.days);
    if (!dateExpiry.ok) {
      return c.json(structuredError(dateExpiry.code, dateExpiry.error, dateExpiry.status), dateExpiry.status);
    }
  }

  if ((payload.slug || payload.days !== undefined) && !isPaidTier(user.tier)) {
    return c.json({
      error: `${payload.slug ? 'Custom vanish.sh slugs' : 'Custom TTL'} are only available on paid plans`,
    }, 403);
  }

  const prunableBytes = limits.versionsKept > 0
    ? await getPrunableVersionBytes(c.env.DB, target.id, limits.versionsKept)
    : 0;
  const quota = await ensureStorageAvailable(c.env, c.get('tier'), requestOrgId(c), totalBytes, {
    excludeSiteId: limits.versionsKept === 0 ? target.id : undefined,
    extraFreeBytes: prunableBytes,
  });
  if (!quota.ok) {
    return c.json(quota, 413);
  }

  const id = await generateAvailableSiteId(c.env, requestOrgId(c));
  const uploadToken = SITE_TOKEN_PREFIX + nanoid(32);
  const name = `${REPLACEMENT_NAME_PREFIX}${target.id}:${sanitizeSiteName(payload.name || target.name)}`;

  try {
    const inserted = await c.env.DB.prepare(`
      INSERT INTO sites (id, user_id, org_id, name, root_path, slug, upload_token, size_bytes, file_count, expected_file_count, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)
    `).bind(id, user.id, requestOrgId(c), name, rootPath, null, uploadToken, plannedFileCount, target.expires_at).run();
    if (inserted?.meta && inserted.meta.changes !== 1) {
      return c.json({
        error: 'The replacement draft identifier is reserved as a Vanish namespace',
        code: 'site_identifier_conflict',
      }, 409);
    }
  } catch (error) {
    if (isNamespaceClaimConflict(error)) {
      return c.json({
        error: 'The replacement draft identifier is reserved as a Vanish namespace',
        code: 'site_identifier_conflict',
      }, 409);
    }
    throw error;
  }

  await logProductEvent(c.env, {
    name: 'site_publish_started',
    userId: user.id,
    siteId: id,
    properties: {
      tier: user.tier,
      file_count: plannedFileCount,
      total_bytes: totalBytes,
      max_bytes: limits.maxTotalStorage,
      is_update: true,
      slug_requested: Boolean(payload.slug),
      custom_ttl_requested: payload.days !== undefined || payload.until !== undefined,
    },
  });

  return c.json({
    id,
    token: uploadToken,
    targetId: target.id,
    rootPath,
    fileCount: plannedFileCount,
    maxFiles: limits.maxSiteFiles,
    maxBytes: limits.maxTotalStorage,
    expires: target.expires_at,
  }, 201);
});

sites.put('/sites/:id/files', async (c) => {
  const site = await getSite(c.env, c.req.param('id'));
  if (!site) {
    return c.json({ error: 'Site not found' }, 404);
  }

  if (site.published_at) {
    return c.json({ error: 'Published sites cannot be modified' }, 409);
  }

  if (isExpired(site.expires_at)) {
    await deleteSiteAndVersions(c.env, site.id);
    return c.json({ error: 'This site has expired' }, 410);
  }

  const auth = authorizeSiteMutation(c, site);
  if (!auth.ok) {
    return c.json({ error: auth.error }, auth.status);
  }

  await touchSiteDraft(c.env, site.id);

  const rateLimit = await checkSiteMutationRateLimit(c, auth.tier, 'site-file', TIER_LIMITS[auth.tier].maxSiteFiles + TIER_LIMITS[auth.tier].rateLimit);
  if (!rateLimit.ok) {
    return c.json(rateLimit.body, 429);
  }

  const path = c.req.query('path') ? normalizeSitePath(c.req.query('path') || '') : null;
  if (!path) {
    return c.json({ error: 'path query parameter is required and must be a relative file path' }, 400);
  }
  if (path === '.vanish' || path.startsWith('.vanish/')) {
    return c.json({ error: 'The .vanish path is reserved for access control' }, 400);
  }

  const ext = getExtension(path);
  if (ext && BLOCKED_EXTENSIONS.has(ext)) {
    return c.json({ error: `File type ${ext} is not allowed in sites` }, 400);
  }

  const limits = TIER_LIMITS[auth.tier];
  const requestBody = getSizedRequestBody(c.req.raw, limits.maxSiteSize);
  if (!requestBody.ok && requestBody.reason === 'length_required') {
    return c.json({ error: 'Content-Length header is required for site file uploads' }, 411);
  }
  if (!requestBody.ok && requestBody.reason === 'invalid_length') {
    return c.json({ error: 'Content-Length header must be a valid non-negative integer' }, 400);
  }
  if (!requestBody.ok && requestBody.reason === 'empty') {
    return c.json({ error: 'Empty file' }, 400);
  }
  if (!requestBody.ok) {
    return c.json({
      error: `Site too large. Max ${limits.maxSiteSize} bytes for ${auth.tier} tier.`,
      maxTotalBytes: limits.maxSiteSize,
    }, 413);
  }
  const { body, size } = requestBody;
  await touchSiteDraft(c.env, site.id);

  const existingFile = await c.env.DB.prepare(`
    SELECT size_bytes, r2_key FROM site_files WHERE site_id = ? AND path = ?
  `).bind(site.id, path).first<{ size_bytes: number; r2_key: string }>();

  if (!existingFile && site.file_count >= site.expected_file_count) {
    return c.json({
      error: `Too many files. This site was created for ${site.expected_file_count} files.`,
      maxFiles: site.expected_file_count,
    }, 413);
  }

  const replacementTargetId = getReplacementTargetId(site);
  const nextSiteSize = site.size_bytes - (existingFile?.size_bytes || 0) + size;
  const prunableBytes = replacementTargetId && limits.versionsKept > 0
    ? await getPrunableVersionBytes(c.env.DB, replacementTargetId, limits.versionsKept)
    : 0;
  const quota = await ensureStorageAvailable(c.env, auth.tier, auth.orgId, nextSiteSize, {
    excludeSiteIds: [site.id, ...(replacementTargetId && limits.versionsKept === 0 ? [replacementTargetId] : [])],
    extraFreeBytes: prunableBytes,
  });
  if (!quota.ok) {
    return c.json(quota, 413);
  }

  const contentType = c.req.header('Content-Type') === 'application/octet-stream'
    ? guessContentType(path)
    : c.req.header('Content-Type') || guessContentType(path);
  const r2Key = `sites/${site.id}/objects/${nanoid(24)}`;

  await c.env.BUCKET.put(r2Key, body, {
    httpMetadata: { contentType },
    customMetadata: {
      siteId: site.id,
      path,
      uploadedBy: auth.userId || 'anonymous',
    },
  });

  try {
    await c.env.DB.batch([
      c.env.DB.prepare(`
        INSERT OR IGNORE INTO pending_r2_deletions (r2_key)
        SELECT site_files.r2_key
        FROM site_files
        WHERE site_files.site_id = ?
          AND site_files.path = ?
          AND EXISTS (
            SELECT 1 FROM sites WHERE id = ? AND deleted_at IS NULL AND published_at IS NULL
          )
      `).bind(site.id, path, site.id),
      c.env.DB.prepare(`
        INSERT OR REPLACE INTO site_files (site_id, path, content_type, size_bytes, r2_key)
        SELECT ?, ?, ?, ?, ?
        WHERE EXISTS (
          SELECT 1 FROM sites WHERE id = ? AND deleted_at IS NULL AND published_at IS NULL
        )
      `).bind(site.id, path, contentType, size, r2Key, site.id),
      c.env.DB.prepare(`
        UPDATE sites
        SET size_bytes = (
          SELECT COALESCE(SUM(size_bytes), 0) FROM site_files WHERE site_id = ?
        ),
        file_count = (
          SELECT COUNT(*) FROM site_files WHERE site_id = ?
        ),
        last_activity_at = datetime('now')
        WHERE id = ? AND deleted_at IS NULL AND published_at IS NULL
      `).bind(site.id, site.id, site.id),
    ]);
  } catch (err) {
    await queueAndDeleteR2Object(c.env, r2Key);
    throw err;
  }

  const committedFile = await c.env.DB.prepare(`
    SELECT r2_key FROM site_files WHERE site_id = ? AND path = ?
  `).bind(site.id, path).first<{ r2_key: string }>();
  if (committedFile?.r2_key !== r2Key) {
    await queueAndDeleteR2Object(c.env, r2Key);
    const currentSite = await getSite(c.env, site.id);
    return currentSite
      ? c.json({ error: 'This site draft was published before the upload completed' }, 409)
      : c.json({ error: 'This site draft is no longer available' }, 410);
  }

  if (existingFile?.r2_key && existingFile.r2_key !== r2Key) {
    await deletePendingR2Objects(c.env, [existingFile.r2_key]);
  }

  return c.json({
    ok: true,
    path,
    size,
    contentType,
  });
});

sites.post('/sites/:id/publish', async (c) => {
  const site = await getSite(c.env, c.req.param('id'));
  if (!site) {
    return c.json({ error: 'Site not found' }, 404);
  }

  if (isExpired(site.expires_at)) {
    await deleteSiteAndVersions(c.env, site.id);
    return c.json({ error: 'This site has expired' }, 410);
  }

  const auth = authorizeSiteMutation(c, site);
  if (!auth.ok) {
    return c.json({ error: auth.error }, auth.status);
  }

  await touchSiteDraft(c.env, site.id);

  const rateLimit = await checkSiteMutationRateLimit(c, auth.tier, 'site-publish', TIER_LIMITS[auth.tier].rateLimit);
  if (!rateLimit.ok) {
    return c.json(rateLimit.body, 429);
  }

  const payload = c.req.header('Content-Type')?.includes('application/json')
    ? await readJson<PublishSiteRequest>(c.req.raw)
    : {};
  if (!payload) {
    return c.json({ error: 'Invalid JSON body', code: 'invalid_json' }, 400);
  }

  const root = await findSiteFile(c.env.DB, site.id, site.root_path);

  if (!root) {
    return c.json({ error: `Root file not uploaded: ${site.root_path}` }, 400);
  }

  const freshSite = await getSite(c.env, site.id);
  if (!freshSite || freshSite.file_count === 0) {
    return c.json({ error: 'No site files uploaded' }, 400);
  }
  if (freshSite.file_count !== freshSite.expected_file_count) {
    return c.json({
      error: `Site is incomplete. Uploaded ${freshSite.file_count} of ${freshSite.expected_file_count} declared files.`,
    }, 400);
  }

  const quota = await ensureStorageAvailable(c.env, auth.tier, auth.orgId, freshSite.size_bytes, {
    excludeSiteId: site.id,
  });
  if (!quota.ok) {
    return c.json(quota, 413);
  }

  const validatedLabel = validateVersionLabel(payload.label);
  if (!validatedLabel.ok) {
    return c.json(structuredError(validatedLabel.code, validatedLabel.error, validatedLabel.status), validatedLabel.status);
  }

  let settingsPatch: SiteSettingsInput | null = null;
  if (payload.settings !== undefined) {
    const validatedSettings = validateSettingsInput(payload.settings, { tier: auth.tier });
    if (!validatedSettings.ok) {
      return c.json(structuredError(validatedSettings.code, validatedSettings.error, validatedSettings.status), validatedSettings.status);
    }
    settingsPatch = validatedSettings.value;
  }

  const routing = await prepareSiteRoutingPublish(c.env.DB, freshSite, site.id, settingsPatch ?? {});
  if (!routing.ok) {
    return c.json(structuredError(routing.code, routing.error, 400), 400);
  }

  const preparedAccess = await preparePublishedSiteAccess(c.env, site.id, auth.userId ? auth.tier : null, payload.access);
  if (!preparedAccess.ok) {
    return c.json({ error: preparedAccess.error, code: preparedAccess.code }, preparedAccess.status);
  }

  const publishedAt = freshSite.published_at || new Date().toISOString();
  const versionsKept = TIER_LIMITS[auth.tier].versionsKept;
  const versionSnapshot = versionsKept > 0 && !freshSite.published_at
    ? buildSnapshotSiteVersionStatements(c.env.DB, {
        siteId: site.id,
        rootPath: freshSite.root_path,
        sizeBytes: freshSite.size_bytes,
        fileCount: freshSite.file_count,
        createdAt: publishedAt,
        createdBy: auth.userId,
        label: validatedLabel.value,
        initialOnly: true,
      })
    : null;
  const expiry = expiryFromSettings(settingsPatch);
  const publishStatements = [
    ...routing.statements,
    c.env.DB.prepare(`
      UPDATE sites
      SET published_at = ?, upload_token = NULL, expires_at = CASE WHEN ? THEN ? ELSE expires_at END
      WHERE id = ?
    `).bind(publishedAt, Number(expiry !== undefined), expiry ?? null, site.id),
  ];
  if (versionSnapshot) publishStatements.push(...versionSnapshot.statements);
  if (preparedAccess.statement) publishStatements.push(preparedAccess.statement);
  try {
    await c.env.DB.batch(publishStatements);
  } catch (error) {
    if (isSiteRewriteConflict(error)) {
      return c.json(structuredError('site_rewrites_changed', 'Site routing changed during publish. Retry publish.', 409, { retryable: true }), 409);
    }
    throw error;
  }
  const accessResponse = await publishedAccessResponse(c.env, preparedAccess.response);
  const settings = await getSiteSettings(c.env.DB, site.id);
  const createdVersion = versionSnapshot
    ? await getSiteVersionById(c.env.DB, versionSnapshot.versionId)
    : null;

  await logSitePublished(c, freshSite, auth, false);

  const identifier = freshSite.slug || freshSite.id;
  return c.json({
    ok: true,
    id: freshSite.id,
    url: buildSiteUrl(c.env.BASE_URL, identifier),
    rootPath: freshSite.root_path,
    size: freshSite.size_bytes,
    fileCount: freshSite.file_count,
    expectedFileCount: freshSite.expected_file_count,
    expires: expiry === undefined ? (await getSite(c.env, site.id))?.expires_at ?? null : expiry,
    settings,
    ...(createdVersion ? { version: serializeSiteVersion(createdVersion, createdVersion.number) } : {}),
    ...(accessResponse ? { access: accessResponse } : {}),
  });
});

sites.post('/sites/:id/replacements/:draftId/publish', async (c) => {
  const user = c.get('user');
  if (!user) {
    return c.json({ error: 'Authentication required' }, 401);
  }

  const target = await getSiteByIdentifier(c.env, c.req.param('id'));
  if (!target) {
    return c.json({ error: 'Site not found' }, 404);
  }
  if (!orgOwnsResource(c.get('org'), target)) {
    return c.json({ error: 'Site not found' }, 404);
  }
  if (isExpired(target.expires_at)) {
    await deleteSiteAndVersions(c.env, target.id);
    return c.json({ error: 'This site has expired' }, 410);
  }

  const draft = await getSite(c.env, c.req.param('draftId'));
  if (!draft || !orgOwnsResource(c.get('org'), draft) || getReplacementTargetId(draft) !== target.id) {
    return c.json({ error: 'Replacement draft not found' }, 404);
  }

  await touchSiteDraft(c.env, draft.id);
  if (draft.published_at) {
    return c.json({ error: 'Replacement draft has already been published' }, 409);
  }
  if (c.req.header('X-Site-Token') !== draft.upload_token) {
    return c.json({ error: 'Site token required' }, 401);
  }

  const payload = await readJson<PublishReplacementRequest>(c.req.raw);
  if (!payload) {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  const root = await findSiteFile(c.env.DB, draft.id, draft.root_path);
  if (!root) {
    return c.json({ error: `Root file not uploaded: ${draft.root_path}` }, 400);
  }

  const freshDraft = await getSite(c.env, draft.id);
  if (!freshDraft || freshDraft.file_count === 0) {
    return c.json({ error: 'No site files uploaded' }, 400);
  }
  if (freshDraft.file_count !== freshDraft.expected_file_count) {
    return c.json({
      error: `Site is incomplete. Uploaded ${freshDraft.file_count} of ${freshDraft.expected_file_count} declared files.`,
    }, 400);
  }

  const patch = await validateSiteConfigPatch(c, target, {
    slug: payload.slug,
    days: payload.days,
    until: payload.until,
  });
  if (!patch.ok) {
    return c.json({ error: patch.error, code: patch.code }, patch.status);
  }

  const validatedLabel = validateVersionLabel(payload.label);
  if (!validatedLabel.ok) {
    return c.json(structuredError(validatedLabel.code, validatedLabel.error, validatedLabel.status), validatedLabel.status);
  }

  const tier = c.get('tier');
  const versionsKept = TIER_LIMITS[tier].versionsKept;
  const prunableBytes = versionsKept > 0
    ? await getPrunableVersionBytes(c.env.DB, target.id, versionsKept)
    : 0;
  const quota = await ensureStorageAvailable(c.env, tier, requestOrgId(c), freshDraft.size_bytes, {
    excludeSiteIds: versionsKept === 0 ? [target.id, freshDraft.id] : [freshDraft.id],
    extraFreeBytes: prunableBytes,
  });
  if (!quota.ok) {
    return c.json(quota, 413);
  }

  let settingsPatch: SiteSettingsInput | null = null;
  if (payload.settings !== undefined) {
    const validatedSettings = validateSettingsInput(payload.settings, { tier: user.tier });
    if (!validatedSettings.ok) {
      return c.json(structuredError(validatedSettings.code, validatedSettings.error, validatedSettings.status), validatedSettings.status);
    }
    settingsPatch = validatedSettings.value;
  }

  if (patch.keepUntil !== undefined) {
    settingsPatch = { ...settingsPatch, keepUntil: patch.keepUntil };
  }

  const routing = await prepareSiteRoutingPublish(c.env.DB, freshDraft, target.id, settingsPatch ?? {});
  if (!routing.ok) {
    return c.json(structuredError(routing.code, routing.error, 400), 400);
  }

  const preparedAccess = await preparePublishedSiteAccess(c.env, target.id, user.tier, payload.access);
  if (!preparedAccess.ok) {
    return c.json({ error: preparedAccess.error, code: preparedAccess.code }, preparedAccess.status);
  }

  const settingsExpiry = expiryFromSettings(settingsPatch);
  const expiry = settingsExpiry === undefined ? patch.expiresAt : settingsExpiry;
  const oldFiles = versionsKept === 0 ? await listSiteObjectKeys(c.env, target.id) : [];
  const existingVersionCount = versionsKept > 0 ? await countSiteVersions(c.env.DB, target.id) : 0;
  const prunableCandidates = versionsKept > 0
    ? await listPrunableVersionObjectKeys(c.env.DB, target.id, Math.max(0, versionsKept - 1))
    : [];
  const publishedAt = new Date().toISOString();
  const versionSnapshot = versionsKept > 0
    ? buildSnapshotSiteVersionStatements(c.env.DB, {
        siteId: target.id,
        rootPath: freshDraft.root_path,
        sizeBytes: freshDraft.size_bytes,
        fileCount: freshDraft.file_count,
        createdAt: publishedAt,
        createdBy: user.id,
        label: validatedLabel.value,
      })
    : null;

  const newSlug = patch.slug === target.slug ? undefined : patch.slug;
  const replacementStatements: D1PreparedStatement[] = [];
  if (newSlug) {
    // First-statement transaction guard: aborts the ENTIRE batch before any
    // routing/file/version/draft/access change commits if a collection claimed patch.slug.
    replacementStatements.push(buildAssertSlugAvailableForSiteStatement(c.env.DB, {
      slug: newSlug,
      actorOrgId: requestOrgId(c),
      actorUserId: siteSlugActorId(c),
      excludeSiteId: target.id,
    }));
  }
  replacementStatements.push(...routing.statements);
  if (versionsKept === 0) {
    replacementStatements.push(
      c.env.DB.prepare(`
        INSERT OR IGNORE INTO pending_r2_deletions (r2_key)
        SELECT r2_key FROM site_files WHERE site_id = ?
      `).bind(target.id),
    );
  } else if (existingVersionCount === 0) {
    replacementStatements.push(...buildLegacyBackfillVersionStatements(c.env.DB, target));
  }

  replacementStatements.push(
    c.env.DB.prepare(`
      INSERT OR REPLACE INTO site_files (site_id, path, content_type, size_bytes, r2_key, created_at)
      SELECT ?, path, content_type, size_bytes, r2_key, created_at
      FROM site_files
      WHERE site_id = ?
    `).bind(target.id, freshDraft.id),
    c.env.DB.prepare(`
      UPDATE sites
      SET name = ?, root_path = ?, slug = COALESCE(?, slug), size_bytes = ?, file_count = ?, expected_file_count = ?,
          expires_at = CASE WHEN ? THEN ? ELSE expires_at END, upload_token = NULL
      WHERE id = ?
    `).bind(
      stripReplacementName(freshDraft.name),
      freshDraft.root_path,
      newSlug ?? null,
      freshDraft.size_bytes,
      freshDraft.file_count,
      freshDraft.expected_file_count,
      Number(expiry !== undefined),
      expiry ?? null,
      target.id,
    ),
    c.env.DB.prepare(`
      DELETE FROM site_files
      WHERE site_id = ?
        AND path NOT IN (
          SELECT path FROM site_files WHERE site_id = ?
        )
    `).bind(target.id, freshDraft.id),
    c.env.DB.prepare('DELETE FROM site_files WHERE site_id = ?').bind(freshDraft.id),
    c.env.DB.prepare(`
      UPDATE sites
      SET upload_token = NULL, size_bytes = 0, file_count = 0, deleted_at = datetime('now')
      WHERE id = ?
    `).bind(freshDraft.id),
  );
  if (versionSnapshot) {
    replacementStatements.push(...versionSnapshot.statements);
    replacementStatements.push(...buildPruneSiteVersionsStatements(c.env.DB, target.id, versionsKept));
  }
  if (preparedAccess.statement) replacementStatements.push(preparedAccess.statement);
  if (newSlug) replacementStatements.push(markCustomSiteSlug(c.env.DB, target.id));
  if (payload.days !== undefined && settingsPatch?.keepUntil === undefined) {
    replacementStatements.push(preserveRelativeKeepUntil(c.env.DB, target.id));
  }
  try {
    // Slug, expiry and access changes must not be undone by a cached resolution
    // elsewhere; new content reaches other isolates within the cache TTL.
    if (newSlug || preparedAccess.statement || expiry !== undefined) await revokeCachedSite(c.env, target.id);
    else forgetSiteId(target.id);
    await c.env.DB.batch(replacementStatements);
  } catch (error) {
    if (patch.slug && isSlugTombstoneConflictError(error)) return c.json(slugTombstoneError(patch.slug), 409);
    if (isSlugClaimConflictError(error)) {
      return c.json(structuredError('slug_already_taken', `Slug "${patch.slug}" is already taken`, 409), 409);
    }
    if (isSiteRewriteConflict(error)) {
      return c.json(structuredError('site_rewrites_changed', 'Site routing changed during publish. Retry publish.', 409, { retryable: true }), 409);
    }
    if (isNamespaceClaimConflict(error)) {
      return c.json(structuredError('slug_already_taken', `Slug "${patch.slug}" is reserved as a Vanish namespace`, 409), 409);
    }
    if (isSiteSlugClaimConflict(error)) {
      return c.json(structuredError('slug_already_taken', `Slug "${patch.slug}" is already taken`, 409), 409);
    }
    throw error;
  }
  const accessResponse = await publishedAccessResponse(c.env, preparedAccess.response);
  const settings = await getSiteSettings(c.env.DB, target.id);
  const createdVersion = versionSnapshot
    ? await getSiteVersionById(c.env.DB, versionSnapshot.versionId)
    : null;

  if (versionsKept === 0) {
    await deletePendingR2Objects(c.env, oldFiles);
  } else {
    await drainPendingR2Candidates(c.env, prunableCandidates);
  }

  const updated = await getSite(c.env, target.id);
  await logSitePublished(c, updated || target, { tier: user.tier, userId: user.id }, true);
  const identifier = updated?.slug || target.id;
  return c.json({
    ok: true,
    id: target.id,
    url: buildSiteUrl(c.env.BASE_URL, identifier),
    rootPath: updated?.root_path || freshDraft.root_path,
    size: updated?.size_bytes || freshDraft.size_bytes,
    fileCount: updated?.file_count || freshDraft.file_count,
    expectedFileCount: updated?.expected_file_count || freshDraft.expected_file_count,
    expires: updated?.expires_at ?? null,
    settings,
    ...(createdVersion ? { version: serializeSiteVersion(createdVersion, createdVersion.number) } : {}),
    ...(accessResponse ? { access: accessResponse } : {}),
  });
});

sites.get('/sites', async (c) => {
  const user = c.get('user');
  if (!user) {
    return c.json({ error: 'Authentication required' }, 401);
  }

  const limit = parseBoundedInteger(c.req.query('limit'), 50, 1, 100);
  const offset = parseBoundedInteger(c.req.query('offset'), 0, 0, Number.MAX_SAFE_INTEGER);
  const activeOnly = c.req.query('active') !== 'false';
  const expiryWindow = expiringWindow(c.req.query('expiring'));
  if (!expiryWindow) {
    return c.json(structuredError('invalid_expiring', 'expiring must be a positive integer', 400), 400);
  }

  let query = `
    SELECT s.id, s.user_id, s.org_id, s.name, s.root_path, s.slug, s.upload_token, s.size_bytes,
           s.file_count, s.expected_file_count, s.expires_at, s.published_at, s.created_at,
           s.last_activity_at, s.deleted_at,
           COALESCE((SELECT SUM(v.visits) FROM site_visits v
                     WHERE v.site_id = s.id AND v.day >= ? AND s.deleted_at IS NULL), 0) AS visit_total,
           (SELECT m.last_visit_at FROM site_visit_marks m
            WHERE m.site_id = s.id AND s.deleted_at IS NULL) AS visit_last_at,
           COALESCE((SELECT sa.mode FROM site_access sa WHERE sa.site_id = s.id), 'link') AS access_mode
    FROM sites s
    WHERE s.org_id = ?
  `;
  if (activeOnly) {
    query += ` AND s.deleted_at IS NULL AND (s.expires_at IS NULL OR datetime(s.expires_at) > datetime('now'))`;
  }
  if (expiryWindow.length) {
    query += ` AND s.deleted_at IS NULL AND s.published_at IS NOT NULL
      AND julianday(s.expires_at) > julianday(?) AND julianday(s.expires_at) <= julianday(?)`;
  }
  query += ` ORDER BY s.created_at DESC, s.id LIMIT ? OFFSET ?`;

  const since = utcDay(visitDayLimit(c.get('tier')) - 1);
  const result = await c.env.DB.prepare(query).bind(since, requestOrgId(c), ...expiryWindow, limit, offset)
    .all<Site & { visit_total: number; visit_last_at: string | null }>();
  const rows = result.results || [];
  const settingsMap = await getSiteSettingsMap(c.env.DB, rows.map(site => site.id));
  const listedSites = rows.map(site => ({
    ...siteToJson(c.env.BASE_URL)({ ...site, settings: settingsMap.get(site.id) ?? defaultSiteSettings() }),
    visits: { total: site.visit_total, lastVisitAt: site.visit_last_at },
  }));

  return c.json({ sites: listedSites, limit, offset });
});

sites.get('/sites/channels/:channel', async (c) => {
  const user = c.get('user');
  if (!user) {
    return c.json(structuredError('auth_required', 'Authentication required', 401, { hint: 'Run: vanish login' }), 401);
  }

  const channel = normalizeChannel(c.req.param('channel'));
  if (!channel) {
    return c.json(structuredError('invalid_channel', 'Invalid channel', 400), 400);
  }

  const orgId = requestOrgId(c);
  const site = orgId ? await getSiteByChannel(c.env, orgId, channel) : null;
  if (!site) {
    return c.json(structuredError('channel_not_found', 'Channel not found', 404), 404);
  }

  const settings = await getSiteSettings(c.env.DB, site.id);
  return c.json({ channel, site: siteToJson(c.env.BASE_URL)({ ...site, settings }) });
});

sites.get('/sites/:id/files', async (c) => {
  const user = c.get('user');
  if (!user) {
    return c.json({ error: 'Authentication required' }, 401);
  }

  const site = await getSiteByIdentifier(c.env, c.req.param('id'));
  if (!site) {
    return c.json({ error: 'Site not found' }, 404);
  }
  if (!orgOwnsResource(c.get('org'), site)) {
    return c.json({ error: 'Site not found' }, 404);
  }

  const result = await c.env.DB.prepare(`
    SELECT path, content_type, size_bytes, created_at
    FROM site_files
    WHERE site_id = ?
    ORDER BY path ASC
  `).bind(site.id).all<{ path: string; content_type: string | null; size_bytes: number; created_at: string }>();

  const settings = await getSiteSettings(c.env.DB, site.id);
  return c.json({
    site: siteToJson(c.env.BASE_URL)({ ...site, settings }),
    files: result.results || [],
  });
});

sites.get('/sites/:id/health', (c) => siteHealthResponse(c, c.req.param('id')));

sites.get('/sites/:id', async (c) => {
  const user = c.get('user');
  if (!user) {
    return c.json({ error: 'Authentication required' }, 401);
  }

  const site = await getSiteByIdentifier(c.env, c.req.param('id'));
  if (!site) {
    return c.json({ error: 'Site not found' }, 404);
  }
  if (!orgOwnsResource(c.get('org'), site)) {
    return c.json({ error: 'Site not found' }, 404);
  }

  const [settings, versionsBytes] = await Promise.all([
    getSiteSettings(c.env.DB, site.id),
    getSiteVersionsBytes(c.env.DB, site.id),
  ]);
  return c.json({
    ...siteToJson(c.env.BASE_URL)({ ...site, settings }),
    versionsBytes,
  });
});

sites.delete('/sites/:id', async (c) => {
  const user = c.get('user');
  const site = await getSiteByIdentifier(c.env, c.req.param('id'));
  if (!site) {
    return c.json({ error: 'Site not found' }, 404);
  }

  const token = c.req.header('X-Site-Token');
  const tokenCanDeleteDraft = !site.published_at && site.upload_token && token === site.upload_token;

  if (site.user_id && !user && !tokenCanDeleteDraft) {
    return c.json({ error: 'Authentication required' }, 401);
  }

  if (!orgOwnsResource(c.get('org'), site) && !tokenCanDeleteDraft) {
    return site.user_id
      ? c.json({ error: 'Site not found' }, 404)
      : c.json({ error: 'Not authorized' }, 403);
  }

  await deleteSiteAndVersions(c.env, site.id);
  if (site.org_id) await retireSiteChannel(c.env.DB, site.id);

  return c.json({ ok: true });
});

sites.get('/s/:sitePath{.+}', async (c, next) => {
  if (!supportsPathSiteUrls(c.env.BASE_URL)) {
    return c.json({ error: 'Not found' }, 404);
  }

  const pathname = new URL(c.req.url).pathname;
  const [identifier, ...pathParts] = pathname.slice('/s/'.length).split('/');
  const response = await serveSiteIfFound(
    c,
    decodeSiteUrlPath(identifier) ?? identifier,
    pathParts.length > 0 ? '/' + pathParts.join('/') : '/',
    pathname,
  );
  if (!response) {
    return next();
  }
  return response;
});

function authorizeSiteMutation(
  c: AppContext,
  site: Site,
): { ok: true; tier: Tier; userId: string | null; orgId: string | null } | { ok: false; error: string; status: 401 | 404 } {
  const user = c.get('user');
  const org = c.get('org');

  if (site.user_id) {
    if (!user || !org) {
      return { ok: false, error: 'Authentication required', status: 401 };
    }
    if (!orgOwnsResource(org, site)) {
      return { ok: false, error: 'Site not found', status: 404 };
    }
    return { ok: true, tier: c.get('tier'), userId: user.id, orgId: org.id };
  }

  const token = c.req.header('X-Site-Token');
  if (!site.upload_token || token !== site.upload_token) {
    return { ok: false, error: 'Site token required', status: 401 };
  }

  return { ok: true, tier: 'anonymous', userId: null, orgId: null };
}

async function checkSiteMutationRateLimit(
  c: AppContext,
  tier: Tier,
  action: string,
  limit: number,
): Promise<{ ok: true } | { ok: false; body: { error: string; limit: number; window: string; tier: Tier } }> {
  const identifier = getRateLimitIdentifier(
    c.get('org'),
    c.req.header('CF-Connecting-IP') || null,
    c.req.header('X-Forwarded-For') || null,
  );

  const result = await c.env.DB.prepare(`
    SELECT COUNT(*) as count FROM rate_limits
    WHERE identifier = ? AND action = ? AND created_at > datetime('now', '-1 hour')
  `).bind(identifier, action).first<{ count: number }>();

  const count = result?.count ?? 0;
  if (count >= limit) {
    return {
      ok: false,
      body: {
        error: 'Rate limit exceeded',
        limit,
        window: '1 hour',
        tier,
      },
    };
  }

  await c.env.DB.prepare(`
    INSERT INTO rate_limits (identifier, action) VALUES (?, ?)
  `).bind(identifier, action).run();

  c.header('X-RateLimit-Limit', String(limit));
  c.header('X-RateLimit-Remaining', String(limit - count - 1));
  return { ok: true };
}

async function logSitePublished(
  c: AppContext,
  site: Site,
  auth: { tier: Tier; userId: string | null },
  isUpdate: boolean,
): Promise<void> {
  await logProductEvent(c.env, {
    name: 'site_publish_succeeded',
    userId: auth.userId,
    siteId: site.id,
    properties: {
      tier: auth.tier,
      file_count: site.file_count,
      total_bytes: site.size_bytes,
      is_update: isUpdate,
    },
  });

  if (isUpdate) {
    await logProductEvent(c.env, {
      name: 'site_update_used',
      userId: auth.userId,
      siteId: site.id,
      properties: {
        tier: auth.tier,
      },
    });
    return;
  }

  if (!auth.userId || !productEventsEnabled(c.env)) {
    return;
  }

  const count = await c.env.DB.prepare(`
    SELECT COUNT(*) as count
    FROM sites
    WHERE user_id = ?
      AND deleted_at IS NULL
      AND published_at IS NOT NULL
  `).bind(auth.userId).first<{ count: number }>();

  if ((count?.count || 0) > 1) {
    await logProductEvent(c.env, {
      name: 'site_repeat_publish',
      userId: auth.userId,
      siteId: site.id,
      properties: {
        tier: auth.tier,
      },
    });
  }
}

async function validateSiteConfigPatch(
  c: AppContext,
  site: Site,
  payload: PatchSiteRequest,
): Promise<
  | { ok: true; rootPath?: string; slug?: string; expiresAt?: string | null; keepUntil?: string }
  | { ok: false; error: string; code?: string; status: 400 | 403 | 409 }
> {
  const user = c.get('user');
  if (!user) {
    return { ok: false, error: 'Authentication required', status: 403 };
  }

  let rootPath: string | undefined;
  if (payload.rootPath !== undefined) {
    const normalizedRootPath = normalizeSiteRootPath(payload.rootPath);
    if (!normalizedRootPath) {
      return { ok: false, error: 'rootPath must be a relative file path inside the site folder', status: 400 };
    }

    const root = await c.env.DB.prepare(`
      SELECT path FROM site_files WHERE site_id = ? AND path = ?
    `).bind(site.id, normalizedRootPath).first<{ path: string }>();
    if (!root) {
      return { ok: false, error: `Root file not found: ${normalizedRootPath}`, status: 400 };
    }
    rootPath = normalizedRootPath;
  }

  let slug: string | undefined;
  if (payload.slug !== undefined) {
    if (!isPaidTier(user.tier)) {
      return { ok: false, error: 'Custom vanish.sh slugs are only available on paid plans', status: 403 };
    }

    const requestedSlug = payload.slug.trim().toLowerCase();
    if (site.slug && requestedSlug === site.slug) {
      // Keeping the site's own current slug (including legacy sites whose slug is
      // now in RESERVED_SITE_SLUGS) is not a new slug claim.
      slug = site.slug;
    } else {
      const availability = await checkSlugAvailability(c.env, payload.slug, {
        excludeSiteId: site.id,
        actorOrgId: requestOrgId(c),
        actorUserId: siteSlugActorId(c),
      });
      if (!availability.available) {
        if (availability.reason === 'invalid' || availability.reason === 'reserved') {
          return {
            ok: false,
            error: 'Invalid slug. Use 1-63 lowercase letters, numbers, or hyphens, and avoid reserved names.',
            status: 400,
          };
        }
        if (availability.reason === 'tombstone' && availability.slug) {
          return { ok: false, ...slugTombstoneError(availability.slug), status: 409 };
        }
        return { ok: false, error: `Slug "${availability.slug}" is already taken`, status: 409 };
      }
      slug = availability.slug;
    }
  }

  const retention = validateRetentionPatch(user.tier, payload);
  return retention.ok ? { ...retention, rootPath, slug } : retention;
}

async function generateAvailableSiteId(env: Env, actorOrgId: string | null): Promise<string> {
  for (let attempt = 0; attempt < 15; attempt++) {
    const candidate = SITE_ID();
    const availability = await checkSlugAvailability(env, candidate, { actorOrgId });
    if (availability.available) {
      return candidate;
    }
  }
  return SITE_ID();
}

async function generateReadableSlug(env: Env, actorOrgId: string | null): Promise<string> {
  for (let attempt = 0; attempt < 25; attempt++) {
    const adjective = SLUG_ADJECTIVES[Math.floor(Math.random() * SLUG_ADJECTIVES.length)];
    const noun = SLUG_NOUNS[Math.floor(Math.random() * SLUG_NOUNS.length)];
    const slug = `${adjective}-${noun}-${SLUG_SUFFIX()}`;
    if (validateSlugLabel(slug).ok) {
      const availability = await checkSlugAvailability(env, slug, { actorOrgId });
      if (availability.available) {
        return availability.slug;
      }
    }
  }

  return `site-${await generateAvailableSiteId(env, actorOrgId)}`;
}

function normalizeChannel(input: string): string | null {
  const channel = input.trim().toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9._-]{0,78}[a-z0-9])?$/.test(channel)) {
    return null;
  }

  return channel;
}

export async function getSiteByChannel(env: Env, orgId: string, channel: string): Promise<Site | null> {
  return env.DB.prepare(`
    SELECT s.id, s.user_id, s.org_id, s.name, s.root_path, s.slug, s.upload_token, s.size_bytes,
           s.file_count, s.expected_file_count, s.expires_at, s.published_at, s.created_at,
           s.last_activity_at, s.deleted_at
    FROM site_channels sc
    JOIN sites s ON s.id = sc.site_id
    WHERE sc.org_id = ?
      AND sc.channel = ?
      AND s.deleted_at IS NULL
      AND (s.expires_at IS NULL OR datetime(s.expires_at) > datetime('now'))
    LIMIT 1
  `).bind(orgId, channel).first<Site>();
}

async function getSiteBySlug(env: Env, slug: string): Promise<Site | null> {
  return env.DB.prepare(`
    SELECT id, user_id, org_id, name, root_path, slug, upload_token, size_bytes, file_count, expected_file_count,
           expires_at, published_at, created_at, last_activity_at, deleted_at
    FROM sites
    WHERE slug = ? AND deleted_at IS NULL
    LIMIT 1
  `).bind(slug).first<Site>();
}

async function getSiteIdentifierConflict(env: Env, identifier: string): Promise<Site | null> {
  const idMatch = await getSite(env, identifier);
  if (idMatch) {
    return idMatch;
  }

  return getSiteBySlug(env, identifier);
}

export async function getSiteByIdentifier(env: Env, identifier: string): Promise<Site | null> {
  return getSiteIdentifierConflict(env, identifier);
}

async function listSiteObjectKeys(env: Env, siteId: string): Promise<string[]> {
  const keys: string[] = [];
  let after = '';

  while (true) {
    const files = await env.DB.prepare(`
      SELECT r2_key
      FROM site_files
      WHERE site_id = ? AND r2_key > ?
      ORDER BY r2_key
      LIMIT ?
    `).bind(siteId, after, 500).all<{ r2_key: string }>();
    const page = files.results || [];
    keys.push(...page.map(file => file.r2_key));
    if (page.length < 500) {
      return keys;
    }
    after = page[page.length - 1].r2_key;
  }
}

async function touchSiteDraft(env: Env, siteId: string): Promise<void> {
  await env.DB.prepare(`
    UPDATE sites
    SET last_activity_at = datetime('now')
    WHERE id = ? AND deleted_at IS NULL AND published_at IS NULL
  `).bind(siteId).run();
}

async function deletePendingR2Objects(env: Env, keys: string[]): Promise<void> {
  for (let offset = 0; offset < keys.length; offset += 100) {
    const chunk = keys.slice(offset, offset + 100);
    try {
      await env.BUCKET.delete(chunk);
      await env.DB.batch(chunk.map(key =>
        env.DB.prepare('DELETE FROM pending_r2_deletions WHERE r2_key = ?').bind(key)
      ));
    } catch (err) {
      console.error(`Failed to delete ${chunk.length} pending R2 object(s):`, err);
    }
  }
}

async function queueAndDeleteR2Object(env: Env, key: string): Promise<void> {
  try {
    await env.DB.prepare(`
      INSERT OR IGNORE INTO pending_r2_deletions (r2_key) VALUES (?)
    `).bind(key).run();
  } catch (queueError) {
    try {
      await env.BUCKET.delete(key);
    } catch (deleteError) {
      console.error('Failed to queue or delete an uncommitted R2 object:', queueError, deleteError);
    }
    return;
  }

  await deletePendingR2Objects(env, [key]);
}

function getReplacementTargetId(site: Site): string | null {
  if (!site.name.startsWith(REPLACEMENT_NAME_PREFIX)) {
    return null;
  }

  const rest = site.name.slice(REPLACEMENT_NAME_PREFIX.length);
  const separator = rest.indexOf(':');
  return separator === -1 ? null : rest.slice(0, separator);
}

function stripReplacementName(name: string): string {
  if (!name.startsWith(REPLACEMENT_NAME_PREFIX)) {
    return name;
  }

  const rest = name.slice(REPLACEMENT_NAME_PREFIX.length);
  const separator = rest.indexOf(':');
  return separator === -1 ? 'site' : sanitizeSiteName(rest.slice(separator + 1));
}

function siteToJson(baseUrl: string) {
  return (site: Site & { settings?: SiteSettings }) => {
    const identifier = site.slug || site.id;
    return {
      id: site.id,
      name: site.name,
      root_path: site.root_path,
      slug: site.slug,
      size_bytes: site.size_bytes,
      file_count: site.file_count,
      expected_file_count: site.expected_file_count,
      url: buildSiteUrl(baseUrl, identifier),
      expires_at: site.expires_at,
      created_at: site.created_at,
      last_activity_at: site.last_activity_at || site.created_at,
      published_at: site.published_at,
      expired: site.expires_at ? new Date(site.expires_at) < new Date() : false,
      deleted: site.deleted_at !== null,
      access_mode: site.access_mode || 'link',
      settings: site.settings || defaultSiteSettings(),
    };
  };
}

async function getSite(env: Env, id: string): Promise<Site | null> {
  return env.DB.prepare(`
    SELECT id, user_id, org_id, name, root_path, slug, upload_token, size_bytes, file_count, expected_file_count,
           expires_at, published_at, created_at, last_activity_at, deleted_at
    FROM sites
    WHERE id = ? AND deleted_at IS NULL
  `).bind(id).first<Site>();
}

async function preparePublishedSiteAccess(
  env: Env,
  siteId: string,
  tier: Tier | null,
  input: SiteAccessRequest | undefined,
): Promise<
  | {
      ok: true;
      statement: D1PreparedStatement | null;
      response: { siteId: string } | null;
    }
  | { ok: false; error: string; code: string; status: 400 | 401 | 403 | 503 }
> {
  if (!input) {
    return { ok: true, statement: null, response: null };
  }
  if (!tier || tier === 'anonymous') {
    return {
      ok: false,
      error: 'Protected publishing requires login',
      code: 'auth_required',
      status: 401,
    };
  }
  if (input.mode !== 'password' && input.mode !== 'email') {
    return {
      ok: false,
      error: 'Publish access mode must be password or email',
      code: 'invalid_access_mode',
      status: 400,
    };
  }

  const prepared = await prepareAccessPolicy(env, { kind: 'site', id: siteId }, input, tier);
  if (!prepared.ok) {
    return prepared;
  }
  return { ok: true, statement: prepared.statement, response: { siteId } };
}

async function publishedAccessResponse(
  env: Env,
  prepared: { siteId: string } | null,
) {
  if (!prepared) return null;
  return { siteId: prepared.siteId, ...describeAccess(await getSiteAccess(env, prepared.siteId), false) };
}

async function readJson<T>(request: Request): Promise<T | null> {
  try {
    return await request.json() as T;
  } catch {
    return null;
  }
}

function parsePositiveInteger(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    return null;
  }
  return value;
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

function sanitizeSiteName(value: string): string {
  const name = value.trim();
  if (!name) return 'site';
  return name.slice(0, 120);
}

function getExtension(path: string): string {
  const filename = path.split('/').pop() || '';
  return filename.includes('.') ? '.' + filename.split('.').pop()!.toLowerCase() : '';
}

async function deleteSiteAndVersions(env: Env, siteId: string): Promise<void> {
  await deleteSiteVersionsAndObjects(env, siteId);
  await deleteSiteObjectsAndMarkDeleted(env, siteId);
}

function isSiteSlugClaimConflict(error: unknown): boolean {
  return error instanceof Error && error.message.includes('UNIQUE constraint failed: sites.slug');
}

function isNamespaceClaimConflict(error: unknown): boolean {
  return error instanceof Error && error.message.includes('site_namespace_claim_conflict');
}

function isChannelConflict(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed: site_channels\./i.test(error.message);
}

export default sites;
