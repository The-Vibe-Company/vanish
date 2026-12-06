import { createMiddleware } from 'hono/factory';
import type { ActiveOrg, ApiKeyKind, Env, Tier, User } from '../types.js';
import { isPublicSiteHealthRequest } from '../lib/site-health.js';
import { hashApiKey } from '../lib/api-key.js';
import { resolveApiKey } from '../lib/orgs.js';

// Extend Hono context with user info
declare module 'hono' {
  interface ContextVariableMap {
    user: User | null;
    /** Effective plan of the active org ('anonymous' without a key). */
    tier: Tier;
    /** Org the request acts for; null for anonymous requests. */
    org: ActiveOrg | null;
    apiKeyKind: ApiKeyKind | null;
  }
}

/**
 * Auth middleware: extracts API key from Authorization header,
 * resolves the user and the org the key acts for, and sets tier from the
 * org plan.
 * Does NOT reject unauthenticated requests — they get tier='anonymous'.
 */
export const authMiddleware = createMiddleware<{ Bindings: Env }>(async (c, next) => {
  const authHeader = c.req.header('Authorization');

  // Only accept ?key= query param on routes that need browser navigation (billing)
  const path = new URL(c.req.url).pathname;
  const queryKey = path.startsWith('/billing/') ? c.req.query('key') : undefined;

  c.set('user', null);
  c.set('tier', 'anonymous');
  c.set('org', null);
  c.set('apiKeyKind', null);

  if (((!authHeader || !authHeader.startsWith('Bearer ')) && !queryKey) ||
      isPublicSiteHealthRequest(c.req.raw, c.env.BASE_URL)) {
    return next();
  }

  const apiKey = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : (queryKey || '');
  if (!apiKey.startsWith('vnsh_')) {
    return next();
  }

  const keyHash = await hashApiKey(apiKey);
  const resolved = await resolveApiKey(c.env, keyHash);
  if (!resolved) {
    return next();
  }

  // Update last_used_at (fire-and-forget, don't block the request)
  c.executionCtx.waitUntil(
    c.env.DB.prepare('UPDATE api_keys SET last_used_at = datetime(\'now\') WHERE key_hash = ?')
      .bind(keyHash).run()
  );

  const { org, user, storedPlan, keyKind } = resolved;
  if (org.plan === 'unlimited' && storedPlan !== 'unlimited') {
    // UNLIMITED_ORG_SLUGS forced the plan: persist it (once) so DB-level
    // limits such as the domain route triggers agree.
    await c.env.DB.prepare(`UPDATE orgs SET plan = 'unlimited', updated_at = datetime('now') WHERE id = ? AND plan != 'unlimited'`)
      .bind(org.id).run();
  }

  // Everything downstream reads limits from the org plan.
  c.set('user', { ...user, tier: org.plan });
  c.set('tier', org.plan);
  c.set('org', org);
  c.set('apiKeyKind', keyKind);
  return next();
});

export { hashApiKey } from '../lib/api-key.js';

/**
 * Service keys belong to an org and act as a plain member; they must never
 * act as the person who created them (e.g. personal Stripe billing).
 */
export const personalKeyOnly = createMiddleware<{ Bindings: Env }>(async (c, next) => {
  if (c.get('apiKeyKind') === 'service') {
    return c.json({ error: 'Service keys cannot manage billing', code: 'service_key_forbidden' }, 403);
  }
  return next();
});
