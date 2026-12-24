import { Hono } from 'hono';
import { createMiddleware } from 'hono/factory';
import type { CustomDomain, DomainReservation, Env, Site, Tier } from '../types.js';
import { DOMAIN_LIMITS, isPaidTier } from '../types.js';
import { requestOrgId } from '../lib/orgs.js';
import { buildAssertSlugAvailableForReservationStatement, checkSlugAvailability, isSlugClaimConflictError, isSlugTombstoneConflictError, slugTombstoneError, validateChildDomainLabel } from '../lib/slug-namespace.js';
import {
  adoptOrCreateProviderHostname,
  customDomainsConfigured,
  deleteProviderHostname,
  domainToJson,
  DomainProviderError,
  normalizeCustomHostname,
  normalizeHostname,
  requestCustomHostname,
  syncDomain,
  hostnameAncestors,
  type SyncableDomain,
} from '../lib/custom-domains.js';
import { SITE_HEALTH_PATH } from '../lib/site-health.js';
import { siteSlugActorId } from '../lib/site-slug.js';
import { siteHealthResponse } from './site-health.js';
import { serveSite } from '../lib/site-serve.js';
import { temporarilyUnavailable } from '../lib/d1-availability.js';
import {
  canServeStale,
  forgetHost,
  getCachedHost,
  hostRevocationKey,
  isFresh,
  rememberHost,
  revokeCachedHost,
} from '../lib/site-cache.js';
import { getSiteByChannel } from './sites.js';

const domains = new Hono<{ Bindings: Env }>();

/** Per-org domain entitlements (the DB triggers enforce the same numbers). */
function domainLimits(tier: Tier): { customDomains: number; routes: number } {
  return tier === 'anonymous' ? DOMAIN_LIMITS.free : DOMAIN_LIMITS[tier];
}

function planLabel(tier: Tier): string {
  return tier === 'unlimited' ? 'Unlimited' : 'Pro';
}

interface DomainTarget {
  hostname: string;
  parentHostname: string | null;
  managedDns: boolean;
}

export const customDomainMiddleware = createMiddleware<{ Bindings: Env }>(async (c, next) => {
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD') return next();
  const hostname = requestCustomHostname(c.env, c.req.header('Host') || new URL(c.req.url).host);
  if (!hostname) return next();
  const pathname = new URL(c.req.url).pathname;
  if (pathname === SITE_HEALTH_PATH) return siteHealthResponse(c, hostname, hostname);

  // Same short cache as site resolution (site-cache.ts): the hostname's site
  // is re-read after the TTL, and an older mapping is used only when D1 fails
  // and no revocation marker for the hostname is newer.
  const cached = getCachedHost(hostname);
  let siteId = cached && isFresh(cached) ? cached.siteId : null;
  if (!siteId) {
    let result: Pick<Site, 'id'> | null;
    let stale = false;
    try {
      result = await c.env.DB.prepare(`
        SELECT s.id
        FROM custom_domains d
        JOIN site_channels sc ON sc.org_id = d.org_id AND sc.channel = d.channel
        JOIN sites s ON s.id = sc.site_id
        WHERE d.hostname = ?
          AND d.status = 'active'
          AND s.deleted_at IS NULL
          AND s.published_at IS NOT NULL
        LIMIT 1
      `).bind(hostname).first<Pick<Site, 'id'>>();
    } catch (error) {
      console.error('Custom domain lookup failed:', error);
      if (!cached || !(await canServeStale(c.env, cached, hostRevocationKey(hostname)))) {
        return temporarilyUnavailable(c);
      }
      result = { id: cached.siteId };
      stale = true;
    }

    if (!result) {
      forgetHost(hostname);
      return c.html(`<!doctype html><html><head><meta name="robots" content="noindex"><title>No active preview</title></head><body style="font:16px system-ui;max-width:600px;margin:15vh auto;padding:24px"><h1>No active preview</h1><p>This Vanish domain is ready, but its channel has no active handoff.</p></body></html>`, 404);
    }
    // A stale mapping keeps its original age, so it never outlives the stale window.
    if (!stale) rememberHost(hostname, result.id);
    siteId = result.id;
  }

  return serveSite(c, siteId, pathname);
});

domains.post('/domains', async (c) => {
  const user = c.get('user');
  const orgId = requestOrgId(c);
  if (!user || !orgId) return c.json({ error: 'Authentication required', code: 'auth_required' }, 401);
  const tier = c.get('tier');
  if (!isPaidTier(tier)) {
    return c.json({
      error: 'Custom domains require the Pro plan',
      code: 'pro_required',
      upgradeRequired: true,
    }, 403);
  }
  if (!customDomainsConfigured(c.env)) {
    return c.json({
      error: 'Custom domain provisioning is not configured on this instance',
      code: 'domain_provisioning_unavailable',
    }, 503);
  }

  const payload = await c.req.json<{ hostname?: string; channel?: string }>().catch(() => null);
  const target = payload?.hostname
    ? await resolveDomainTarget(c.env, orgId, payload.hostname)
    : null;
  const hostname = target?.hostname || null;
  const channel = payload?.channel?.trim().toLowerCase() || '';
  if (!target || !hostname) {
    return c.json({
      error: 'Use a custom subdomain, or a direct child of a Vanish namespace or custom domain you own',
      code: 'invalid_hostname',
    }, 400);
  }
  if (!channel || !(await getSiteByChannel(c.env, orgId, channel))) {
    return c.json({ error: 'Channel not found', code: 'channel_not_found' }, 404);
  }

  const existingCount = await c.env.DB.prepare(`
    SELECT COUNT(*) AS count FROM custom_domains
    WHERE org_id = ? AND status != 'deleting'
      AND parent_hostname ${target.parentHostname ? 'IS NOT NULL' : 'IS NULL'}
  `).bind(orgId).first<{ count: number }>();
  const limits = domainLimits(tier);
  const targetLimit = target.parentHostname ? limits.routes : limits.customDomains;
  if ((existingCount?.count || 0) >= targetLimit) {
    return c.json({
      error: target.parentHostname
        ? `The ${planLabel(tier)} plan includes ${limits.routes} domain routes`
        : limitedDomainsMessage(tier, limits.customDomains),
      code: target.parentHostname ? 'domain_route_limit_exceeded' : 'domain_limit_exceeded',
      limit: targetLimit,
    }, 409);
  }

  const now = new Date().toISOString();
  try {
    const inserted = await c.env.DB.prepare(`
      INSERT INTO custom_domains (
        hostname, user_id, org_id, channel, parent_hostname, managed_dns,
        status, dns_records, created_at, updated_at
      )
      SELECT ?, ?, ?, ?, ?, ?, 'pending_dns', '[]', ?, ?
      WHERE NOT EXISTS (
        SELECT 1 FROM custom_domains
        WHERE hostname IN (SELECT value FROM json_each(?))
          AND (verified_at IS NOT NULL OR status = 'active')
          AND (org_id IS NOT ? OR ? IS NULL)
      )
    `).bind(
      hostname,
      user.id,
      orgId,
      channel,
      target.parentHostname,
      target.managedDns ? 1 : 0,
      now,
      now,
      JSON.stringify(target.managedDns ? [] : hostnameAncestors(hostname)),
      orgId,
      target.parentHostname,
    ).run();
    if (inserted?.meta && inserted.meta.changes !== 1) {
      return c.json({
        error: 'The domain route could not be created because its parent changed',
        code: 'domain_parent_changed',
      }, 409);
    }
  } catch (error) {
    if (isConstraintError(error, 'domain_parent_not_owned')) {
      return c.json({
        error: 'The parent namespace or custom domain is no longer available',
        code: 'domain_parent_changed',
      }, 409);
    }
    const ownedCount = await c.env.DB.prepare(`
      SELECT COUNT(*) AS count FROM custom_domains
      WHERE org_id = ? AND status != 'deleting'
        AND parent_hostname ${target.parentHostname ? 'IS NOT NULL' : 'IS NULL'}
    `).bind(orgId).first<{ count: number }>();
    if ((ownedCount?.count || 0) >= targetLimit) {
      return c.json({
        error: target.parentHostname
          ? `The ${planLabel(tier)} plan includes ${limits.routes} domain routes`
          : limitedDomainsMessage(tier, limits.customDomains),
        code: target.parentHostname ? 'domain_route_limit_exceeded' : 'domain_limit_exceeded',
        limit: targetLimit,
      }, 409);
    }
    return c.json({
      error: 'This hostname is already connected to Vanish',
      code: 'hostname_already_exists',
    }, 409);
  }

  try {
    const provider = await adoptOrCreateProviderHostname(c.env, hostname, target.managedDns);
    const persisted = await persistProvisionedHostname(c.env, orgId, hostname, provider);
    if (!persisted) {
      return c.json({
        error: 'Domain creation was cancelled while provisioning',
        code: 'domain_creation_cancelled',
      }, 409);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message.slice(0, 500) : 'Custom domain provider error';
    await c.env.DB.prepare(`
      UPDATE custom_domains SET status = 'error', last_error = ?, updated_at = datetime('now')
      WHERE hostname = ? AND org_id = ? AND status != 'deleting'
    `).bind(message, hostname, orgId).run();
  }

  const created = await findOwnedDomain(c.env, orgId, hostname);
  if (!created || created.status === 'deleting') {
    return c.json({
      error: 'Domain creation was cancelled while provisioning',
      code: 'domain_creation_cancelled',
    }, 409);
  }
  return c.json(domainToJson(created!), 201);
});

domains.get('/domains', async (c) => {
  const user = c.get('user');
  const orgId = requestOrgId(c);
  if (!user || !orgId) return c.json({ error: 'Authentication required', code: 'auth_required' }, 401);
  const result = await c.env.DB.prepare(`
    SELECT hostname, user_id, org_id, channel, parent_hostname, managed_dns, provider_hostname_id, status, dns_records, last_error,
           verified_at, grace_expires_at, created_at, updated_at
    FROM custom_domains
    WHERE org_id = ? AND status != 'deleting'
    ORDER BY created_at DESC
  `).bind(orgId).all<CustomDomain>();
  const reservation = await findReservation(c.env, orgId);
  return c.json({
    domains: (result.results || []).map(domainToJson),
    reservation: reservation ? reservationToJson(reservation) : null,
    limit: domainLimits(c.get('tier')).customDomains,
    routeLimit: domainLimits(c.get('tier')).routes,
  });
});

domains.post('/domains/reservation', async (c) => {
  const user = c.get('user');
  const orgId = requestOrgId(c);
  if (!user || !orgId) return c.json({ error: 'Authentication required', code: 'auth_required' }, 401);
  const tier = c.get('tier');
  if (!isPaidTier(tier)) {
    return c.json({
      error: 'Vanish namespace reservations require the Pro plan',
      code: 'pro_required',
      upgradeRequired: true,
    }, 403);
  }
  const payload = await c.req.json<{ slug?: string }>().catch(() => null);
  const rawSlug = typeof payload?.slug === 'string' ? payload.slug : '';
  const actorUserId = siteSlugActorId(c);
  const claim = { actorOrgId: orgId, actorUserId };
  const availability = await checkSlugAvailability(c.env, rawSlug, claim);
  if (!availability.available) {
    if (availability.reason === 'invalid' || availability.reason === 'reserved') {
      return c.json({
        error: 'Use 1-63 lowercase letters, numbers, or hyphens, and avoid reserved names',
        code: 'invalid_namespace',
      }, 400);
    }
    if (availability.reason === 'tombstone' && availability.slug) {
      return c.json(slugTombstoneError(availability.slug), 409);
    }
    const targetName = availability.reason === 'site'
      ? 'a site'
      : availability.reason === 'collection' ? 'a collection' : 'another reservation';
    return c.json({
      error: `The namespace "${availability.slug}" is already used by ${targetName}`,
      code: 'namespace_already_exists',
    }, 409);
  }
  const slug = availability.slug;
  const baseHostname = canonicalBaseHostname(c.env.BASE_URL);
  const hostname = `${slug}.${baseHostname}`;
  const now = new Date().toISOString();
  try {
    await c.env.DB.batch([
      buildAssertSlugAvailableForReservationStatement(c.env.DB, { ...claim, slug }),
      c.env.DB.prepare(`
        INSERT INTO domain_reservations (hostname, slug, user_id, org_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).bind(hostname, slug, user.id, orgId, now, now),
    ]);
  } catch (error) {
    if (isSlugTombstoneConflictError(error)) return c.json(slugTombstoneError(slug), 409);
    if (isSlugClaimConflictError(error)) {
      return c.json({ error: `The namespace "${slug}" was claimed concurrently`, code: 'namespace_already_exists' }, 409);
    }
    const owned = await findReservation(c.env, orgId);
    return c.json(owned ? {
      error: `The ${planLabel(tier)} plan includes one Vanish namespace`,
      code: 'namespace_limit_exceeded',
      limit: 1,
      reservation: reservationToJson(owned),
    } : {
      error: `The namespace "${slug}" is already reserved`,
      code: 'namespace_already_exists',
    }, 409);
  }
  return c.json(reservationToJson({
    hostname,
    slug,
    user_id: user.id,
    org_id: orgId,
    created_at: now,
    updated_at: now,
  }), 201);
});

domains.delete('/domains/reservation', async (c) => {
  const user = c.get('user');
  const orgId = requestOrgId(c);
  if (!user || !orgId) return c.json({ error: 'Authentication required', code: 'auth_required' }, 401);
  const reservation = await findReservation(c.env, orgId);
  if (!reservation) {
    return c.json({ error: 'Vanish namespace not found', code: 'namespace_not_found' }, 404);
  }
  const childCount = await c.env.DB.prepare(`
    SELECT COUNT(*) AS count FROM custom_domains
    WHERE org_id = ? AND parent_hostname = ? AND status != 'deleting'
  `).bind(orgId, reservation.hostname).first<{ count: number }>();
  if ((childCount?.count || 0) > 0) {
    return c.json({
      error: 'Remove every site route in this namespace before releasing it',
      code: 'namespace_not_empty',
    }, 409);
  }
  try {
    const deleted = await c.env.DB.prepare(`
      DELETE FROM domain_reservations WHERE org_id = ? AND hostname = ?
    `).bind(orgId, reservation.hostname).run();
    if (deleted?.meta && deleted.meta.changes !== 1) {
      return c.json({ error: 'Vanish namespace not found', code: 'namespace_not_found' }, 404);
    }
  } catch (error) {
    if (isConstraintError(error, 'domain_parent_not_empty')) {
      return c.json({
        error: 'Remove every site route in this namespace before releasing it',
        code: 'namespace_not_empty',
      }, 409);
    }
    throw error;
  }
  return c.json({ ok: true, hostname: reservation.hostname });
});

domains.get('/domains/:hostname', async (c) => {
  const user = c.get('user');
  const orgId = requestOrgId(c);
  if (!user || !orgId) return c.json({ error: 'Authentication required', code: 'auth_required' }, 401);
  const hostname = normalizeHostname(c.req.param('hostname'));
  const domain = hostname ? await findOwnedDomain(c.env, orgId, hostname) : null;
  if (!domain) return c.json({ error: 'Domain not found', code: 'domain_not_found' }, 404);
  const synced = domain.status === 'pending_dns' || domain.status === 'pending_tls' || domain.status === 'error'
    ? await syncDomain(c.env, domain)
    : domain;
  return c.json(domainToJson(synced));
});

domains.post('/domains/:hostname/verify', async (c) => {
  const user = c.get('user');
  const orgId = requestOrgId(c);
  if (!user || !orgId) return c.json({ error: 'Authentication required', code: 'auth_required' }, 401);
  const hostname = normalizeHostname(c.req.param('hostname'));
  const domain = hostname ? await findOwnedDomain(c.env, orgId, hostname) : null;
  if (!domain) return c.json({ error: 'Domain not found', code: 'domain_not_found' }, 404);
  if (domain.status === 'suspended') {
    return c.json({ error: 'Upgrade to Pro to reactivate this domain', code: 'pro_required' }, 403);
  }
  if (!domain.provider_hostname_id) {
    const target = await resolveDomainTarget(c.env, orgId, domain.hostname);
    if (!target || target.parentHostname !== domain.parent_hostname) {
      return c.json({
        error: 'The parent namespace or custom domain is no longer available',
        code: 'domain_parent_changed',
      }, 409);
    }
    try {
      const provider = await adoptOrCreateProviderHostname(c.env, domain.hostname, domain.managed_dns === 1);
      const persisted = await persistProvisionedHostname(c.env, orgId, domain.hostname, provider);
      if (!persisted) {
        return c.json({
          error: 'Domain verification was cancelled while the domain was being removed',
          code: 'domain_creation_cancelled',
        }, 409);
      }
      const reprovisioned = await findOwnedDomain(c.env, orgId, domain.hostname);
      if (!reprovisioned || reprovisioned.status === 'deleting') {
        return c.json({
          error: 'Domain verification was cancelled while the domain was being removed',
          code: 'domain_creation_cancelled',
        }, 409);
      }
      return c.json(domainToJson(reprovisioned));
    } catch (error) {
      const message = error instanceof Error ? error.message.slice(0, 500) : 'Custom domain provider error';
      await c.env.DB.prepare(`
        UPDATE custom_domains SET status = 'error', last_error = ?, updated_at = datetime('now')
        WHERE hostname = ? AND org_id = ? AND status != 'deleting'
      `).bind(message, domain.hostname, orgId).run();
      return c.json({
        ...domainToJson({ ...domain, status: 'error', last_error: message }),
      }, 502);
    }
  }
  return c.json(domainToJson(await syncDomain(c.env, domain, true)));
});

domains.patch('/domains/:hostname', async (c) => {
  const user = c.get('user');
  const orgId = requestOrgId(c);
  if (!user || !orgId) return c.json({ error: 'Authentication required', code: 'auth_required' }, 401);
  const hostname = normalizeHostname(c.req.param('hostname'));
  const domain = hostname ? await findOwnedDomain(c.env, orgId, hostname) : null;
  if (!domain) return c.json({ error: 'Domain not found', code: 'domain_not_found' }, 404);
  const payload = await c.req.json<{ channel?: string }>().catch(() => null);
  const channel = payload?.channel?.trim().toLowerCase() || '';
  if (!channel || !(await getSiteByChannel(c.env, orgId, channel))) {
    return c.json({ error: 'Channel not found', code: 'channel_not_found' }, 404);
  }
  await revokeCachedHost(c.env, hostname!);
  await c.env.DB.prepare(`
    UPDATE custom_domains SET channel = ?, updated_at = datetime('now') WHERE hostname = ?
  `).bind(channel, hostname).run();
  return c.json(domainToJson({ ...domain, channel, updated_at: new Date().toISOString() }));
});

domains.delete('/domains/:hostname', async (c) => {
  const user = c.get('user');
  const orgId = requestOrgId(c);
  if (!user || !orgId) return c.json({ error: 'Authentication required', code: 'auth_required' }, 401);
  const hostname = normalizeHostname(c.req.param('hostname'));
  const domain = hostname ? await findOwnedDomain(c.env, orgId, hostname) : null;
  if (!domain) return c.json({ error: 'Domain not found', code: 'domain_not_found' }, 404);
  if (!domain.parent_hostname) {
    const childCount = await c.env.DB.prepare(`
      SELECT COUNT(*) AS count FROM custom_domains
      WHERE org_id = ? AND parent_hostname = ? AND status != 'deleting'
    `).bind(orgId, hostname).first<{ count: number }>();
    if ((childCount?.count || 0) > 0) {
      return c.json({
        error: 'Remove every child route before removing this custom domain',
        code: 'domain_not_empty',
      }, 409);
    }
  }

  await revokeCachedHost(c.env, hostname!);
  try {
    const marked = await c.env.DB.prepare(`
      UPDATE custom_domains
      SET status = 'deleting', updated_at = datetime('now')
      WHERE hostname = ? AND org_id = ? AND status != 'deleting'
    `).bind(hostname, orgId).run();
    if (marked?.meta && marked.meta.changes !== 1) {
      const current = await findOwnedDomain(c.env, orgId, hostname!);
      if (!current) {
        return c.json({ error: 'Domain not found', code: 'domain_not_found' }, 404);
      }
      return c.json({ ok: true, hostname, status: 'deleting' }, 202);
    }
  } catch (error) {
    if (isConstraintError(error, 'domain_parent_not_empty')) {
      return c.json({
        error: 'Remove every child route before removing this custom domain',
        code: 'domain_not_empty',
      }, 409);
    }
    throw error;
  }
  if (domain.provider_hostname_id) {
    try {
      await deleteProviderHostname(c.env, domain.provider_hostname_id);
    } catch (error) {
      if (!(error instanceof DomainProviderError)) throw error;
      return c.json({ ok: true, hostname, status: 'deleting' }, 202);
    }
  } else {
    return c.json({ ok: true, hostname, status: 'deleting' }, 202);
  }
  await c.env.DB.prepare(`
    DELETE FROM custom_domains WHERE hostname = ? AND org_id = ? AND status = 'deleting'
  `).bind(hostname, orgId).run();
  return c.json({ ok: true, hostname });
});

async function findOwnedDomain(env: Env, orgId: string, hostname: string): Promise<SyncableDomain | null> {
  return env.DB.prepare(`
    SELECT hostname, user_id, org_id, channel, parent_hostname, managed_dns, provider_hostname_id, status, dns_records, last_error,
           verified_at, grace_expires_at, created_at, updated_at, http_validation_attempted_for
    FROM custom_domains
    WHERE org_id = ? AND hostname = ?
  `).bind(orgId, hostname).first<SyncableDomain>();
}

type ProvisionedHostname = Awaited<ReturnType<typeof adoptOrCreateProviderHostname>>;

async function persistProvisionedHostname(
  env: Env,
  orgId: string,
  hostname: string,
  provider: ProvisionedHostname,
): Promise<boolean> {
  const committed = await env.DB.prepare(`
    UPDATE custom_domains
    SET provider_hostname_id = ?, status = ?, dns_records = ?, last_error = ?,
        verified_at = CASE WHEN ? = 'active' THEN datetime('now') ELSE NULL END,
        updated_at = datetime('now')
    WHERE hostname = ? AND org_id = ? AND status != 'deleting'
  `).bind(
    provider.providerId,
    provider.status,
    JSON.stringify(provider.dnsRecords),
    provider.error,
    provider.status,
    hostname,
    orgId,
  ).run();
  if (committed.meta?.changes !== 0) return true;

  const queued = await env.DB.prepare(`
    UPDATE custom_domains
    SET provider_hostname_id = ?, last_error = 'Provisioning completed after deletion was requested',
        updated_at = datetime('now')
    WHERE hostname = ? AND org_id = ? AND status = 'deleting'
  `).bind(provider.providerId, hostname, orgId).run();
  if (queued.meta?.changes === 1) return false;

  await deleteProviderHostname(env, provider.providerId);
  return false;
}

async function resolveDomainTarget(env: Env, orgId: string, input: string): Promise<DomainTarget | null> {
  const hostname = normalizeHostname(input);
  if (!hostname) return null;

  const baseHostname = canonicalBaseHostname(env.BASE_URL);
  if (hostname.endsWith(`.${baseHostname}`)) {
    const relativeLabels = hostname.slice(0, -(baseHostname.length + 1)).split('.');
    if (relativeLabels.length !== 2) return null;
    const [childLabel, parentSlug] = relativeLabels;
    if (!validateChildDomainLabel(childLabel).ok) return null;
    const parentHostname = `${parentSlug}.${baseHostname}`;
    const reservation = await env.DB.prepare(`
      SELECT hostname FROM domain_reservations WHERE org_id = ? AND hostname = ?
    `).bind(orgId, parentHostname).first<Pick<DomainReservation, 'hostname'>>();
    if (!reservation) return null;
    const parentAvailability = await checkSlugAvailability(env, parentSlug, {
      actorOrgId: orgId,
      allowOwnedReservationOrgId: orgId,
    });
    return parentAvailability.available ? { hostname, parentHostname, managedDns: true } : null;
  }

  if (!normalizeCustomHostname(hostname, env.BASE_URL)) return null;
  const ancestors = hostnameAncestors(hostname);
  const { results } = await env.DB.prepare(`
    SELECT hostname, org_id, parent_hostname, status FROM custom_domains
    WHERE hostname IN (SELECT value FROM json_each(?))
      AND (org_id = ? OR verified_at IS NOT NULL OR status = 'active')
  `).bind(JSON.stringify(ancestors), orgId).all<Pick<CustomDomain, 'hostname' | 'org_id' | 'parent_hostname' | 'status'>>();
  if (results.some(ancestor => ancestor.org_id !== orgId)) return null;
  const parent = results.find(ancestor => ancestor.hostname === ancestors[0]);
  if (results.length > 0 && (!parent || parent.parent_hostname || parent.status === 'deleting')) return null;
  if (parent && !validateChildDomainLabel(hostname.split('.')[0]).ok) return null;
  return { hostname, parentHostname: parent?.hostname ?? null, managedDns: false };
}

async function findReservation(env: Env, orgId: string): Promise<DomainReservation | null> {
  return env.DB.prepare(`
    SELECT hostname, slug, user_id, org_id, created_at, updated_at
    FROM domain_reservations WHERE org_id = ?
  `).bind(orgId).first<DomainReservation>();
}

function limitedDomainsMessage(tier: Tier, limit: number): string {
  return limit === 1
    ? `The ${planLabel(tier)} plan includes one custom domain`
    : `The ${planLabel(tier)} plan includes ${limit} custom domains`;
}

function reservationToJson(reservation: DomainReservation) {
  return {
    hostname: reservation.hostname,
    slug: reservation.slug,
    url: `https://${reservation.hostname}/`,
    createdAt: reservation.created_at,
    updatedAt: reservation.updated_at,
  };
}

function canonicalBaseHostname(baseUrl: string): string {
  const hostname = new URL(baseUrl).hostname.toLowerCase();
  return hostname.startsWith('www.') ? hostname.slice(4) : hostname;
}

function isConstraintError(error: unknown, marker: string): boolean {
  return error instanceof Error && error.message.includes(marker);
}

export default domains;
