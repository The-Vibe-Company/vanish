import type { Context } from 'hono';
import type { Env } from '../types.js';
import { getSiteHealth } from '../lib/site-health.js';
import { getRateLimitIdentifier } from '../lib/rate-limit.js';

const HEALTH_LIMIT = 120;
const MAX_CLIENTS = 4096;
let hour = -1;
const counts = new Map<string, number>();

function healthRateLimited(c: Context<{ Bindings: Env }>): boolean {
  const currentHour = Math.floor(Date.now() / 3_600_000);
  if (currentHour !== hour) {
    counts.clear();
    hour = currentHour;
  }

  const ip = getRateLimitIdentifier(null, c.req.header('CF-Connecting-IP') ?? null, null);
  const client = counts.has(ip) || counts.size < MAX_CLIENTS ? ip : 'overflow';
  const count = counts.get(client) ?? 0;
  if (count >= HEALTH_LIMIT) return true;
  counts.set(client, count + 1);
  return false;
}

export async function siteHealthResponse(
  c: Context<{ Bindings: Env }>,
  identifier: string,
  customHostname?: string,
): Promise<Response> {
  c.header('Cache-Control', 'no-store');
  c.header('X-Robots-Tag', 'noindex, nofollow, noarchive');
  if (healthRateLimited(c)) {
    return c.json({ error: 'Rate limit exceeded', code: 'rate_limit_exceeded' }, 429);
  }

  const health = await getSiteHealth(c.env, identifier, customHostname);
  if (!health) return c.json({ error: 'Site not found', code: 'site_not_found' }, 404);

  const maxAge = health.ok && health.expiresAt
    ? Math.min(60, Math.max(0, Math.floor((Date.parse(health.expiresAt) - Date.now()) / 1000)))
    : 60;
  c.header('Cache-Control', `public, max-age=${maxAge}`);
  return c.json(health, health.ok ? 200 : 410);
}
