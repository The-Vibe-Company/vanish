import { Hono } from 'hono';
import { cors } from 'hono/cors';
import type { Env } from './types.js';
import { authMiddleware, personalKeyOnly } from './middleware/auth.js';
import { rateLimitMiddleware } from './middleware/rate-limit.js';
import uploadRoutes from './routes/upload.js';
import serveRoutes from './routes/serve.js';
import authRoutes from './routes/auth.js';
import keysRoutes from './routes/keys.js';
import orgRoutes from './routes/orgs.js';
import userRoutes from './routes/user.js';
import billingRoutes from './routes/billing.js';
import landingRoutes from './routes/landing.js';
import dashboardRoutes from './routes/dashboard.js';
import siteRoutes from './routes/sites.js';
import siteVersionRoutes from './routes/site-versions.js';
import siteVisitRoutes from './routes/site-visits.js';
import collectionRoutes from './routes/collections.js';
import bundleRoutes from './routes/bundles.js';
import domainRoutes, { customDomainMiddleware } from './routes/domains.js';
import siteAccessRoutes from './routes/site-access.js';
import { handleCleanup } from './cron/cleanup.js';
import { structuredError } from './lib/api-response.js';
import { getSiteIdentifierFromHost } from './lib/site-url.js';
import { D1_RETRY_AFTER_SECONDS, isD1UnavailableError, temporarilyUnavailable } from './lib/d1-availability.js';
import statsRoutes from './routes/stats.js';

const app = new Hono<{ Bindings: Env }>();

// CORS for all routes
app.use('*', cors({
  origin: '*',
  allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowHeaders: ['Authorization', 'Content-Type', 'X-Filename', 'X-Expires-Days', 'X-Site-Token', 'X-Bundle-Token', 'Idempotency-Key', 'X-Idempotency-Key', 'X-Access-Mode', 'X-Access-Password', 'X-Access-Emails'],
}));

// Stats has independent service-token auth, before user auth and site hosting.
app.route('/', statsRoutes);

// Auth middleware for all remaining routes
app.use('*', authMiddleware);

// Resolve customer-owned hosts before any canonical route can answer.
app.use('*', customDomainMiddleware);

// Rate limit upload endpoint
app.use('/upload', rateLimitMiddleware);

// Billing is personal: org service keys cannot reach the creator's Stripe account.
app.use('/billing/checkout', personalKeyOnly);
app.use('/billing/portal', personalKeyOnly);

// Health check: answers without touching D1 so it stays fast.
app.get('/health', (c) => c.json({ status: 'ok', version: '0.1.0' }));

// Readiness: one minimal D1 read, so monitoring sees when D1 refuses queries.
app.get('/health/ready', async (c, next) => {
  // Leave the path to the site on <site>.vanish.sh hosts.
  if (getSiteIdentifierFromHost(c.env.BASE_URL, c.req.header('Host') || new URL(c.req.url).host)) return next();
  c.header('Cache-Control', 'no-store');
  try {
    await c.env.DB.prepare('SELECT 1 AS ok FROM users LIMIT 1').first();
  } catch (error) {
    console.error('Readiness check failed:', error);
    c.header('Retry-After', String(D1_RETRY_AFTER_SECONDS));
    return c.json({ status: 'unavailable', version: '0.1.0', checks: { d1: 'unavailable' } }, 503);
  }
  return c.json({ status: 'ok', version: '0.1.0', checks: { d1: 'ok' } });
});

// Resolve customer-owned hosts before the canonical vanish.sh routes.
app.route('/', domainRoutes);

// Sites need to run before the landing page so *.vanish.sh can serve /.
app.route('/', siteRoutes);
app.route('/', siteVisitRoutes);

// Site deploy versions and rollback.
app.route('/', siteVersionRoutes);

// Collections share the *.vanish.sh namespace and resolve right after sites.
app.route('/', collectionRoutes);

// Owner access settings and visitor password exchange.
app.route('/', siteAccessRoutes);

// Bundles expose public /b/:id URLs and authenticated management endpoints.
app.route('/', bundleRoutes);

// Dashboard
app.route('/', dashboardRoutes);

// Landing page
app.route('/', landingRoutes);

// Routes
app.route('/', uploadRoutes);
app.route('/', serveRoutes);
app.route('/', authRoutes);
app.route('/', keysRoutes);
app.route('/', orgRoutes);
app.route('/', userRoutes);
app.route('/', billingRoutes);

// 404 fallback
app.notFound((c) => c.json(structuredError('not_found', 'Not found', 404), 404));

// Error handler
app.onError((err, c) => {
  console.error('Unhandled error:', err);
  if (isD1UnavailableError(err)) {
    // D1 refused (daily limit, overload, outage): say so, and when to retry.
    return temporarilyUnavailable(c);
  }
  return c.json(structuredError('internal_error', 'Internal server error', 500, { retryable: true }), 500);
});

export default {
  fetch: app.fetch,

  // Cron trigger handler
  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(handleCleanup(env, event.scheduledTime));
  },
};
