import type { Env } from '../types.js';
import { DAY_MS } from './expiry.js';
import { buildSiteUrl, supportsPathSiteUrls } from './site-url.js';

const RETIRED_CHANNEL_SCOPE = 'site-channel-retirement';
export const SITE_HEALTH_PATH = '/.vanish/health';

export function isPublicSiteHealthRequest(request: Request, baseUrl: string): boolean {
  if (request.method !== 'GET' && request.method !== 'HEAD') return false;
  const url = new URL(request.url);
  if (url.pathname === SITE_HEALTH_PATH) return true;
  if (supportsPathSiteUrls(baseUrl) && /^\/s\/[^/]+\/\.vanish\/health$/.test(url.pathname)) return true;
  if (url.pathname === '/sites/channels/health' || !/^\/sites\/[^/]+\/health$/.test(url.pathname)) return false;

  const base = new URL(baseUrl).hostname.replace(/^www\./, '');
  const actual = request.headers.get('Host') ?? url.host;
  const hostname = actual.toLowerCase().replace(/:\d+$/, '');
  return hostname === base || hostname === `www.${base}`;
}

interface SiteHealthRow {
  id: string;
  slug: string | null;
  expires_at: string | null;
  deleted_at: string | null;
  published_at: string | null;
  access_mode: 'link' | 'password' | 'email' | null;
}

const HEALTH_COLUMNS = `
  s.id, s.slug, s.expires_at, s.deleted_at, s.published_at, a.mode AS access_mode
`;

export async function getSiteHealth(env: Env, identifier: string, customHostname?: string) {
  const site = customHostname
    ? await env.DB.prepare(`
        SELECT ${HEALTH_COLUMNS}
        FROM custom_domains d
        LEFT JOIN site_channels sc ON sc.org_id = d.org_id AND sc.channel = d.channel
        LEFT JOIN idempotency_keys retired ON retired.owner = d.org_id AND retired.idempotency_key = d.channel
          AND retired.scope = ? AND datetime(retired.expires_at) > datetime('now')
        LEFT JOIN sites published ON published.id = sc.site_id AND published.published_at IS NOT NULL
        JOIN sites s ON s.id = COALESCE(published.id, json_extract(retired.response_json, '$.siteId'))
        LEFT JOIN site_access a ON a.site_id = s.id
        WHERE d.hostname = ? AND d.status = 'active'
      `).bind(RETIRED_CHANNEL_SCOPE, customHostname).first<SiteHealthRow>()
    : await env.DB.prepare(`
        SELECT ${HEALTH_COLUMNS}
        FROM sites s
        LEFT JOIN site_access a ON a.site_id = s.id
        WHERE s.published_at IS NOT NULL AND (s.id = ? OR (s.slug = ? AND s.deleted_at IS NULL))
        ORDER BY s.deleted_at IS NOT NULL, s.id != ?
        LIMIT 1
      `).bind(identifier, identifier, identifier).first<SiteHealthRow>() ??
      await env.DB.prepare(`
        SELECT ${HEALTH_COLUMNS}
        FROM sites s
        LEFT JOIN site_access a ON a.site_id = s.id
        WHERE s.slug = ? AND s.deleted_at IS NOT NULL AND s.published_at IS NOT NULL
        ORDER BY datetime(s.deleted_at) DESC
        LIMIT 1
      `).bind(identifier).first<SiteHealthRow>();
  if (!site?.published_at) return null;

  const now = Date.now();
  const expiresIn = site.expires_at === null ? null : Date.parse(site.expires_at) - now;
  const status = site.deleted_at ? 'deleted'
    : expiresIn !== null && expiresIn <= 0 ? 'expired'
    : site.access_mode === 'password' || site.access_mode === 'email' ? 'protected'
    : 'live';

  return {
    ok: status === 'live' || status === 'protected',
    status,
    url: customHostname ? `https://${customHostname}/` : buildSiteUrl(env.BASE_URL, site.slug || site.id),
    expiresAt: site.expires_at,
    daysLeft: expiresIn === null ? null : Math.max(0, Math.ceil(expiresIn / DAY_MS)),
  };
}

// Keep the last published target observable when a channel is reused for a draft.
export function archiveRetiredChannel(db: D1Database, orgId: string, channel: string): D1PreparedStatement {
  return buildRetiredChannelArchive(db, 'sc.org_id = ? AND sc.channel = ?', orgId, channel);
}

export async function retireSiteChannel(db: D1Database, siteId: string): Promise<void> {
  try {
    await db.batch([
      buildRetiredChannelArchive(db, 'sc.site_id = ?', siteId),
      db.prepare('DELETE FROM site_channels WHERE site_id = ?').bind(siteId),
    ]);
  } catch (error) {
    // Older self-hosted schemas predate channels.
    if (!(error instanceof Error) || !error.message.includes('no such table')) throw error;
  }
}

function buildRetiredChannelArchive(db: D1Database, filter: string, ...params: string[]): D1PreparedStatement {
  return db.prepare(`
    INSERT OR REPLACE INTO idempotency_keys (scope, owner, idempotency_key, status, response_json, expires_at)
    SELECT ?, sc.org_id, sc.channel, 410, json_object('siteId', sc.site_id), datetime('now', '+400 days')
    FROM site_channels sc JOIN sites s ON s.id = sc.site_id
    WHERE ${filter} AND s.published_at IS NOT NULL
      AND (s.deleted_at IS NOT NULL OR datetime(s.expires_at) <= datetime('now'))
      AND EXISTS (
        SELECT 1 FROM custom_domains d WHERE d.org_id = sc.org_id AND d.channel = sc.channel
      )
  `).bind(RETIRED_CHANNEL_SCOPE, ...params);
}
