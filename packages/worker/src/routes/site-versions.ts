import { Hono } from 'hono';
import type { Env } from '../types.js';
import { TIER_LIMITS } from '../types.js';
import { isExpired } from '../lib/expiry.js';
import { structuredError } from '../lib/api-response.js';
import { buildSiteUrl } from '../lib/site-url.js';
import { deleteSiteObjectsAndMarkDeleted } from '../lib/site-serve.js';
import {
  buildRollbackSiteVersionStatements,
  deleteSiteVersionsAndObjects,
  drainPendingR2Candidates,
  getSiteVersionById,
  getSiteVersionByNumber,
  getSiteVersionsBytes,
  listPrunableVersionObjectKeys,
  listSiteVersionFiles,
  listSiteVersions,
  serializeSiteVersion,
} from '../lib/site-versions.js';
import { getSiteByIdentifier } from './sites.js';

const siteVersionRoutes = new Hono<{ Bindings: Env }>();

siteVersionRoutes.get('/sites/:id/versions', async (c) => {
  const user = c.get('user');
  if (!user) {
    return c.json(structuredError('auth_required', 'Authentication required', 401), 401);
  }

  const site = await getSiteByIdentifier(c.env, c.req.param('id'));
  if (!site) {
    return c.json(structuredError('site_not_found', 'Site not found', 404), 404);
  }
  if (site.user_id !== user.id) {
    return c.json(structuredError('forbidden', 'Not authorized', 403), 403);
  }
  if (isExpired(site.expires_at)) {
    await deleteSiteObjectsAndMarkDeleted(c.env, site.id);
    await deleteSiteVersionsAndObjects(c.env, site.id);
    return c.json(structuredError('site_expired', 'This site has expired', 410), 410);
  }

  const [versions, versionsBytes] = await Promise.all([
    listSiteVersions(c.env.DB, site.id),
    getSiteVersionsBytes(c.env.DB, site.id),
  ]);
  const currentVersion = versions.length > 0 ? versions[0].number : null;
  const identifier = site.slug || site.id;

  return c.json({
    siteId: site.id,
    url: buildSiteUrl(c.env.BASE_URL, identifier),
    currentVersion,
    versionsKept: TIER_LIMITS[user.tier].versionsKept,
    versionsBytes,
    versions: versions.map(version => serializeSiteVersion(version, currentVersion)),
  });
});

siteVersionRoutes.post('/sites/:id/versions/:number/rollback', async (c) => {
  const user = c.get('user');
  if (!user) {
    return c.json(structuredError('auth_required', 'Authentication required', 401), 401);
  }

  const site = await getSiteByIdentifier(c.env, c.req.param('id'));
  if (!site) {
    return c.json(structuredError('site_not_found', 'Site not found', 404), 404);
  }
  if (site.user_id !== user.id) {
    return c.json(structuredError('forbidden', 'Not authorized', 403), 403);
  }
  if (!site.published_at) {
    return c.json(structuredError('site_not_published', 'Only published sites can be rolled back', 409), 409);
  }
  if (isExpired(site.expires_at)) {
    await deleteSiteObjectsAndMarkDeleted(c.env, site.id);
    await deleteSiteVersionsAndObjects(c.env, site.id);
    return c.json(structuredError('site_expired', 'This site has expired', 410), 410);
  }

  const versionNumber = parseVersionNumber(c.req.param('number'));
  if (versionNumber === null) {
    return c.json(structuredError('invalid_version_number', 'Version number must be a positive integer', 400), 400);
  }

  const targetVersion = await getSiteVersionByNumber(c.env.DB, site.id, versionNumber);
  if (!targetVersion) {
    return c.json(structuredError('version_not_found', `Version ${versionNumber} not found`, 404), 404);
  }

  const targetFiles = await listSiteVersionFiles(c.env.DB, targetVersion.id);
  if (targetFiles.length === 0) {
    return c.json(structuredError('version_empty', `Version ${versionNumber} has no files to restore`, 409), 409);
  }

  const versionsKept = TIER_LIMITS[user.tier].versionsKept;
  const prunableCandidates = versionsKept > 0
    ? await listPrunableVersionObjectKeys(c.env.DB, site.id, Math.max(0, versionsKept - 1))
    : [];

  const rolledBackAt = new Date().toISOString();
  const rollback = buildRollbackSiteVersionStatements(c.env.DB, {
    siteId: site.id,
    targetVersion,
    createdAt: rolledBackAt,
    createdBy: user.id,
    versionsKept,
  });

  await c.env.DB.batch(rollback.statements);
  await drainPendingR2Candidates(c.env, prunableCandidates);

  const createdVersion = await getSiteVersionById(c.env.DB, rollback.versionId);
  const identifier = site.slug || site.id;

  return c.json({
    ok: true,
    id: site.id,
    url: buildSiteUrl(c.env.BASE_URL, identifier),
    rootPath: targetVersion.root_path,
    size: targetVersion.size_bytes,
    fileCount: targetVersion.file_count,
    rolledBackTo: targetVersion.number,
    version: createdVersion
      ? serializeSiteVersion(createdVersion, createdVersion.number)
      : {
          id: rollback.versionId,
          number: targetVersion.number + 1,
          rootPath: targetVersion.root_path,
          sizeBytes: targetVersion.size_bytes,
          fileCount: targetVersion.file_count,
          createdAt: rolledBackAt,
          createdBy: user.id,
          label: rollback.label,
          current: true,
        },
  });
});

function parseVersionNumber(raw: string): number | null {
  if (!/^[1-9]\d*$/.test(raw)) {
    return null;
  }
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

export default siteVersionRoutes;
