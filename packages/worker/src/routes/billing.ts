import { Hono } from 'hono';
import type { Context } from 'hono';
import type { Env, Org, OrgRole, PurchasableTier as PaidTier, User } from '../types.js';
import { TIER_LIMITS } from '../types.js';
import {
  STRIPE_WEBHOOK_EVENTS,
  StripeApiError,
  StripeClient,
  isRetryableStripeError,
  isStripeNotFoundError,
  verifyWebhookSignature,
  type StripeInvoice,
  type StripePaidInvoice,
  type StripeRefund,
  type StripeSubscription,
  type StripeWebhookEventType,
} from '../lib/stripe.js';
import { sendEmail } from '../lib/email.js';
import { logProductEvent } from '../lib/events.js';
import { beginDomainGrace, resumeDomainsAfterUpgrade } from '../lib/custom-domains.js';
import { structuredError } from '../lib/api-response.js';
import {
  PERSONAL_ORG_PREFIX,
  canManageOrg,
  effectiveOrgPlan,
  findOrgForMember,
  findOrgForMemberById,
  personalOrgId,
} from '../lib/orgs.js';

const billing = new Hono<{ Bindings: Env }>();

const ACTIVE_SUBSCRIPTION_STATUSES = ['active', 'trialing'];
const BLOCKING_CHECKOUT_SUBSCRIPTION_STATUSES = ['active', 'trialing', 'past_due'];
const INACTIVE_SUBSCRIPTION_STATUSES = ['past_due', 'unpaid', 'canceled', 'incomplete_expired'];
const TERMINAL_SUBSCRIPTION_STATUSES = ['canceled', 'incomplete_expired'];
const HANDLED_STRIPE_WEBHOOK_EVENTS: ReadonlySet<string> = new Set(STRIPE_WEBHOOK_EVENTS);
const DUPLICATE_CLEANUP_SCOPE = 'duplicate-subscription';
const ORG_STORED_SUBSCRIPTION_SCOPE = 'org-stored-subscription';
const DUPLICATE_METADATA_KEY = 'vanish_duplicate_of';
const DUPLICATE_AT_METADATA_KEY = 'vanish_duplicate_at';
const CANCEL_CLOCK_SKEW_SECONDS = 60;
const NEEDS_MANUAL_TTL_DAYS = 30;
const AWAITING_SETTLEMENT_TTL_DAYS = 90;

type OpsAlertKind =
  | 'duplicate_subscription_refund_failed'
  | 'duplicate_subscription_refund_pending'
  | 'duplicate_subscription_cancel_failed'
  | 'duplicate_subscription_promote_marker_failed'
  | 'stripe_404_sanity_check_failed';
const STRIPE_CALL_TIMEOUT_MS = 5_000;
const RESEND_CALL_TIMEOUT_MS = 5_000;
const WEBHOOK_DEADLINE_MS = 20_000;
const RESEND_MAX_RECIPIENTS = 50;
const ZERO_DECIMAL_CURRENCIES = new Set([
  'bif', 'clp', 'djf', 'gnf', 'jpy', 'kmf', 'krw', 'mga',
  'pyg', 'rwf', 'ugx', 'vnd', 'vuv', 'xaf', 'xof', 'xpf',
]);

type PendingDuplicateCleanup = {
  org_id: string;
  kept_subscription_id: string;
  duplicate_subscription_id: string;
  paid_tier: PaidTier;
  state: 'pending' | 'promote_pending' | 'needs_manual';
  awaiting_settlement?: boolean;
  invoice_id?: string | null;
  payment_intent_id?: string | null;
  amount?: number;
  currency?: string;
  cancelled_at_unix?: number | null;
  error_code?: string;
};

type BillingRunContext = {
  deadlineMs: number;
  backgroundTasks: Array<() => Promise<void>>;
};

class StripeSanityCheckError extends Error {
  readonly org: BillingOrgRecord;
  readonly subscriptionId: string;
  readonly customerId: string | null;

  constructor(
    org: BillingOrgRecord,
    subscriptionId: string,
    customerId: string | null,
    message: string,
  ) {
    super(message);
    this.name = 'StripeSanityCheckError';
    this.org = org;
    this.subscriptionId = subscriptionId;
    this.customerId = customerId;
  }
}

type BillingOrgRecord = Pick<
  Org,
  'id' | 'slug' | 'name' | 'plan' | 'personal' | 'stripe_customer_id' | 'stripe_subscription_id'
>;

type MemberBillingOrg = BillingOrgRecord & { role: OrgRole };

type StripeSubscriptionPayload = {
  id?: unknown;
  status?: unknown;
  customer?: unknown;
  metadata?: unknown;
};

type BillingContext = Context<{ Bindings: Env }>;

/**
 * GET/POST /billing/checkout - Create a Stripe Checkout session for an organization.
 * Targets the org named by `org` (query param or JSON body) or the active org.
 * Only org owners and admins may start a checkout.
 * GET redirects for the CLI; POST returns JSON for the dashboard/API.
 */
billing.on(['GET', 'POST'], '/billing/checkout', async (c) => {
  const resolved = await resolveBillingOrg(c, 'Authentication required. Run: vanish login');
  if (!resolved.ok) {
    return resolved.response;
  }
  const { user, org: targetOrg, body } = resolved;

  if (body.tier !== undefined && typeof body.tier !== 'string') {
    return c.json({ error: 'Unknown plan. Choose pro.' }, 400);
  }
  const rawTier = c.req.query('tier') ?? (typeof body.tier === 'string' ? body.tier : undefined);
  const requestedTier = readCheckoutTier(rawTier);
  if (!requestedTier) {
    return c.json({ error: 'Unknown plan. Choose pro.' }, 400);
  }

  const effectivePlan = effectiveOrgPlan(c.env, targetOrg);
  if (effectivePlan === 'unlimited') {
    return c.json(
      structuredError(
        'org_unlimited',
        `Organization "${targetOrg.slug}" is on the Unlimited plan and cannot start a paid checkout.`,
        400,
      ),
      400,
    );
  }
  if (effectivePlan === requestedTier) {
    return c.json(
      { error: `Already on ${planName(requestedTier)} tier`, tier: requestedTier, org: targetOrg.slug },
      400,
    );
  }
  const priceId = c.env.STRIPE_PRO_PRICE_ID_EUR_10;
  if (!c.env.STRIPE_SECRET_KEY || !priceId) {
    return c.json({ error: 'Stripe not configured' }, 503);
  }

  const runCtx = createBillingRunContext();
  const stripe = createStripeClient(c.env.STRIPE_SECRET_KEY, runCtx.deadlineMs);
  if (targetOrg.stripe_subscription_id) {
    let stillBlocksCheckout: boolean;
    try {
      stillBlocksCheckout = await reconcileStoredSubscriptionForCheckout(c.env, stripe, targetOrg);
    } catch (err) {
      if (err instanceof StripeSanityCheckError) {
        return await handleStripeSanityCheckFailure(c, err, runCtx);
      }
      throw err;
    }
    if (stillBlocksCheckout) {
      return c.json(
        {
          error: 'Use Manage billing to change an existing subscription.',
          tier: effectivePlan,
          org: targetOrg.slug,
          manageBilling: true,
        },
        409,
      );
    }
  }

  const { customerId, reused } = await ensureOrgStripeCustomer(c.env, stripe, targetOrg, user);

  if (reused) {
    // Refuse if Stripe already has an active, trialing, or past_due subscription for this org.
    const existingSubs = await stripe.listCustomerSubscriptions(customerId);
    const blockingSub = existingSubs.find(sub => BLOCKING_CHECKOUT_SUBSCRIPTION_STATUSES.includes(sub.status));
    if (blockingSub) {
      return c.json(
        {
          error: 'Use Manage billing to change an existing subscription.',
          tier: effectivePlan,
          org: targetOrg.slug,
          manageBilling: true,
        },
        409,
      );
    }

    // Return an existing open, unexpired Checkout session instead of creating a duplicate one.
    const openSessions = await stripe.listOpenCheckoutSessions(customerId);
    const nowMs = Date.now();
    const openSession = openSessions.find(
      session => session.status === 'open' && Boolean(session.url) && (session.expires_at === 0 || session.expires_at * 1000 > nowMs),
    );
    if (openSession?.url) {
      return c.req.method === 'POST' ? c.json({ url: openSession.url }) : c.redirect(openSession.url);
    }
  }

  const baseUrl = c.env.BASE_URL;
  const session = await stripe.createCheckoutSession({
    priceId,
    customerId,
    metadata: { org_id: targetOrg.id, vanish_tier: requestedTier },
    successUrl: `${baseUrl}/billing/success?tier=${requestedTier}`,
    cancelUrl: `${baseUrl}/billing/cancel`,
  });

  await logProductEvent(c.env, {
    name: 'upgrade_clicked',
    userId: user.id,
    properties: {
      tier: effectivePlan,
      target_tier: requestedTier,
      checkout_provider: 'stripe',
    },
  });

  return c.req.method === 'POST' ? c.json({ url: session.url }) : c.redirect(session.url);
});

async function createBillingPortalUrl(c: BillingContext): Promise<
  { ok: true; url: string } | { ok: false; response: Response }
> {
  const resolved = await resolveBillingOrg(c, 'Authentication required');
  if (!resolved.ok) {
    return resolved;
  }
  const { org: targetOrg } = resolved;

  if (!targetOrg.stripe_customer_id) {
    return {
      ok: false,
      response: c.json({ error: 'No billing account found. Upgrade first: vanish upgrade' }, 400),
    };
  }

  if (!c.env.STRIPE_SECRET_KEY) {
    return { ok: false, response: c.json({ error: 'Stripe not configured' }, 503) };
  }

  const stripe = new StripeClient(c.env.STRIPE_SECRET_KEY);

  const session = await stripe.createPortalSession({
    customerId: targetOrg.stripe_customer_id,
    returnUrl: c.env.BASE_URL + '/dashboard#billing',
  });

  return { ok: true, url: session.url };
}

/**
 * GET /billing/portal - Redirect to Stripe Customer Portal.
 * Accepts optional ?org=<slug|"personal">; defaults to the active org.
 * Requires owner/admin access on the target org + existing Stripe customer.
 */
billing.get('/billing/portal', async (c) => {
  const result = await createBillingPortalUrl(c);
  if (!result.ok) {
    return result.response;
  }

  return c.redirect(result.url);
});

/**
 * POST /billing/portal - Create a Stripe Customer Portal session.
 * Accepts optional ?org=<slug|"personal"> or JSON { org }; defaults to the active org.
 * Used by the dashboard so API keys stay in Authorization headers, not URLs.
 */
billing.post('/billing/portal', async (c) => {
  const result = await createBillingPortalUrl(c);
  if (!result.ok) {
    return result.response;
  }

  return c.json({ url: result.url });
});

/**
 * GET /billing/success - Shown after successful checkout.
 */
billing.get('/billing/success', (c) => {
  const tier = readCheckoutTier(c.req.query('tier')) || 'pro';
  const limits = TIER_LIMITS[tier];
  const storageGb = Math.round(limits.maxTotalStorage / (1024 * 1024 * 1024));
  return c.html(`<!DOCTYPE html>
<html><head><title>vanish - Upgrade successful</title>
<style>
  body { font-family: -apple-system, system-ui, sans-serif; max-width: 600px; margin: 80px auto; padding: 0 20px; text-align: center; }
</style></head>
<body>
  <h1>Welcome to ${planName(tier)}!</h1>
  <p>Your organization has been upgraded. You now have:</p>
  <ul style="text-align:left;display:inline-block;">
    <li>${storageGb} GB total storage</li>
    <li>Up to ${limits.maxCustomExpiryDays} days retention</li>
    <li>${limits.rateLimit} requests/hour</li>
  </ul>
  <p>You can close this tab and continue using <code>vanish</code>.</p>
</body></html>`);
});

/**
 * GET /billing/cancel - Shown when checkout is cancelled.
 */
billing.get('/billing/cancel', (c) => {
  return c.html(`<!DOCTYPE html>
<html><head><title>vanish - Checkout cancelled</title>
<style>
  body { font-family: -apple-system, system-ui, sans-serif; max-width: 600px; margin: 80px auto; padding: 0 20px; text-align: center; }
</style></head>
<body>
  <h1>Checkout cancelled</h1>
  <p>No worries! You can upgrade anytime by running <code>vanish upgrade</code>.</p>
</body></html>`);
});

/**
 * GET /billing/portal-return - Return page after leaving Stripe portal.
 */
billing.get('/billing/portal-return', (c) => {
  return c.html(`<!DOCTYPE html>
<html><head><title>vanish - Billing</title>
<style>
  body { font-family: -apple-system, system-ui, sans-serif; max-width: 600px; margin: 80px auto; padding: 0 20px; text-align: center; }
</style></head>
<body>
  <h1>Billing updated</h1>
  <p>Your billing changes have been saved.</p>
  <p><a href="/dashboard#billing">Back to dashboard</a></p>
</body></html>`);
});

/**
 * POST /webhooks/stripe - Handle Stripe webhook events for organizations.
 * Events handled:
 *   - checkout.session.completed: verify live subscription, link to org, activate paid tier (cancelling duplicates)
 *   - customer.subscription.created: reconcile active subscription state
 *   - customer.subscription.deleted: record cancellation, downgrade matching org to Free and begin domain grace
 *   - customer.subscription.updated: handle status changes
 */
billing.post('/webhooks/stripe', async (c) => {
  if (!c.env.STRIPE_WEBHOOK_SECRET) {
    return c.json({ error: 'Webhook secret not configured' }, 503);
  }

  const sigHeader = c.req.header('Stripe-Signature');
  if (!sigHeader) {
    return c.json({ error: 'Missing Stripe-Signature header' }, 400);
  }

  const body = await c.req.text();

  const isValid = await verifyWebhookSignature(
    body,
    sigHeader,
    c.env.STRIPE_WEBHOOK_SECRET,
  );

  if (!isValid) {
    return c.json({ error: 'Invalid signature' }, 400);
  }

  let event: {
    type?: unknown;
    data?: { object?: Record<string, unknown> };
  };
  try {
    event = JSON.parse(body) as {
      type?: unknown;
      data?: { object?: Record<string, unknown> };
    };
  } catch {
    return c.json({ error: 'Invalid webhook payload' }, 400);
  }

  const eventObject = event.data?.object;
  if (!eventObject || typeof eventObject !== 'object') {
    return c.json({ received: true });
  }

  const runCtx = createBillingRunContext();

  if (typeof event.type !== 'string' || !HANDLED_STRIPE_WEBHOOK_EVENTS.has(event.type)) {
    return c.json({ received: true });
  }
  const eventType = event.type as StripeWebhookEventType;

  try {
    switch (eventType) {
      case 'checkout.session.completed': {
        const session = eventObject;
        const paidTier = readMetadataTier(session.metadata) || 'pro';
        const customerId = typeof session.customer === 'string' ? session.customer : '';
        const subscriptionId = typeof session.subscription === 'string' ? session.subscription : '';

        if (!customerId || !subscriptionId) {
          console.error('Webhook: checkout.session.completed missing customer or subscription');
          break;
        }

        const pendingDuplicate = await findPendingDuplicateCleanup(c.env, subscriptionId);
        if (pendingDuplicate) {
          if (pendingDuplicate.state === 'needs_manual') {
            console.warn(
              `Webhook: duplicate subscription ${redactIdentifier(subscriptionId)} marked needs_manual; skipping retry`,
            );
            break;
          }
          if (!c.env.STRIPE_SECRET_KEY) {
            return c.json({ error: 'Stripe not configured' }, 503);
          }
          await resumePendingDuplicateCleanup(c.env, pendingDuplicate, runCtx);
          break;
        }

        if (await isSubscriptionRecordedCancelled(c.env, subscriptionId)) {
          console.log(`Webhook: ignoring checkout.session.completed for already-cancelled subscription ${redactIdentifier(subscriptionId)}`);
          break;
        }

        const targetOrg = await resolveOrgFromMetadata(c.env, session.metadata);
        if (!targetOrg) {
          console.error('Webhook: checkout.session.completed could not be linked to an org');
          break;
        }

        if (isOrgUnlimited(c.env, targetOrg)) {
          console.log(`Webhook: ignoring checkout.session.completed for unlimited org ${redactIdentifier(targetOrg.id)}`);
          break;
        }

        if (!c.env.STRIPE_SECRET_KEY) {
          return c.json({ error: 'Stripe not configured' }, 503);
        }

        await activateOrgSubscription(c.env, targetOrg, customerId, subscriptionId, paidTier, runCtx);
        break;
      }

      case 'customer.subscription.created':
      case 'customer.subscription.updated': {
        const subscription = eventObject as StripeSubscriptionPayload;
        const outcome = await reconcileSubscription(c.env, subscription, runCtx);
        if (!outcome.ok) {
          return c.json({ error: outcome.error }, outcome.status);
        }
        break;
      }

      case 'customer.subscription.deleted': {
        const subscription = eventObject as StripeSubscriptionPayload;
        await downgradeSubscription(c.env, subscription, 'canceled', true);
        break;
      }

      case 'invoice.paid': {
        const invoiceId = typeof eventObject.id === 'string' ? eventObject.id : '';
        const subscriptionId = readWebhookInvoiceSubscriptionId(eventObject);
        const paymentIntentId = readWebhookObjectId(eventObject.payment_intent);
        const outcome = await handleAwaitingSettlementWebhook(
          c.env,
          { subscriptionId, invoiceId, paymentIntentId },
          runCtx,
        );
        if (!outcome.ok) {
          return c.json({ error: outcome.error }, outcome.status);
        }
        break;
      }

      case 'payment_intent.succeeded': {
        const paymentIntentId = typeof eventObject.id === 'string' ? eventObject.id : '';
        const invoiceId = readWebhookObjectId(eventObject.invoice);
        const outcome = await handleAwaitingSettlementWebhook(
          c.env,
          { subscriptionId: '', invoiceId, paymentIntentId },
          runCtx,
        );
        if (!outcome.ok) {
          return c.json({ error: outcome.error }, outcome.status);
        }
        break;
      }

      default: {
        const _exhaustive: never = eventType;
        void _exhaustive;
        break;
      }
    }
  } catch (err) {
    if (err instanceof StripeSanityCheckError) {
      return await handleStripeSanityCheckFailure(c, err, runCtx);
    }
    throw err;
  }

  flushBackgroundTasks(c, runCtx);
  return c.json({ received: true });
});

export default billing;

async function resolveBillingOrg(
  c: BillingContext,
  unauthMessage: string,
): Promise<
  | { ok: true; user: User; org: MemberBillingOrg; body: Record<string, unknown> }
  | { ok: false; response: Response }
> {
  if (c.env.SELF_HOSTED === 'true') {
    return { ok: false, response: c.json({ error: 'Billing is not available on self-hosted instances' }, 404) };
  }

  const user = c.get('user');
  if (!user) {
    return { ok: false, response: c.json({ error: unauthMessage }, 401) };
  }

  if (c.get('apiKeyKind') === 'service') {
    return {
      ok: false,
      response: c.json(structuredError('service_key_forbidden', 'Service keys cannot manage billing', 403), 403),
    };
  }

  let body: Record<string, unknown> = {};
  if (c.req.method === 'POST') {
    const parsed = await readOptionalJsonObject(c.req.raw);
    if (!parsed.ok) {
      return { ok: false, response: c.json(structuredError('invalid_json', 'Invalid JSON body', 400), 400) };
    }
    body = parsed.value;
  }

  if (body.org !== undefined && typeof body.org !== 'string') {
    return { ok: false, response: c.json(structuredError('invalid_org', 'org must be a string', 400), 400) };
  }

  const queryOrg = c.req.query('org')?.trim() || '';
  const bodyOrg = typeof body.org === 'string' ? body.org.trim() : '';
  const orgParam = queryOrg || bodyOrg;

  const activeOrg = c.get('org');
  const targetOrg = orgParam
    ? await findOrgForMember(c.env, user.id, orgParam)
    : activeOrg
      ? await findOrgForMemberById(c.env, user.id, activeOrg.id)
      : await findOrgForMember(c.env, user.id, 'personal');

  if (!targetOrg) {
    return { ok: false, response: c.json(structuredError('org_not_found', 'Org not found', 404), 404) };
  }

  if (!canManageOrg(targetOrg.role)) {
    return {
      ok: false,
      response: c.json(
        structuredError('org_admin_required', 'Only org owners and admins can manage billing', 403),
        403,
      ),
    };
  }

  return { ok: true, user, org: targetOrg, body };
}

async function ensureOrgStripeCustomer(
  env: Env,
  stripe: StripeClient,
  org: BillingOrgRecord,
  user: User,
): Promise<{ customerId: string; reused: boolean }> {
  if (org.stripe_customer_id) {
    return { customerId: org.stripe_customer_id, reused: true };
  }

  const created = await stripe.createCustomer({
    email: user.email || undefined,
    name: org.name,
    metadata: { org_id: org.id },
  });

  const saved = await env.DB.prepare(`
    UPDATE orgs
    SET stripe_customer_id = ?, updated_at = datetime('now')
    WHERE id = ? AND stripe_customer_id IS NULL
  `).bind(created.id, org.id).run();

  if ((saved.meta?.changes ?? 0) > 0) {
    return { customerId: created.id, reused: false };
  }

  const refreshed = await findOrgById(env, org.id);
  if (refreshed?.stripe_customer_id) {
    return { customerId: refreshed.stripe_customer_id, reused: true };
  }
  return { customerId: created.id, reused: false };
}

async function reconcileSubscription(
  env: Env,
  subscription: StripeSubscriptionPayload,
  runCtx: BillingRunContext,
): Promise<{ ok: true } | { ok: false; status: 503; error: string }> {
  const subscriptionId = typeof subscription.id === 'string' ? subscription.id : '';
  const customerId = typeof subscription.customer === 'string' ? subscription.customer : '';
  const status = typeof subscription.status === 'string' ? subscription.status : '';

  if (!subscriptionId || !status) {
    console.error('Webhook: subscription event missing id or status');
    return { ok: true };
  }

  if (ACTIVE_SUBSCRIPTION_STATUSES.includes(status)) {
    if (!customerId) {
      console.error(`Webhook: active subscription ${redactIdentifier(subscriptionId)} missing customer`);
      return { ok: true };
    }

    const pendingDuplicate = await findPendingDuplicateCleanup(env, subscriptionId);
    if (pendingDuplicate) {
      if (pendingDuplicate.state === 'needs_manual') {
        console.warn(
          `Webhook: duplicate subscription ${redactIdentifier(subscriptionId)} marked needs_manual; skipping retry`,
        );
        return { ok: true };
      }
      if (!env.STRIPE_SECRET_KEY) {
        return { ok: false, status: 503, error: 'Stripe not configured' };
      }
      await resumePendingDuplicateCleanup(env, pendingDuplicate, runCtx);
      return { ok: true };
    }

    if (await isSubscriptionRecordedCancelled(env, subscriptionId)) {
      console.log(`Webhook: ignoring active event for already-cancelled subscription ${redactIdentifier(subscriptionId)}`);
      return { ok: true };
    }

    const org = await findOrgForActiveSubscription(env, subscription);
    if (!org) {
      console.error(`Webhook: active subscription ${redactIdentifier(subscriptionId)} could not be linked to an org`);
      return { ok: true };
    }

    if (isOrgUnlimited(env, org)) {
      console.log(`Webhook: ignoring active subscription ${redactIdentifier(subscriptionId)} for unlimited org ${redactIdentifier(org.id)}`);
      return { ok: true };
    }

    if (!env.STRIPE_SECRET_KEY) {
      return { ok: false, status: 503, error: 'Stripe not configured' };
    }

    const paidTier = readMetadataTier(subscription.metadata) || 'pro';
    await activateOrgSubscription(env, org, customerId, subscriptionId, paidTier, runCtx);
    return { ok: true };
  }

  if (INACTIVE_SUBSCRIPTION_STATUSES.includes(status)) {
    await downgradeSubscription(env, subscription, status, false);
  }
  return { ok: true };
}

async function findOrgForActiveSubscription(
  env: Env,
  subscription: StripeSubscriptionPayload,
): Promise<BillingOrgRecord | null> {
  const subscriptionId = typeof subscription.id === 'string' ? subscription.id : '';

  if (subscriptionId) {
    const bySubscription = await findOrgBySubscriptionId(env, subscriptionId);
    if (bySubscription) {
      return bySubscription;
    }
  }

  // Only match via explicit subscription metadata (org_id or legacy user_id);
  // never match an org by stripe_customer_id alone for upgrades.
  return resolveOrgFromMetadata(env, subscription.metadata);
}

async function resolveOrgFromMetadata(env: Env, metadata: unknown): Promise<BillingOrgRecord | null> {
  const orgId = readMetadataOrgId(metadata);
  if (orgId) {
    return findOrgById(env, orgId);
  }

  const userId = readMetadataUserId(metadata);
  if (userId) {
    return findOrgById(env, personalOrgId(userId));
  }

  return null;
}

async function findOrgById(env: Env, orgId: string): Promise<BillingOrgRecord | null> {
  return env.DB.prepare(`
    SELECT id, slug, name, plan, personal, stripe_customer_id, stripe_subscription_id
    FROM orgs
    WHERE id = ?
  `).bind(orgId).first<BillingOrgRecord>();
}

async function findOrgBySubscriptionId(env: Env, subscriptionId: string): Promise<BillingOrgRecord | null> {
  return env.DB.prepare(`
    SELECT id, slug, name, plan, personal, stripe_customer_id, stripe_subscription_id
    FROM orgs
    WHERE stripe_subscription_id = ?
  `).bind(subscriptionId).first<BillingOrgRecord>();
}

function isOrgUnlimited(env: Env, org: Pick<BillingOrgRecord, 'slug' | 'plan'>): boolean {
  return effectiveOrgPlan(env, org) === 'unlimited';
}

function createBillingRunContext(): BillingRunContext {
  return {
    deadlineMs: Date.now() + WEBHOOK_DEADLINE_MS,
    backgroundTasks: [],
  };
}

function createStripeClient(secretKey: string, deadlineMs: number): StripeClient {
  return new StripeClient(secretKey, {
    timeoutMs: STRIPE_CALL_TIMEOUT_MS,
    deadlineMs,
  });
}

function remainingCallTimeoutMs(deadlineMs: number, maxMs: number): number | null {
  const remaining = deadlineMs - Date.now();
  if (remaining <= 0) {
    return null;
  }
  return Math.min(maxMs, remaining);
}

function flushBackgroundTasks(c: BillingContext, runCtx: BillingRunContext): void {
  if (runCtx.backgroundTasks.length === 0) {
    return;
  }
  const tasks = runCtx.backgroundTasks.splice(0, runCtx.backgroundTasks.length);
  const runner = Promise.allSettled(
    tasks.map(async (task) => {
      try {
        await task();
      } catch (err) {
        console.error(
          'Background billing task failed:',
          err instanceof Error ? err.message : String(err),
        );
      }
    }),
  );
  try {
    c.executionCtx.waitUntil(runner);
  } catch {
    // No ExecutionContext (e.g. direct app.request()); runner still executes.
  }
}

async function recordOpsAlert(
  env: Env,
  alert: {
    id: string;
    kind: OpsAlertKind;
    orgId: string;
    keptSubscriptionId?: string;
    duplicateSubscriptionId?: string;
    subscriptionId?: string;
    customerId?: string | null;
    invoiceId?: string;
    errorCode?: string;
    amount?: number;
    currency?: string;
  },
): Promise<void> {
  await env.DB.prepare(`
    INSERT OR IGNORE INTO events (id, name, user_id, site_id, upload_id, properties)
    VALUES (?, 'ops_alert', NULL, NULL, NULL, ?)
  `).bind(
    alert.id,
    JSON.stringify({
      kind: alert.kind,
      org_id: alert.orgId,
      ...(alert.keptSubscriptionId ? { kept_subscription_id: alert.keptSubscriptionId } : {}),
      ...(alert.duplicateSubscriptionId ? { duplicate_subscription_id: alert.duplicateSubscriptionId } : {}),
      ...(alert.subscriptionId ? { subscription_id: alert.subscriptionId } : {}),
      ...(alert.customerId ? { customer_id: alert.customerId } : {}),
      ...(alert.invoiceId ? { invoice_id: alert.invoiceId } : {}),
      ...(alert.errorCode ? { error_code: alert.errorCode } : {}),
      ...(alert.amount !== undefined ? { amount: alert.amount } : {}),
      ...(alert.currency ? { currency: alert.currency } : {}),
      recorded_at: new Date().toISOString(),
    }),
  ).run();
}

async function acknowledgeOpsAlert(env: Env, id: string): Promise<void> {
  await env.DB.prepare(`
    UPDATE events
    SET properties = json_set(properties, '$.acknowledged_at', ?)
    WHERE id = ? AND name = 'ops_alert'
  `).bind(new Date().toISOString(), id).run();
}

async function handleStripeSanityCheckFailure(
  c: BillingContext,
  err: StripeSanityCheckError,
  runCtx: BillingRunContext,
): Promise<Response> {
  console.error(
    `Stripe 404 sanity check failed for org ${redactIdentifier(err.org.id)} / sub ${redactIdentifier(err.subscriptionId)}: ${err.message}`,
  );
  await recordOpsAlert(c.env, {
    id: `ops_alert:stripe_404_sanity:${err.org.id}:${err.subscriptionId}`,
    kind: 'stripe_404_sanity_check_failed',
    orgId: err.org.id,
    subscriptionId: err.subscriptionId,
    customerId: err.customerId,
  });
  runCtx.backgroundTasks.push(() => sendOpsSanityAlertEmail(c.env, err, runCtx.deadlineMs));
  flushBackgroundTasks(c, runCtx);
  return c.json({ error: 'Stripe subscription lookup could not be verified' }, 500);
}

/**
 * Before treating a Stripe 404 on a subscription lookup as final (which marks it
 * cancelled or clears/downgrades state), verify the same STRIPE_SECRET_KEY can
 * read the org's Stripe customer. A wrong-mode or rotated key will fail this
 * check so we return 500 + alert ops without mutating org state.
 */
async function verifySubscriptionNotFoundSanity(
  stripe: StripeClient,
  org: BillingOrgRecord,
  subscriptionId: string,
  fallbackCustomerId: string | null,
): Promise<void> {
  const customerId = org.stripe_customer_id || fallbackCustomerId;
  if (!customerId) {
    throw new StripeSanityCheckError(
      org,
      subscriptionId,
      null,
      'Missing Stripe customer id for 404 sanity check',
    );
  }

  try {
    await stripe.getCustomer(customerId);
  } catch (err) {
    throw new StripeSanityCheckError(
      org,
      subscriptionId,
      customerId,
      err instanceof Error ? err.message : String(err),
    );
  }
}

/**
 * Verify live subscription state with Stripe, guard against cancelled/stale
 * events and duplicate active subscriptions, and activate the org's paid plan.
 */
async function activateOrgSubscription(
  env: Env,
  org: BillingOrgRecord,
  customerId: string,
  subscriptionId: string,
  paidTier: PaidTier,
  runCtx: BillingRunContext,
): Promise<void> {
  const pendingDuplicate = await findPendingDuplicateCleanup(env, subscriptionId);
  if (pendingDuplicate) {
    if (pendingDuplicate.state === 'needs_manual') {
      console.warn(
        `Webhook: duplicate subscription ${redactIdentifier(subscriptionId)} marked needs_manual; skipping retry`,
      );
      return;
    }
    await resumePendingDuplicateCleanup(env, pendingDuplicate, runCtx);
    return;
  }

  if (await isSubscriptionRecordedCancelled(env, subscriptionId)) {
    console.log(`Webhook: ignoring active event for already-cancelled subscription ${redactIdentifier(subscriptionId)}`);
    return;
  }

  const stripe = createStripeClient(env.STRIPE_SECRET_KEY!, runCtx.deadlineMs);
  let liveSub: StripeSubscription;
  try {
    liveSub = await stripe.getSubscription(subscriptionId);
  } catch (err) {
    if (isStripeNotFoundError(err)) {
      await verifySubscriptionNotFoundSanity(stripe, org, subscriptionId, customerId);
      await recordCancelledSubscription(env, subscriptionId, org.id);
      await downgradeSubscription(
        env,
        { id: subscriptionId, customer: customerId, status: 'canceled' },
        'canceled',
        true,
      );
      console.warn(
        `Webhook: ignoring active event for missing Stripe subscription ${redactIdentifier(subscriptionId)} (404)`,
      );
      return;
    }
    throw err;
  }

  const liveStatus = liveSub.status;
  const resolvedCustomerId = liveSub.customer || customerId;

  if (!ACTIVE_SUBSCRIPTION_STATUSES.includes(liveStatus)) {
    // Only finish duplicate cleanup on an already-cancelled subscription when
    // there is durable proof that Vanish itself cancelled it as a duplicate
    // (either the D1 pending row handled above, or Stripe metadata
    // vanish_duplicate_of stamped before cancellation) AND the subscription was
    // never promoted or stored as the org's own subscription.
    if (liveStatus === 'canceled') {
      const stampedKeptId = liveSub.metadata[DUPLICATE_METADATA_KEY]?.trim() || '';
      if (stampedKeptId && stampedKeptId !== subscriptionId) {
        const currentOrg = await findOrgById(env, org.id);
        if (
          currentOrg &&
          !isOrgUnlimited(env, currentOrg) &&
          !(await hasSubscriptionBeenStoredOrPromoted(env, currentOrg, subscriptionId))
        ) {
          const cancelCutoffUnix = computeCancelCutoffUnix(
            liveSub.canceled_at,
            parsePositiveUnix(liveSub.metadata[DUPLICATE_AT_METADATA_KEY]),
          );
          await handleDuplicateSubscription(
            env,
            stripe,
            currentOrg,
            stampedKeptId,
            subscriptionId,
            paidTier,
            runCtx,
            { alreadyCancelledInStripe: true, cancelCutoffUnix },
          );
          return;
        }
      }
    }

    if (TERMINAL_SUBSCRIPTION_STATUSES.includes(liveStatus)) {
      await recordCancelledSubscription(env, subscriptionId, org.id);
      await downgradeSubscription(
        env,
        { id: subscriptionId, customer: resolvedCustomerId, status: liveStatus },
        liveStatus,
        true,
      );
    } else if (INACTIVE_SUBSCRIPTION_STATUSES.includes(liveStatus)) {
      await downgradeSubscription(
        env,
        { id: subscriptionId, customer: resolvedCustomerId, status: liveStatus },
        liveStatus,
        false,
      );
    }
    console.log(
      `Webhook: ignoring active event for subscription ${redactIdentifier(subscriptionId)} (live Stripe status: ${liveStatus})`,
    );
    return;
  }

  const currentOrg = await findOrgById(env, org.id);
  if (!currentOrg || isOrgUnlimited(env, currentOrg)) {
    return;
  }

  // Never overwrite an active, trialing, or past_due stored subscription with a
  // different subscription id: keep the first and cancel + refund the duplicate.
  if (currentOrg.stripe_subscription_id && currentOrg.stripe_subscription_id !== subscriptionId) {
    const storedHoldingSlot = await isStoredSubscriptionHoldingSlot(
      env,
      stripe,
      currentOrg,
      resolvedCustomerId,
    );
    if (storedHoldingSlot) {
      await handleDuplicateSubscription(
        env,
        stripe,
        currentOrg,
        currentOrg.stripe_subscription_id,
        subscriptionId,
        paidTier,
        runCtx,
        { alreadyCancelledInStripe: false, cancelCutoffUnix: null },
      );
      return;
    }
  }

  const alreadyRecorded =
    currentOrg.plan === paidTier &&
    currentOrg.stripe_customer_id === resolvedCustomerId &&
    currentOrg.stripe_subscription_id === subscriptionId;

  if (!alreadyRecorded) {
    const updated = currentOrg.stripe_subscription_id && currentOrg.stripe_subscription_id !== subscriptionId
      ? await env.DB.prepare(`
          UPDATE orgs
          SET stripe_customer_id = ?, stripe_subscription_id = ?, plan = ?, updated_at = datetime('now')
          WHERE id = ? AND plan != 'unlimited' AND stripe_subscription_id = ?
        `).bind(resolvedCustomerId, subscriptionId, paidTier, currentOrg.id, currentOrg.stripe_subscription_id).run()
      : await env.DB.prepare(`
          UPDATE orgs
          SET stripe_customer_id = ?, stripe_subscription_id = ?, plan = ?, updated_at = datetime('now')
          WHERE id = ? AND plan != 'unlimited' AND (stripe_subscription_id IS NULL OR stripe_subscription_id = ?)
        `).bind(resolvedCustomerId, subscriptionId, paidTier, currentOrg.id, subscriptionId).run();

    if ((updated.meta?.changes ?? 0) === 0) {
      const winner = await findOrgById(env, currentOrg.id);
      if (
        winner &&
        !isOrgUnlimited(env, winner) &&
        winner.stripe_subscription_id &&
        winner.stripe_subscription_id !== subscriptionId
      ) {
        await handleDuplicateSubscription(
          env,
          stripe,
          winner,
          winner.stripe_subscription_id,
          subscriptionId,
          paidTier,
          runCtx,
          { alreadyCancelledInStripe: false, cancelCutoffUnix: null },
        );
      }
      return;
    }
  }

  await recordOrgStoredSubscription(env, currentOrg.id, subscriptionId);
  await resumeDomainsAfterUpgrade(env, currentOrg.id);

  if (alreadyRecorded) {
    return;
  }

  const personalUserId =
    currentOrg.personal === 1 && currentOrg.id.startsWith(PERSONAL_ORG_PREFIX)
      ? currentOrg.id.slice(PERSONAL_ORG_PREFIX.length)
      : null;

  await logProductEvent(env, {
    name: 'upgrade_completed',
    userId: personalUserId,
    properties: {
      tier: paidTier,
      checkout_provider: 'stripe',
      subscription_status: liveStatus,
    },
  });

  console.log(`Subscription ${redactIdentifier(subscriptionId)} status ${liveStatus} - org ${redactIdentifier(currentOrg.id)} set to ${paidTier}`);
}

/**
 * Verify a stored stripe_subscription_id before blocking checkout with 409.
 * If Stripe reports 404 (after verifying the same key can read the org's customer)
 * or a terminal status (or it is already recorded cancelled), clear the stale
 * subscription reference and allow checkout to proceed.
 */
async function reconcileStoredSubscriptionForCheckout(
  env: Env,
  stripe: StripeClient,
  org: BillingOrgRecord,
): Promise<boolean> {
  const storedId = org.stripe_subscription_id;
  if (!storedId) {
    return false;
  }

  if (await isSubscriptionRecordedCancelled(env, storedId)) {
    await clearStaleOrgSubscriptionId(env, org.id, storedId);
    return false;
  }

  let storedSub: StripeSubscription;
  try {
    storedSub = await stripe.getSubscription(storedId);
  } catch (err) {
    if (isStripeNotFoundError(err)) {
      await verifySubscriptionNotFoundSanity(stripe, org, storedId, null);
      await recordCancelledSubscription(env, storedId, org.id);
      await clearStaleOrgSubscriptionId(env, org.id, storedId);
      return false;
    }
    throw err;
  }

  if (TERMINAL_SUBSCRIPTION_STATUSES.includes(storedSub.status)) {
    await recordCancelledSubscription(env, storedId, org.id);
    await clearStaleOrgSubscriptionId(env, org.id, storedId);
    return false;
  }

  return true;
}

async function clearStaleOrgSubscriptionId(
  env: Env,
  orgId: string,
  subscriptionId: string,
): Promise<void> {
  await env.DB.prepare(`
    UPDATE orgs
    SET stripe_subscription_id = NULL, updated_at = datetime('now')
    WHERE id = ? AND stripe_subscription_id = ?
  `).bind(orgId, subscriptionId).run();
}

async function isStoredSubscriptionHoldingSlot(
  env: Env,
  stripe: StripeClient,
  org: BillingOrgRecord,
  fallbackCustomerId: string | null = null,
): Promise<boolean> {
  const storedId = org.stripe_subscription_id;
  if (!storedId) {
    return false;
  }
  if (await isSubscriptionRecordedCancelled(env, storedId)) {
    return false;
  }

  let storedSub: StripeSubscription;
  try {
    storedSub = await stripe.getSubscription(storedId);
  } catch (err) {
    if (isStripeNotFoundError(err)) {
      await verifySubscriptionNotFoundSanity(stripe, org, storedId, fallbackCustomerId);
      await recordCancelledSubscription(env, storedId, org.id);
      return false;
    }
    throw err;
  }

  // active, trialing, and past_due all retain the org's subscription slot so a
  // raced duplicate cannot replace a subscription whose overdue invoice is about to be paid.
  if (BLOCKING_CHECKOUT_SUBSCRIPTION_STATUSES.includes(storedSub.status)) {
    return true;
  }
  if (TERMINAL_SUBSCRIPTION_STATUSES.includes(storedSub.status)) {
    await recordCancelledSubscription(env, storedId, org.id);
  }
  return false;
}

async function recordOrgStoredSubscription(
  env: Env,
  orgId: string,
  subscriptionId: string,
): Promise<void> {
  await env.DB.prepare(`
    INSERT OR IGNORE INTO idempotency_keys (scope, owner, idempotency_key, status, response_json, expires_at)
    VALUES (?, ?, ?, 200, ?, '9999-12-31T23:59:59.000Z')
  `).bind(
    ORG_STORED_SUBSCRIPTION_SCOPE,
    orgId,
    subscriptionId,
    JSON.stringify({ org_id: orgId, subscription_id: subscriptionId }),
  ).run();
}

async function hasSubscriptionBeenStoredOrPromoted(
  env: Env,
  org: BillingOrgRecord,
  subscriptionId: string,
): Promise<boolean> {
  if (org.stripe_subscription_id === subscriptionId) {
    return true;
  }

  const stored = await env.DB.prepare(`
    SELECT 1 AS hit
    FROM idempotency_keys
    WHERE scope = ? AND idempotency_key = ?
    LIMIT 1
  `).bind(ORG_STORED_SUBSCRIPTION_SCOPE, subscriptionId).first<{ hit: number }>();
  if (stored) {
    return true;
  }

  const promotedEvent = await env.DB.prepare(`
    SELECT 1 AS hit
    FROM events
    WHERE name = 'duplicate_subscription_promoted'
      AND (id = ? OR json_extract(properties, '$.promoted_subscription_id') = ?)
    LIMIT 1
  `).bind(`dup_promote:${org.id}:${subscriptionId}`, subscriptionId).first<{ hit: number }>();
  if (promotedEvent) {
    return true;
  }

  const promotePending = await env.DB.prepare(`
    SELECT 1 AS hit
    FROM idempotency_keys
    WHERE scope = ? AND idempotency_key = ?
      AND json_extract(response_json, '$.state') = 'promote_pending'
    LIMIT 1
  `).bind(DUPLICATE_CLEANUP_SCOPE, subscriptionId).first<{ hit: number }>();
  return Boolean(promotePending);
}

function parsePositiveUnix(value: string | undefined): number | null {
  if (!value) {
    return null;
  }
  const parsed = Number.parseInt(value.trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function computeCancelCutoffUnix(
  stripeCanceledAt: number | null,
  vanishDuplicateAt: number | null,
): number | null {
  const adjustedVanishAt = vanishDuplicateAt !== null ? vanishDuplicateAt + CANCEL_CLOCK_SKEW_SECONDS : null;
  if (stripeCanceledAt !== null && adjustedVanishAt !== null) {
    return Math.min(stripeCanceledAt, adjustedVanishAt);
  }
  return stripeCanceledAt ?? adjustedVanishAt;
}

function isInvoiceCreatedBeforeCancel(invoice: StripeInvoice, cancelCutoffUnix: number | null): boolean {
  if (cancelCutoffUnix === null || invoice.created === null) {
    return true;
  }
  return invoice.created <= cancelCutoffUnix;
}

function readWebhookObjectId(value: unknown): string {
  if (typeof value === 'string' && value.trim()) {
    return value.trim();
  }
  if (value && typeof value === 'object') {
    const id = (value as Record<string, unknown>).id;
    if (typeof id === 'string' && id.trim()) {
      return id.trim();
    }
  }
  return '';
}

function readWebhookInvoiceSubscriptionId(invoice: Record<string, unknown>): string {
  const direct = readWebhookObjectId(invoice.subscription);
  if (direct) {
    return direct;
  }
  if (invoice.parent && typeof invoice.parent === 'object') {
    const parent = invoice.parent as Record<string, unknown>;
    if (parent.subscription_details && typeof parent.subscription_details === 'object') {
      const subId = readWebhookObjectId(
        (parent.subscription_details as Record<string, unknown>).subscription,
      );
      if (subId) {
        return subId;
      }
    }
  }
  return '';
}

function parsePendingDuplicateRecord(raw: string): PendingDuplicateCleanup | null {
  try {
    const parsed = JSON.parse(raw) as Partial<PendingDuplicateCleanup>;
    if (
      typeof parsed.org_id === 'string' &&
      typeof parsed.kept_subscription_id === 'string' &&
      typeof parsed.duplicate_subscription_id === 'string'
    ) {
      const state: PendingDuplicateCleanup['state'] =
        parsed.state === 'needs_manual'
          ? 'needs_manual'
          : parsed.state === 'promote_pending'
            ? 'promote_pending'
            : 'pending';
      return {
        org_id: parsed.org_id,
        kept_subscription_id: parsed.kept_subscription_id,
        duplicate_subscription_id: parsed.duplicate_subscription_id,
        paid_tier: parsed.paid_tier === 'pro' ? 'pro' : 'pro',
        state,
        ...(parsed.awaiting_settlement === true ? { awaiting_settlement: true } : {}),
        ...(typeof parsed.invoice_id === 'string' ? { invoice_id: parsed.invoice_id } : {}),
        ...(typeof parsed.payment_intent_id === 'string' ? { payment_intent_id: parsed.payment_intent_id } : {}),
        ...(typeof parsed.amount === 'number' ? { amount: parsed.amount } : {}),
        ...(typeof parsed.currency === 'string' ? { currency: parsed.currency } : {}),
        ...(typeof parsed.cancelled_at_unix === 'number' ? { cancelled_at_unix: parsed.cancelled_at_unix } : {}),
        ...(typeof parsed.error_code === 'string' ? { error_code: parsed.error_code } : {}),
      };
    }
  } catch {
    // Ignore malformed state
  }
  return null;
}

async function findPendingDuplicateCleanup(
  env: Env,
  duplicateSubscriptionId: string,
): Promise<PendingDuplicateCleanup | null> {
  const row = await env.DB.prepare(`
    SELECT response_json
    FROM idempotency_keys
    WHERE scope = ? AND idempotency_key = ?
    LIMIT 1
  `).bind(DUPLICATE_CLEANUP_SCOPE, duplicateSubscriptionId).first<{ response_json: string }>();
  if (!row) {
    return null;
  }
  return parsePendingDuplicateRecord(row.response_json);
}

async function findAwaitingSettlementDuplicate(
  env: Env,
  lookup: { subscriptionId: string; invoiceId: string; paymentIntentId: string },
): Promise<PendingDuplicateCleanup | null> {
  if (!lookup.subscriptionId && !lookup.invoiceId && !lookup.paymentIntentId) {
    return null;
  }

  const row = await env.DB.prepare(`
    SELECT response_json
    FROM idempotency_keys
    WHERE scope = ?1
      AND json_extract(response_json, '$.awaiting_settlement') = 1
      AND (
        (?2 != '' AND idempotency_key = ?2)
        OR (?3 != '' AND json_extract(response_json, '$.invoice_id') = ?3)
        OR (?4 != '' AND json_extract(response_json, '$.payment_intent_id') = ?4)
      )
    LIMIT 1
  `).bind(
    DUPLICATE_CLEANUP_SCOPE,
    lookup.subscriptionId,
    lookup.invoiceId,
    lookup.paymentIntentId,
  ).first<{ response_json: string }>();

  if (!row) {
    return null;
  }
  return parsePendingDuplicateRecord(row.response_json);
}

async function clearPendingDuplicateCleanup(
  env: Env,
  orgId: string,
  duplicateSubscriptionId: string,
): Promise<void> {
  await env.DB.prepare(`
    DELETE FROM idempotency_keys
    WHERE scope = ? AND owner = ? AND idempotency_key = ?
  `).bind(DUPLICATE_CLEANUP_SCOPE, orgId, duplicateSubscriptionId).run();
}

async function upsertPendingDuplicateCleanup(
  env: Env,
  record: PendingDuplicateCleanup,
  options: { status: number; ttlDays: number },
): Promise<void> {
  await env.DB.prepare(`
    INSERT INTO idempotency_keys (scope, owner, idempotency_key, status, response_json, expires_at)
    VALUES (?, ?, ?, ?, ?, datetime('now', ?))
    ON CONFLICT(scope, owner, idempotency_key) DO UPDATE SET
      status = excluded.status,
      response_json = excluded.response_json,
      expires_at = excluded.expires_at
  `).bind(
    DUPLICATE_CLEANUP_SCOPE,
    record.org_id,
    record.duplicate_subscription_id,
    options.status,
    JSON.stringify(record),
    `+${options.ttlDays} days`,
  ).run();
}

async function markDuplicateCleanupNeedsManual(
  env: Env,
  orgId: string,
  keptSubscriptionId: string,
  duplicateSubscriptionId: string,
  paidTier: PaidTier,
  errorCode: string,
  extra: Partial<Pick<PendingDuplicateCleanup, 'awaiting_settlement' | 'invoice_id' | 'payment_intent_id' | 'amount' | 'currency' | 'cancelled_at_unix'>> = {},
): Promise<void> {
  await upsertPendingDuplicateCleanup(
    env,
    {
      org_id: orgId,
      kept_subscription_id: keptSubscriptionId,
      duplicate_subscription_id: duplicateSubscriptionId,
      paid_tier: paidTier,
      state: 'needs_manual',
      error_code: errorCode,
      ...extra,
    },
    { status: 200, ttlDays: extra.awaiting_settlement ? AWAITING_SETTLEMENT_TTL_DAYS : NEEDS_MANUAL_TTL_DAYS },
  );
}

async function resumePendingDuplicateCleanup(
  env: Env,
  pending: PendingDuplicateCleanup,
  runCtx: BillingRunContext,
): Promise<void> {
  if (pending.state === 'needs_manual') {
    return;
  }

  const org = await findOrgById(env, pending.org_id);
  if (!org || isOrgUnlimited(env, org)) {
    await clearPendingDuplicateCleanup(env, pending.org_id, pending.duplicate_subscription_id);
    return;
  }

  const stripe = createStripeClient(env.STRIPE_SECRET_KEY!, runCtx.deadlineMs);

  // Mandatory retry path for clearing the vanish_duplicate_of Stripe metadata marker
  // after promoting a subscription. Never cancel or refund in promote_pending state.
  if (pending.state === 'promote_pending') {
    let livePromotedSub: StripeSubscription | null = null;
    try {
      livePromotedSub = await stripe.getSubscription(pending.duplicate_subscription_id);
    } catch (err) {
      if (isStripeNotFoundError(err)) {
        await verifySubscriptionNotFoundSanity(stripe, org, pending.duplicate_subscription_id, null);
        livePromotedSub = null;
      } else {
        throw err;
      }
    }

    if (
      livePromotedSub &&
      (livePromotedSub.metadata[DUPLICATE_METADATA_KEY] || livePromotedSub.metadata[DUPLICATE_AT_METADATA_KEY])
    ) {
      await clearDuplicateMarkerForPromotion(env, stripe, org, pending, runCtx);
      return;
    }

    await clearPendingDuplicateCleanup(env, org.id, pending.duplicate_subscription_id);
    return;
  }

  let liveDupSub: StripeSubscription | null = null;
  try {
    liveDupSub = await stripe.getSubscription(pending.duplicate_subscription_id);
  } catch (err) {
    if (isStripeNotFoundError(err)) {
      await verifySubscriptionNotFoundSanity(stripe, org, pending.duplicate_subscription_id, null);
      liveDupSub = null;
    } else {
      throw err;
    }
  }

  // If the "duplicate" is still active in Stripe, re-check whether the org still
  // holds a live/past_due kept subscription. If the kept subscription was cancelled
  // meanwhile, promote this active subscription instead of cancelling/refunding it.
  if (liveDupSub && ACTIVE_SUBSCRIPTION_STATUSES.includes(liveDupSub.status)) {
    const hasKeptSubscription =
      Boolean(org.stripe_subscription_id) &&
      org.stripe_subscription_id !== pending.duplicate_subscription_id &&
      await isStoredSubscriptionHoldingSlot(env, stripe, org, liveDupSub.customer);

    if (!hasKeptSubscription) {
      await promotePendingDuplicateSubscription(env, stripe, org, pending, liveDupSub, runCtx);
      return;
    }

    await handleDuplicateSubscription(
      env,
      stripe,
      org,
      org.stripe_subscription_id!,
      pending.duplicate_subscription_id,
      pending.paid_tier,
      runCtx,
      { alreadyCancelledInStripe: false, cancelCutoffUnix: pending.cancelled_at_unix ?? null },
    );
    return;
  }

  const alreadyCancelledInStripe =
    !liveDupSub || TERMINAL_SUBSCRIPTION_STATUSES.includes(liveDupSub.status);
  const cancelCutoffUnix = computeCancelCutoffUnix(
    liveDupSub?.canceled_at ?? null,
    parsePositiveUnix(liveDupSub?.metadata[DUPLICATE_AT_METADATA_KEY]) ?? pending.cancelled_at_unix ?? null,
  );

  await handleDuplicateSubscription(
    env,
    stripe,
    org,
    pending.kept_subscription_id,
    pending.duplicate_subscription_id,
    pending.paid_tier,
    runCtx,
    { alreadyCancelledInStripe, cancelCutoffUnix },
  );
}

async function clearDuplicateMarkerForPromotion(
  env: Env,
  stripe: StripeClient,
  org: BillingOrgRecord,
  pending: PendingDuplicateCleanup,
  runCtx: BillingRunContext,
): Promise<void> {
  // Keep state as promote_pending while clearing the Stripe marker so transient errors
  // return 500 and Stripe retries until the marker is definitively cleared.
  await upsertPendingDuplicateCleanup(
    env,
    {
      ...pending,
      state: 'promote_pending',
    },
    { status: 0, ttlDays: 7 },
  );

  try {
    await stripe.updateSubscriptionMetadata(
      pending.duplicate_subscription_id,
      { [DUPLICATE_METADATA_KEY]: '', [DUPLICATE_AT_METADATA_KEY]: '' },
      { idempotencyKey: `clear-dup:${pending.duplicate_subscription_id}` },
    );
  } catch (err) {
    if (isStripeNotFoundError(err)) {
      await verifySubscriptionNotFoundSanity(stripe, org, pending.duplicate_subscription_id, null);
      await clearPendingDuplicateCleanup(env, org.id, pending.duplicate_subscription_id);
      return;
    }
    if (isRetryableStripeError(err)) {
      throw err;
    }
    const errorCode = err instanceof StripeApiError ? (err.code || `http_${err.status}`) : 'clear_marker_failed';
    const errorStatus = err instanceof StripeApiError ? err.status : null;
    await env.DB.prepare(`
      INSERT OR IGNORE INTO events (id, name, user_id, site_id, upload_id, properties)
      VALUES (?, 'duplicate_subscription_promote_marker_failed', NULL, NULL, NULL, ?)
    `).bind(
      `dup_promote_marker_failed:${org.id}:${pending.duplicate_subscription_id}`,
      JSON.stringify({
        org_id: org.id,
        previous_kept_subscription_id: pending.kept_subscription_id,
        promoted_subscription_id: pending.duplicate_subscription_id,
        error_code: errorCode,
        ...(errorStatus !== null ? { error_status: errorStatus } : {}),
        failed_at: new Date().toISOString(),
      }),
    ).run();
    await markDuplicateCleanupNeedsManual(
      env,
      org.id,
      pending.kept_subscription_id,
      pending.duplicate_subscription_id,
      pending.paid_tier,
      errorCode,
    );
    await recordOpsAlert(env, {
      id: `ops_alert:promote_marker_failed:${org.id}:${pending.duplicate_subscription_id}`,
      kind: 'duplicate_subscription_promote_marker_failed',
      orgId: org.id,
      keptSubscriptionId: pending.kept_subscription_id,
      duplicateSubscriptionId: pending.duplicate_subscription_id,
      errorCode,
    });
    runCtx.backgroundTasks.push(() =>
      sendOpsOperationFailureEmail(env, {
        org,
        keptSubscriptionId: pending.kept_subscription_id,
        duplicateSubscriptionId: pending.duplicate_subscription_id,
        step: 'clear_promoted_marker',
        errorCode,
        deadlineMs: runCtx.deadlineMs,
      }),
    );
    console.error(
      `Failed permanently (${errorCode}) to clear duplicate marker on promoted subscription ${redactIdentifier(pending.duplicate_subscription_id)} for org ${redactIdentifier(org.id)}; marked needs_manual`,
    );
    return;
  }

  await clearPendingDuplicateCleanup(env, org.id, pending.duplicate_subscription_id);
}

async function promotePendingDuplicateSubscription(
  env: Env,
  stripe: StripeClient,
  org: BillingOrgRecord,
  pending: PendingDuplicateCleanup,
  liveDupSub: StripeSubscription,
  runCtx: BillingRunContext,
): Promise<void> {
  const resolvedCustomerId = liveDupSub.customer || org.stripe_customer_id || '';
  const updated = org.stripe_subscription_id && org.stripe_subscription_id !== pending.duplicate_subscription_id
    ? await env.DB.prepare(`
        UPDATE orgs
        SET stripe_customer_id = ?, stripe_subscription_id = ?, plan = ?, updated_at = datetime('now')
        WHERE id = ? AND plan != 'unlimited' AND stripe_subscription_id = ?
      `).bind(
        resolvedCustomerId,
        pending.duplicate_subscription_id,
        pending.paid_tier,
        org.id,
        org.stripe_subscription_id,
      ).run()
    : await env.DB.prepare(`
        UPDATE orgs
        SET stripe_customer_id = ?, stripe_subscription_id = ?, plan = ?, updated_at = datetime('now')
        WHERE id = ? AND plan != 'unlimited' AND (stripe_subscription_id IS NULL OR stripe_subscription_id = ?)
      `).bind(
        resolvedCustomerId,
        pending.duplicate_subscription_id,
        pending.paid_tier,
        org.id,
        pending.duplicate_subscription_id,
      ).run();

  if ((updated.meta?.changes ?? 0) === 0) {
    const winner = await findOrgById(env, org.id);
    if (
      winner &&
      !isOrgUnlimited(env, winner) &&
      winner.stripe_subscription_id &&
      winner.stripe_subscription_id !== pending.duplicate_subscription_id
    ) {
      await handleDuplicateSubscription(
        env,
        stripe,
        winner,
        winner.stripe_subscription_id,
        pending.duplicate_subscription_id,
        pending.paid_tier,
        runCtx,
        { alreadyCancelledInStripe: false, cancelCutoffUnix: null },
      );
      return;
    }
  }

  await recordOrgStoredSubscription(env, org.id, pending.duplicate_subscription_id);
  await resumeDomainsAfterUpgrade(env, org.id);
  await env.DB.prepare(`
    INSERT OR IGNORE INTO events (id, name, user_id, site_id, upload_id, properties)
    VALUES (?, 'duplicate_subscription_promoted', NULL, NULL, NULL, ?)
  `).bind(
    `dup_promote:${org.id}:${pending.duplicate_subscription_id}`,
    JSON.stringify({
      org_id: org.id,
      previous_kept_subscription_id: pending.kept_subscription_id,
      promoted_subscription_id: pending.duplicate_subscription_id,
      promoted_at: new Date().toISOString(),
    }),
  ).run();

  console.log(
    `Promoted pending duplicate subscription ${redactIdentifier(pending.duplicate_subscription_id)} to active for org ${redactIdentifier(org.id)} after kept ${redactIdentifier(pending.kept_subscription_id)} ended`,
  );

  if (liveDupSub.metadata[DUPLICATE_METADATA_KEY] || liveDupSub.metadata[DUPLICATE_AT_METADATA_KEY]) {
    await clearDuplicateMarkerForPromotion(env, stripe, org, pending, runCtx);
    return;
  }

  await clearPendingDuplicateCleanup(env, org.id, pending.duplicate_subscription_id);
}

async function recordCancelStepFailure(
  env: Env,
  org: BillingOrgRecord,
  keptSubscriptionId: string,
  duplicateSubscriptionId: string,
  paidTier: PaidTier,
  step: 'stamp_metadata' | 'cancel_subscription',
  err: unknown,
  runCtx: BillingRunContext,
): Promise<void> {
  const errorCode = err instanceof StripeApiError ? (err.code || `http_${err.status}`) : `${step}_failed`;
  const errorStatus = err instanceof StripeApiError ? err.status : null;

  await env.DB.prepare(`
    INSERT OR IGNORE INTO events (id, name, user_id, site_id, upload_id, properties)
    VALUES (?, 'duplicate_subscription_cancel_failed', NULL, NULL, NULL, ?)
  `).bind(
    `dup_cancel_failed:${org.id}:${duplicateSubscriptionId}`,
    JSON.stringify({
      org_id: org.id,
      kept_subscription_id: keptSubscriptionId,
      duplicate_subscription_id: duplicateSubscriptionId,
      step,
      error_code: errorCode,
      ...(errorStatus !== null ? { error_status: errorStatus } : {}),
      failed_at: new Date().toISOString(),
    }),
  ).run();

  await markDuplicateCleanupNeedsManual(
    env,
    org.id,
    keptSubscriptionId,
    duplicateSubscriptionId,
    paidTier,
    errorCode,
  );
  await recordOpsAlert(env, {
    id: `ops_alert:cancel_failed:${org.id}:${duplicateSubscriptionId}`,
    kind: 'duplicate_subscription_cancel_failed',
    orgId: org.id,
    keptSubscriptionId,
    duplicateSubscriptionId,
    errorCode,
  });

  runCtx.backgroundTasks.push(() =>
    sendOpsOperationFailureEmail(env, {
      org,
      keptSubscriptionId,
      duplicateSubscriptionId,
      step,
      errorCode,
      deadlineMs: runCtx.deadlineMs,
    }),
  );

  console.error(
    `Duplicate subscription ${redactIdentifier(duplicateSubscriptionId)} ${step} failed permanently (${errorCode}) for org ${redactIdentifier(org.id)}; marked needs_manual`,
  );
}

async function handleDuplicateSubscription(
  env: Env,
  stripe: StripeClient,
  org: BillingOrgRecord,
  keptSubscriptionId: string,
  duplicateSubscriptionId: string,
  paidTier: PaidTier,
  runCtx: BillingRunContext,
  options: { alreadyCancelledInStripe: boolean; cancelCutoffUnix: number | null },
): Promise<void> {
  // Defense-in-depth: never cancel or refund a subscription that is currently stored,
  // was ever stored on an org, or was previously promoted.
  if (await hasSubscriptionBeenStoredOrPromoted(env, org, duplicateSubscriptionId)) {
    console.warn(
      `Refusing duplicate cancel/refund for stored or promoted subscription ${redactIdentifier(duplicateSubscriptionId)} on org ${redactIdentifier(org.id)}`,
    );
    await clearPendingDuplicateCleanup(env, org.id, duplicateSubscriptionId);
    return;
  }

  const nowUnix = Math.floor(Date.now() / 1000);
  // Record pending intent before calling Stripe so retries complete logging,
  // idempotent refund, and alerting even if cancel succeeds and the response drops.
  const pending: PendingDuplicateCleanup = {
    org_id: org.id,
    kept_subscription_id: keptSubscriptionId,
    duplicate_subscription_id: duplicateSubscriptionId,
    paid_tier: paidTier,
    state: 'pending',
    cancelled_at_unix: options.cancelCutoffUnix ?? nowUnix,
  };
  await env.DB.prepare(`
    INSERT OR IGNORE INTO idempotency_keys (scope, owner, idempotency_key, status, response_json, expires_at)
    VALUES (?, ?, ?, 0, ?, datetime('now', '+7 days'))
  `).bind(
    DUPLICATE_CLEANUP_SCOPE,
    org.id,
    duplicateSubscriptionId,
    JSON.stringify(pending),
  ).run();

  let stripeCanceledAt: number | null = null;
  let vanishDuplicateAt: number | null = options.cancelCutoffUnix;

  if (!options.alreadyCancelledInStripe) {
    vanishDuplicateAt = nowUnix;
    // Stamp metadata in Stripe before cancelling so there is durable proof in Stripe
    // as well as D1 that Vanish cancelled this subscription as a duplicate.
    try {
      await stripe.updateSubscriptionMetadata(
        duplicateSubscriptionId,
        {
          [DUPLICATE_METADATA_KEY]: keptSubscriptionId,
          [DUPLICATE_AT_METADATA_KEY]: String(nowUnix),
        },
        { idempotencyKey: `stamp-dup:${duplicateSubscriptionId}` },
      );
    } catch (err) {
      if (isStripeNotFoundError(err)) {
        const rechecked = await stripe.getSubscription(duplicateSubscriptionId).catch((recheckErr) => {
          if (isStripeNotFoundError(recheckErr)) {
            return null;
          }
          throw recheckErr;
        });
        if (!rechecked) {
          await verifySubscriptionNotFoundSanity(stripe, org, duplicateSubscriptionId, null);
        } else if (!TERMINAL_SUBSCRIPTION_STATUSES.includes(rechecked.status)) {
          throw err;
        } else {
          stripeCanceledAt = rechecked.canceled_at;
        }
      } else if (isRetryableStripeError(err)) {
        throw err;
      } else {
        await recordCancelStepFailure(
          env,
          org,
          keptSubscriptionId,
          duplicateSubscriptionId,
          paidTier,
          'stamp_metadata',
          err,
          runCtx,
        );
        return;
      }
    }

    try {
      const cancelled = await stripe.cancelSubscription(duplicateSubscriptionId);
      stripeCanceledAt = cancelled.canceled_at ?? stripeCanceledAt;
    } catch (err) {
      if (isStripeNotFoundError(err)) {
        const rechecked = await stripe.getSubscription(duplicateSubscriptionId).catch((recheckErr) => {
          if (isStripeNotFoundError(recheckErr)) {
            return null;
          }
          throw recheckErr;
        });
        if (!rechecked) {
          await verifySubscriptionNotFoundSanity(stripe, org, duplicateSubscriptionId, null);
        } else if (!TERMINAL_SUBSCRIPTION_STATUSES.includes(rechecked.status)) {
          throw err;
        } else {
          stripeCanceledAt = rechecked.canceled_at;
        }
      } else if (isRetryableStripeError(err)) {
        throw err;
      } else {
        // Non-404 4xx (e.g. 400): verify whether Stripe already shows it terminal;
        // otherwise record failure, alert ops, mark needs_manual and answer 200.
        const rechecked = await stripe.getSubscription(duplicateSubscriptionId).catch(() => null);
        if (rechecked && TERMINAL_SUBSCRIPTION_STATUSES.includes(rechecked.status)) {
          stripeCanceledAt = rechecked.canceled_at;
        } else {
          await recordCancelStepFailure(
            env,
            org,
            keptSubscriptionId,
            duplicateSubscriptionId,
            paidTier,
            'cancel_subscription',
            err,
            runCtx,
          );
          return;
        }
      }
    }
  }

  const cancelCutoffUnix = options.alreadyCancelledInStripe
    ? options.cancelCutoffUnix
    : computeCancelCutoffUnix(stripeCanceledAt, vanishDuplicateAt);

  const allInvoices = await stripe.listSubscriptionInvoices(duplicateSubscriptionId);
  const eligibleInvoices = allInvoices.filter(inv => isInvoiceCreatedBeforeCancel(inv, cancelCutoffUnix));

  const paidCandidate = eligibleInvoices.find(inv => inv.status === 'paid' && inv.amount_paid > 0) ?? null;
  const openCandidate = paidCandidate
    ? null
    : (eligibleInvoices.find(
        inv => (inv.status === 'open' || inv.status === 'draft') && inv.amount_due > 0,
      ) ?? null);

  if (paidCandidate) {
    const paidInvoice = await stripe.resolveInvoicePaymentTarget(paidCandidate, { paidOnly: true });
    await recordDuplicateCancelledEvent(env, org.id, keptSubscriptionId, duplicateSubscriptionId, paidInvoice.amount_paid, paidInvoice.currency);
    await refundDuplicatePaidInvoice(
      env,
      stripe,
      org,
      keptSubscriptionId,
      duplicateSubscriptionId,
      paidTier,
      paidInvoice,
      runCtx,
    );
    return;
  }

  if (openCandidate) {
    // Open/processing invoice with amount_due > 0 (e.g. SEPA delayed payment):
    // void it when Stripe allows; otherwise record refund_pending + needs_manual
    // and refund when invoice.paid / payment_intent.succeeded arrives.
    if (openCandidate.status === 'open') {
      try {
        await stripe.voidInvoice(openCandidate.id, {
          idempotencyKey: `void-dup:${duplicateSubscriptionId}:${openCandidate.id}`,
        });
        await recordDuplicateCancelledEvent(env, org.id, keptSubscriptionId, duplicateSubscriptionId, 0, openCandidate.currency);
        await recordCancelledSubscription(env, duplicateSubscriptionId, org.id);
        await clearPendingDuplicateCleanup(env, org.id, duplicateSubscriptionId);
        runCtx.backgroundTasks.push(() =>
          sendDuplicateSubscriptionAlertEmail(env, {
            org,
            keptSubscriptionId,
            duplicateSubscriptionId,
            paidInvoice: null,
            refund: null,
            alreadyRefunded: false,
            voidedInvoiceId: openCandidate.id,
            deadlineMs: runCtx.deadlineMs,
          }),
        );
        console.warn(
          `Duplicate subscription ${redactIdentifier(duplicateSubscriptionId)} cancelled and open invoice voided for org ${redactIdentifier(org.id)}; kept ${redactIdentifier(keptSubscriptionId)}`,
        );
        return;
      } catch (err) {
        if (isRetryableStripeError(err)) {
          throw err;
        }
        // Non-retryable 4xx (e.g. payment currently processing, cannot void) -> fall through to refund_pending.
      }
    }

    const resolvedOpenInvoice = await stripe.resolveInvoicePaymentTarget(openCandidate, { paidOnly: false });
    await recordDuplicateCancelledEvent(
      env,
      org.id,
      keptSubscriptionId,
      duplicateSubscriptionId,
      resolvedOpenInvoice.amount_due,
      resolvedOpenInvoice.currency,
    );
    await recordRefundPendingAwaitingSettlement(
      env,
      org,
      keptSubscriptionId,
      duplicateSubscriptionId,
      paidTier,
      resolvedOpenInvoice,
      cancelCutoffUnix,
      runCtx,
    );
    return;
  }

  // If paid/open invoices existed on this subscription ONLY after the cancel cutoff
  // (e.g. a later renewal), refuse to refund and do not send a misleading duplicate-charge email.
  const skippedPostCancelCharge = allInvoices.some(
    inv => !isInvoiceCreatedBeforeCancel(inv, cancelCutoffUnix) && (inv.amount_paid > 0 || inv.amount_due > 0),
  );
  if (skippedPostCancelCharge) {
    console.warn(
      `Skipping refund for ${redactIdentifier(duplicateSubscriptionId)} on org ${redactIdentifier(org.id)}: only post-cancellation invoices found`,
    );
    await recordCancelledSubscription(env, duplicateSubscriptionId, org.id);
    await clearPendingDuplicateCleanup(env, org.id, duplicateSubscriptionId);
    return;
  }

  // Truly no charge to refund (only void, uncollectible, zero-amount, or no invoices).
  await recordDuplicateCancelledEvent(env, org.id, keptSubscriptionId, duplicateSubscriptionId, 0, null);
  await recordCancelledSubscription(env, duplicateSubscriptionId, org.id);
  await clearPendingDuplicateCleanup(env, org.id, duplicateSubscriptionId);
  await acknowledgeOpsAlert(env, `ops_alert:refund_pending:${org.id}:${duplicateSubscriptionId}`);

  runCtx.backgroundTasks.push(() =>
    sendDuplicateSubscriptionAlertEmail(env, {
      org,
      keptSubscriptionId,
      duplicateSubscriptionId,
      paidInvoice: null,
      refund: null,
      alreadyRefunded: false,
      voidedInvoiceId: null,
      deadlineMs: runCtx.deadlineMs,
    }),
  );

  console.warn(
    `Duplicate subscription ${redactIdentifier(duplicateSubscriptionId)} cancelled for org ${redactIdentifier(org.id)}; kept ${redactIdentifier(keptSubscriptionId)}`,
  );
}

async function recordDuplicateCancelledEvent(
  env: Env,
  orgId: string,
  keptSubscriptionId: string,
  duplicateSubscriptionId: string,
  amount: number,
  currency: string | null,
): Promise<void> {
  await env.DB.prepare(`
    INSERT OR IGNORE INTO events (id, name, user_id, site_id, upload_id, properties)
    VALUES (?, 'duplicate_subscription_cancelled', NULL, NULL, NULL, ?)
  `).bind(
    `dup_cancel:${orgId}:${duplicateSubscriptionId}`,
    JSON.stringify({
      org_id: orgId,
      kept_subscription_id: keptSubscriptionId,
      cancelled_subscription_id: duplicateSubscriptionId,
      amount,
      ...(currency ? { currency } : {}),
      cancelled_at: new Date().toISOString(),
    }),
  ).run();
}

async function refundDuplicatePaidInvoice(
  env: Env,
  stripe: StripeClient,
  org: BillingOrgRecord,
  keptSubscriptionId: string,
  duplicateSubscriptionId: string,
  paidTier: PaidTier,
  paidInvoice: StripePaidInvoice,
  runCtx: BillingRunContext,
): Promise<void> {
  if (!paidInvoice.payment_intent && !paidInvoice.charge) {
    await recordManualRefundNeeded(
      env,
      org,
      keptSubscriptionId,
      duplicateSubscriptionId,
      paidTier,
      paidInvoice,
      'missing_payment_reference',
      null,
      runCtx,
    );
    return;
  }

  let refund: StripeRefund | null = null;
  let alreadyRefunded = false;
  try {
    refund = await stripe.createRefund({
      paymentIntent: paidInvoice.payment_intent,
      charge: paidInvoice.charge,
      reason: 'duplicate',
      idempotencyKey: `refund:${duplicateSubscriptionId}`,
      metadata: {
        org_id: org.id,
        kept_subscription_id: keptSubscriptionId,
        duplicate_subscription_id: duplicateSubscriptionId,
      },
    });
  } catch (err) {
    if (err instanceof StripeApiError && err.code === 'charge_already_refunded') {
      alreadyRefunded = true;
      console.warn(
        `Duplicate subscription ${redactIdentifier(duplicateSubscriptionId)} paid invoice was already refunded`,
      );
    } else if (isRetryableStripeError(err)) {
      throw err;
    } else {
      const errorCode = err instanceof StripeApiError
        ? (err.code || `http_${err.status}`)
        : 'refund_failed';
      const errorStatus = err instanceof StripeApiError ? err.status : null;
      await recordManualRefundNeeded(
        env,
        org,
        keptSubscriptionId,
        duplicateSubscriptionId,
        paidTier,
        paidInvoice,
        errorCode,
        errorStatus,
        runCtx,
      );
      return;
    }
  }

  if (refund) {
    await env.DB.prepare(`
      INSERT OR IGNORE INTO events (id, name, user_id, site_id, upload_id, properties)
      VALUES (?, 'duplicate_subscription_refunded', NULL, NULL, NULL, ?)
    `).bind(
      `dup_refund:${org.id}:${duplicateSubscriptionId}`,
      JSON.stringify({
        org_id: org.id,
        kept_subscription_id: keptSubscriptionId,
        cancelled_subscription_id: duplicateSubscriptionId,
        invoice_id: paidInvoice.id,
        refund_id: refund.id,
        amount: refund.amount || paidInvoice.amount_paid,
        currency: refund.currency || paidInvoice.currency,
        refunded_at: new Date().toISOString(),
      }),
    ).run();
  }

  await recordCancelledSubscription(env, duplicateSubscriptionId, org.id);
  await clearPendingDuplicateCleanup(env, org.id, duplicateSubscriptionId);
  await acknowledgeOpsAlert(env, `ops_alert:refund_pending:${org.id}:${duplicateSubscriptionId}`);

  runCtx.backgroundTasks.push(() =>
    sendDuplicateSubscriptionAlertEmail(env, {
      org,
      keptSubscriptionId,
      duplicateSubscriptionId,
      paidInvoice,
      refund,
      alreadyRefunded,
      voidedInvoiceId: null,
      deadlineMs: runCtx.deadlineMs,
    }),
  );

  console.warn(
    `Duplicate subscription ${redactIdentifier(duplicateSubscriptionId)} cancelled and refunded for org ${redactIdentifier(org.id)}; kept ${redactIdentifier(keptSubscriptionId)}`,
  );
}

async function recordRefundPendingAwaitingSettlement(
  env: Env,
  org: BillingOrgRecord,
  keptSubscriptionId: string,
  duplicateSubscriptionId: string,
  paidTier: PaidTier,
  openInvoice: StripeInvoice,
  cancelCutoffUnix: number | null,
  runCtx: BillingRunContext,
): Promise<void> {
  await env.DB.prepare(`
    INSERT OR IGNORE INTO events (id, name, user_id, site_id, upload_id, properties)
    VALUES (?, 'duplicate_subscription_refund_pending', NULL, NULL, NULL, ?)
  `).bind(
    `dup_refund_pending:${org.id}:${duplicateSubscriptionId}`,
    JSON.stringify({
      org_id: org.id,
      kept_subscription_id: keptSubscriptionId,
      cancelled_subscription_id: duplicateSubscriptionId,
      invoice_id: openInvoice.id,
      ...(openInvoice.payment_intent ? { payment_intent_id: openInvoice.payment_intent } : {}),
      amount: openInvoice.amount_due,
      currency: openInvoice.currency,
      invoice_status: openInvoice.status,
      recorded_at: new Date().toISOString(),
    }),
  ).run();

  await markDuplicateCleanupNeedsManual(
    env,
    org.id,
    keptSubscriptionId,
    duplicateSubscriptionId,
    paidTier,
    'invoice_payment_pending',
    {
      awaiting_settlement: true,
      invoice_id: openInvoice.id,
      payment_intent_id: openInvoice.payment_intent,
      amount: openInvoice.amount_due,
      currency: openInvoice.currency,
      cancelled_at_unix: cancelCutoffUnix,
    },
  );
  await recordCancelledSubscription(env, duplicateSubscriptionId, org.id);
  await recordOpsAlert(env, {
    id: `ops_alert:refund_pending:${org.id}:${duplicateSubscriptionId}`,
    kind: 'duplicate_subscription_refund_pending',
    orgId: org.id,
    keptSubscriptionId,
    duplicateSubscriptionId,
    invoiceId: openInvoice.id,
    amount: openInvoice.amount_due,
    currency: openInvoice.currency,
  });

  runCtx.backgroundTasks.push(() =>
    sendRefundPendingAlertEmails(env, {
      org,
      keptSubscriptionId,
      duplicateSubscriptionId,
      openInvoice,
      deadlineMs: runCtx.deadlineMs,
    }),
  );

  console.warn(
    `Duplicate subscription ${redactIdentifier(duplicateSubscriptionId)} cancelled with open/processing invoice awaiting settlement for org ${redactIdentifier(org.id)}; marked needs_manual`,
  );
}

async function handleAwaitingSettlementWebhook(
  env: Env,
  lookup: { subscriptionId: string; invoiceId: string; paymentIntentId: string },
  runCtx: BillingRunContext,
): Promise<{ ok: true } | { ok: false; status: 503; error: string }> {
  const pending = await findAwaitingSettlementDuplicate(env, lookup);
  if (!pending) {
    return { ok: true };
  }

  const org = await findOrgById(env, pending.org_id);
  if (!org || isOrgUnlimited(env, org)) {
    await clearPendingDuplicateCleanup(env, pending.org_id, pending.duplicate_subscription_id);
    return { ok: true };
  }

  if (await hasSubscriptionBeenStoredOrPromoted(env, org, pending.duplicate_subscription_id)) {
    await clearPendingDuplicateCleanup(env, org.id, pending.duplicate_subscription_id);
    return { ok: true };
  }

  if (!env.STRIPE_SECRET_KEY) {
    return { ok: false, status: 503, error: 'Stripe not configured' };
  }

  const stripe = createStripeClient(env.STRIPE_SECRET_KEY, runCtx.deadlineMs);
  const targetInvoiceId = pending.invoice_id || lookup.invoiceId;
  let paidInvoice: StripeInvoice | null = null;

  if (targetInvoiceId) {
    const fetched = await stripe.getInvoice(targetInvoiceId);
    if (fetched && fetched.status === 'paid' && fetched.amount_paid > 0) {
      paidInvoice = await stripe.resolveInvoicePaymentTarget(fetched, { paidOnly: true });
    }
  }

  if (!paidInvoice) {
    const allInvoices = await stripe.listSubscriptionInvoices(pending.duplicate_subscription_id);
    const eligible = allInvoices.find(
      inv =>
        inv.status === 'paid' &&
        inv.amount_paid > 0 &&
        isInvoiceCreatedBeforeCancel(inv, pending.cancelled_at_unix ?? null),
    );
    if (eligible) {
      paidInvoice = await stripe.resolveInvoicePaymentTarget(eligible, { paidOnly: true });
    }
  }

  // If payment_intent.succeeded fired before invoice status flipped, allow refunding
  // the tracked payment_intent directly once we know it matches the tracked invoice/PI.
  if (!paidInvoice && lookup.paymentIntentId && lookup.paymentIntentId === pending.payment_intent_id) {
    paidInvoice = {
      id: targetInvoiceId || '',
      subscription: pending.duplicate_subscription_id,
      status: 'paid',
      amount_paid: pending.amount ?? 0,
      amount_due: 0,
      currency: pending.currency || 'eur',
      created: null,
      payment_intent: lookup.paymentIntentId,
      charge: null,
    };
  }

  if (!paidInvoice) {
    return { ok: true };
  }

  if (!isInvoiceCreatedBeforeCancel(paidInvoice, pending.cancelled_at_unix ?? null)) {
    console.warn(
      `Refusing delayed refund for ${redactIdentifier(pending.duplicate_subscription_id)}: invoice created after cancellation cutoff`,
    );
    return { ok: true };
  }

  await refundDuplicatePaidInvoice(
    env,
    stripe,
    org,
    pending.kept_subscription_id,
    pending.duplicate_subscription_id,
    pending.paid_tier,
    paidInvoice,
    runCtx,
  );
  return { ok: true };
}

async function recordManualRefundNeeded(
  env: Env,
  org: BillingOrgRecord,
  keptSubscriptionId: string,
  duplicateSubscriptionId: string,
  paidTier: PaidTier,
  paidInvoice: StripePaidInvoice,
  errorCode: string,
  errorStatus: number | null,
  runCtx: BillingRunContext,
): Promise<void> {
  await env.DB.prepare(`
    INSERT OR IGNORE INTO events (id, name, user_id, site_id, upload_id, properties)
    VALUES (?, 'duplicate_subscription_refund_failed', NULL, NULL, NULL, ?)
  `).bind(
    `dup_refund_failed:${org.id}:${duplicateSubscriptionId}`,
    JSON.stringify({
      org_id: org.id,
      kept_subscription_id: keptSubscriptionId,
      cancelled_subscription_id: duplicateSubscriptionId,
      invoice_id: paidInvoice.id,
      amount: paidInvoice.amount_paid,
      currency: paidInvoice.currency,
      error_code: errorCode,
      ...(errorStatus !== null ? { error_status: errorStatus } : {}),
      failed_at: new Date().toISOString(),
    }),
  ).run();

  await markDuplicateCleanupNeedsManual(
    env,
    org.id,
    keptSubscriptionId,
    duplicateSubscriptionId,
    paidTier,
    errorCode,
  );
  await recordCancelledSubscription(env, duplicateSubscriptionId, org.id);
  await recordOpsAlert(env, {
    id: `ops_alert:refund_failed:${org.id}:${duplicateSubscriptionId}`,
    kind: 'duplicate_subscription_refund_failed',
    orgId: org.id,
    keptSubscriptionId,
    duplicateSubscriptionId,
    invoiceId: paidInvoice.id,
    errorCode,
    amount: paidInvoice.amount_paid,
    currency: paidInvoice.currency,
  });

  runCtx.backgroundTasks.push(() =>
    sendManualRefundAlertEmails(env, {
      org,
      keptSubscriptionId,
      duplicateSubscriptionId,
      paidInvoice,
      errorCode,
      deadlineMs: runCtx.deadlineMs,
    }),
  );

  console.error(
    `Duplicate subscription ${redactIdentifier(duplicateSubscriptionId)} refund failed permanently (${errorCode}) for org ${redactIdentifier(org.id)}; marked needs_manual`,
  );
}

async function readOrgManagerEmails(env: Env, orgId: string): Promise<string[]> {
  const { results: managers } = await env.DB.prepare(`
    SELECT DISTINCT lower(trim(u.email)) AS email
    FROM org_members m
    JOIN users u ON u.id = m.user_id
    WHERE m.org_id = ?
      AND m.role IN ('owner', 'admin')
      AND u.email IS NOT NULL
      AND length(trim(u.email)) > 0
    ORDER BY email
  `).bind(orgId).all<{ email: string }>();

  return Array.from(
    new Set(managers.map(row => row.email.trim().toLowerCase()).filter(Boolean)),
  );
}

function readOpsAlertEmails(env: Env): string[] {
  return Array.from(
    new Set(
      (env.OPS_ALERT_EMAIL || '')
        .split(',')
        .map(value => value.trim().toLowerCase())
        .filter(Boolean),
    ),
  );
}

async function sendDuplicateSubscriptionAlertEmail(
  env: Env,
  params: {
    org: BillingOrgRecord;
    keptSubscriptionId: string;
    duplicateSubscriptionId: string;
    paidInvoice: StripePaidInvoice | null;
    refund: StripeRefund | null;
    alreadyRefunded: boolean;
    voidedInvoiceId: string | null;
    deadlineMs: number;
  },
): Promise<void> {
  if (!env.RESEND_API_KEY || !env.ACCESS_EMAIL_FROM) {
    return;
  }

  const timeoutMs = remainingCallTimeoutMs(params.deadlineMs, RESEND_CALL_TIMEOUT_MS);
  if (timeoutMs === null) {
    console.error(`Skipped duplicate subscription alert email for org ${redactIdentifier(params.org.id)}: deadline exceeded`);
    return;
  }

  const managerEmails = await readOrgManagerEmails(env, params.org.id);
  const opsEmails = readOpsAlertEmails(env);

  const uniqueRecipients: string[] = [];
  const seen = new Set<string>();

  for (const email of managerEmails) {
    if (seen.has(email)) continue;
    if (uniqueRecipients.length >= Math.max(0, RESEND_MAX_RECIPIENTS - opsEmails.length)) {
      break;
    }
    seen.add(email);
    uniqueRecipients.push(email);
  }
  for (const email of opsEmails) {
    if (seen.has(email) || uniqueRecipients.length >= RESEND_MAX_RECIPIENTS) continue;
    seen.add(email);
    uniqueRecipients.push(email);
  }

  if (uniqueRecipients.length === 0) {
    return;
  }

  const refunded = Boolean(params.refund || params.alreadyRefunded);
  const refundedAmount = params.refund?.amount || params.paidInvoice?.amount_paid || 0;
  const refundedCurrency = params.refund?.currency || params.paidInvoice?.currency || 'eur';
  const formattedAmount = formatStripeAmount(refundedAmount, refundedCurrency);
  const safeOrgName = params.org.name.replace(/[\r\n]+/g, ' ').trim();

  const subject = refunded
    ? `Duplicate Vanish subscription cancelled and refunded (${safeOrgName})`
    : `Duplicate Vanish subscription cancelled (${safeOrgName})`;

  const text = refunded
    ? [
        'Hello,',
        '',
        `You were charged twice for "${params.org.name}" (${params.org.slug}) on Vanish. The duplicate subscription was cancelled and refunded in full (${formattedAmount}).`,
        '',
        'Your active subscription remains intact.',
        '',
        'Details:',
        `- Organization: ${params.org.name} (${params.org.slug})`,
        `- Kept subscription: ${params.keptSubscriptionId}`,
        `- Cancelled duplicate subscription: ${params.duplicateSubscriptionId}`,
        ...(params.refund?.id ? [`- Refund ID: ${params.refund.id}`] : []),
        `- Refunded amount: ${formattedAmount}`,
        '',
        'Refunds typically appear on your statement within 5-10 business days.',
      ].join('\n')
    : [
        'Hello,',
        '',
        params.voidedInvoiceId
          ? `A duplicate Vanish subscription was detected for "${params.org.name}" (${params.org.slug}), automatically cancelled, and its open invoice (${params.voidedInvoiceId}) was voided so no refund was needed.`
          : `A duplicate Vanish subscription was detected for "${params.org.name}" (${params.org.slug}) and was automatically cancelled. No charge was collected on the duplicate subscription, so no refund was needed.`,
        '',
        'Your active subscription remains intact.',
        '',
        'Details:',
        `- Organization: ${params.org.name} (${params.org.slug})`,
        `- Kept subscription: ${params.keptSubscriptionId}`,
        `- Cancelled duplicate subscription: ${params.duplicateSubscriptionId}`,
        ...(params.voidedInvoiceId ? [`- Voided invoice: ${params.voidedInvoiceId}`] : []),
      ].join('\n');

  try {
    await sendEmail(env, {
      to: uniqueRecipients,
      subject,
      text,
      idempotencyKey: `duplicate-sub-alert:${params.org.id}:${params.duplicateSubscriptionId}`,
      timeoutMs,
    });
  } catch (err) {
    console.error(
      `Failed to send duplicate subscription alert email for org ${redactIdentifier(params.org.id)}:`,
      err instanceof Error ? err.message : String(err),
    );
  }
}

async function sendRefundPendingAlertEmails(
  env: Env,
  params: {
    org: BillingOrgRecord;
    keptSubscriptionId: string;
    duplicateSubscriptionId: string;
    openInvoice: StripeInvoice;
    deadlineMs: number;
  },
): Promise<void> {
  if (!env.RESEND_API_KEY || !env.ACCESS_EMAIL_FROM) {
    return;
  }

  const safeOrgName = params.org.name.replace(/[\r\n]+/g, ' ').trim();
  const formattedAmount = formatStripeAmount(params.openInvoice.amount_due, params.openInvoice.currency);
  const opsEmails = readOpsAlertEmails(env);
  const managerEmails = (await readOrgManagerEmails(env, params.org.id)).slice(0, RESEND_MAX_RECIPIENTS);

  if (opsEmails.length > 0) {
    const opsTimeoutMs = remainingCallTimeoutMs(params.deadlineMs, RESEND_CALL_TIMEOUT_MS);
    if (opsTimeoutMs !== null) {
      try {
        await sendEmail(env, {
          to: opsEmails.slice(0, RESEND_MAX_RECIPIENTS),
          subject: `Pending refund: duplicate subscription has open/processing invoice (${safeOrgName})`,
          text: [
            'A cancelled duplicate subscription has an unvoidable open/processing invoice awaiting payment settlement.',
            'Vanish marked it needs_manual and will attempt an automatic refund when invoice.paid or payment_intent.succeeded arrives.',
            '',
            'Details:',
            `- Organization: ${params.org.name} (${params.org.slug}, id=${params.org.id})`,
            `- Kept subscription: ${params.keptSubscriptionId}`,
            `- Cancelled duplicate subscription: ${params.duplicateSubscriptionId}`,
            `- Open invoice: ${params.openInvoice.id} (status=${params.openInvoice.status})`,
            ...(params.openInvoice.payment_intent ? [`- PaymentIntent: ${params.openInvoice.payment_intent}`] : []),
            `- Amount due: ${formattedAmount}`,
            '- Status: needs_manual (awaiting_settlement)',
          ].join('\n'),
          idempotencyKey: `duplicate-sub-ops-pending:${params.org.id}:${params.duplicateSubscriptionId}`,
          timeoutMs: opsTimeoutMs,
        });
      } catch (err) {
        console.error(
          `Failed to send ops refund-pending alert for org ${redactIdentifier(params.org.id)}:`,
          err instanceof Error ? err.message : String(err),
        );
      }
    }
  }

  if (managerEmails.length > 0) {
    const customerTimeoutMs = remainingCallTimeoutMs(params.deadlineMs, RESEND_CALL_TIMEOUT_MS);
    if (customerTimeoutMs !== null) {
      try {
        await sendEmail(env, {
          to: managerEmails,
          subject: `Duplicate Vanish subscription cancelled — refund pending settlement (${safeOrgName})`,
          text: [
            'Hello,',
            '',
            `A duplicate Vanish subscription for "${params.org.name}" (${params.org.slug}) was detected and cancelled. Your active subscription remains intact.`,
            '',
            `A payment of ${formattedAmount} for the duplicate subscription is currently processing and could not be cancelled before settlement. It will be refunded as soon as the payment settles, and our team has been notified.`,
            '',
            'Details:',
            `- Organization: ${params.org.name} (${params.org.slug})`,
            `- Kept subscription: ${params.keptSubscriptionId}`,
            `- Cancelled duplicate subscription: ${params.duplicateSubscriptionId}`,
            `- Invoice: ${params.openInvoice.id}`,
            `- Pending amount: ${formattedAmount}`,
          ].join('\n'),
          idempotencyKey: `duplicate-sub-pending-alert:${params.org.id}:${params.duplicateSubscriptionId}`,
          timeoutMs: customerTimeoutMs,
        });
      } catch (err) {
        console.error(
          `Failed to send customer refund-pending notice for org ${redactIdentifier(params.org.id)}:`,
          err instanceof Error ? err.message : String(err),
        );
      }
    }
  }
}

async function sendOpsOperationFailureEmail(
  env: Env,
  params: {
    org: BillingOrgRecord;
    keptSubscriptionId: string;
    duplicateSubscriptionId: string;
    step: 'stamp_metadata' | 'cancel_subscription' | 'clear_promoted_marker';
    errorCode: string;
    deadlineMs: number;
  },
): Promise<void> {
  if (!env.RESEND_API_KEY || !env.ACCESS_EMAIL_FROM) {
    return;
  }
  const opsEmails = readOpsAlertEmails(env);
  if (opsEmails.length === 0) {
    return;
  }
  const timeoutMs = remainingCallTimeoutMs(params.deadlineMs, RESEND_CALL_TIMEOUT_MS);
  if (timeoutMs === null) {
    return;
  }

  const safeOrgName = params.org.name.replace(/[\r\n]+/g, ' ').trim();
  try {
    await sendEmail(env, {
      to: opsEmails.slice(0, RESEND_MAX_RECIPIENTS),
      subject: `Action required: duplicate subscription ${params.step} failed (${safeOrgName})`,
      text: [
        `A permanent Stripe 4xx error occurred during ${params.step} for a duplicate subscription.`,
        'The task has been marked needs_manual so webhooks stop retrying. Please review in Stripe.',
        '',
        'Details:',
        `- Organization: ${params.org.name} (${params.org.slug}, id=${params.org.id})`,
        `- Kept subscription: ${params.keptSubscriptionId}`,
        `- Duplicate subscription: ${params.duplicateSubscriptionId}`,
        `- Failed step: ${params.step}`,
        `- Error code: ${params.errorCode}`,
        '- Status: needs_manual',
      ].join('\n'),
      idempotencyKey: `duplicate-sub-ops-op-fail:${params.org.id}:${params.duplicateSubscriptionId}:${params.step}`,
      timeoutMs,
    });
  } catch (err) {
    console.error(
      `Failed to send ops failure alert for org ${redactIdentifier(params.org.id)}:`,
      err instanceof Error ? err.message : String(err),
    );
  }
}

async function sendManualRefundAlertEmails(
  env: Env,
  params: {
    org: BillingOrgRecord;
    keptSubscriptionId: string;
    duplicateSubscriptionId: string;
    paidInvoice: StripePaidInvoice;
    errorCode: string;
    deadlineMs: number;
  },
): Promise<void> {
  if (!env.RESEND_API_KEY || !env.ACCESS_EMAIL_FROM) {
    return;
  }

  const safeOrgName = params.org.name.replace(/[\r\n]+/g, ' ').trim();
  const formattedAmount = formatStripeAmount(params.paidInvoice.amount_paid, params.paidInvoice.currency);
  const opsEmails = readOpsAlertEmails(env);
  const managerEmails = (await readOrgManagerEmails(env, params.org.id)).slice(0, RESEND_MAX_RECIPIENTS);

  if (opsEmails.length > 0) {
    const opsTimeoutMs = remainingCallTimeoutMs(params.deadlineMs, RESEND_CALL_TIMEOUT_MS);
    if (opsTimeoutMs !== null) {
      try {
        await sendEmail(env, {
          to: opsEmails.slice(0, RESEND_MAX_RECIPIENTS),
          subject: `Action required: duplicate subscription refund failed (${safeOrgName})`,
          text: [
            'Manual refund intervention is required for a cancelled duplicate subscription.',
            '',
            'Details:',
            `- Organization: ${params.org.name} (${params.org.slug}, id=${params.org.id})`,
            `- Kept subscription: ${params.keptSubscriptionId}`,
            `- Cancelled duplicate subscription: ${params.duplicateSubscriptionId}`,
            `- Paid invoice: ${params.paidInvoice.id}`,
            `- Amount: ${formattedAmount}`,
            `- Error code: ${params.errorCode}`,
            '- Status: needs_manual',
          ].join('\n'),
          idempotencyKey: `duplicate-sub-ops-manual:${params.org.id}:${params.duplicateSubscriptionId}`,
          timeoutMs: opsTimeoutMs,
        });
      } catch (err) {
        console.error(
          `Failed to send ops manual-refund alert for org ${redactIdentifier(params.org.id)}:`,
          err instanceof Error ? err.message : String(err),
        );
      }
    }
  }

  if (managerEmails.length > 0) {
    const customerTimeoutMs = remainingCallTimeoutMs(params.deadlineMs, RESEND_CALL_TIMEOUT_MS);
    if (customerTimeoutMs !== null) {
      try {
        await sendEmail(env, {
          to: managerEmails,
          subject: `Duplicate Vanish subscription cancelled (${safeOrgName})`,
          text: [
            'Hello,',
            '',
            `A duplicate Vanish subscription for "${params.org.name}" (${params.org.slug}) was detected and cancelled. Your active subscription remains intact.`,
            '',
            'We noticed a duplicate charge on the cancelled subscription, and our team has been alerted to review it. We will contact you shortly.',
            '',
            'Details:',
            `- Organization: ${params.org.name} (${params.org.slug})`,
            `- Kept subscription: ${params.keptSubscriptionId}`,
            `- Cancelled duplicate subscription: ${params.duplicateSubscriptionId}`,
          ].join('\n'),
          idempotencyKey: `duplicate-sub-manual-alert:${params.org.id}:${params.duplicateSubscriptionId}`,
          timeoutMs: customerTimeoutMs,
        });
      } catch (err) {
        console.error(
          `Failed to send customer manual-refund notice for org ${redactIdentifier(params.org.id)}:`,
          err instanceof Error ? err.message : String(err),
        );
      }
    }
  }
}

async function sendOpsSanityAlertEmail(
  env: Env,
  err: StripeSanityCheckError,
  deadlineMs: number,
): Promise<void> {
  if (!env.RESEND_API_KEY || !env.ACCESS_EMAIL_FROM) {
    return;
  }
  const opsEmails = readOpsAlertEmails(env);
  if (opsEmails.length === 0) {
    return;
  }
  const timeoutMs = remainingCallTimeoutMs(deadlineMs, RESEND_CALL_TIMEOUT_MS);
  if (timeoutMs === null) {
    return;
  }

  const safeOrgName = err.org.name.replace(/[\r\n]+/g, ' ').trim();
  const minuteBucket = Math.floor(Date.now() / 60_000);
  try {
    await sendEmail(env, {
      to: opsEmails.slice(0, RESEND_MAX_RECIPIENTS),
      subject: `Urgent: Stripe 404 sanity check failed (${safeOrgName})`,
      text: [
        'A Stripe subscription lookup returned 404 and the follow-up customer sanity check failed.',
        'No org plan or subscription state was modified; check STRIPE_SECRET_KEY mode and rotation.',
        '',
        'Details:',
        `- Organization: ${err.org.name} (${err.org.slug}, id=${err.org.id})`,
        `- Subscription ID: ${err.subscriptionId}`,
        `- Customer ID: ${err.customerId ?? 'none'}`,
        `- Sanity check error: ${err.message}`,
      ].join('\n'),
      idempotencyKey: `stripe-sanity-404:${err.org.id}:${err.subscriptionId}:${minuteBucket}`,
      timeoutMs,
    });
  } catch (sendErr) {
    console.error(
      `Failed to send Stripe sanity alert email for org ${redactIdentifier(err.org.id)}:`,
      sendErr instanceof Error ? sendErr.message : String(sendErr),
    );
  }
}

function formatStripeAmount(amount: number, currency: string): string {
  const normalizedCurrency = currency.trim().toLowerCase() || 'eur';
  const code = normalizedCurrency.toUpperCase();
  if (ZERO_DECIMAL_CURRENCIES.has(normalizedCurrency)) {
    return `${amount} ${code}`;
  }
  return `${(amount / 100).toFixed(2)} ${code}`;
}

async function recordCancelledSubscription(
  env: Env,
  subscriptionId: string,
  orgId: string | null,
): Promise<void> {
  await env.DB.prepare(`
    INSERT OR IGNORE INTO events (id, name, user_id, site_id, upload_id, properties)
    VALUES (?, 'subscription_cancelled', NULL, NULL, NULL, ?)
  `).bind(
    `sub_cancel:${subscriptionId}`,
    JSON.stringify({
      org_id: orgId,
      subscription_id: subscriptionId,
      cancelled_at: new Date().toISOString(),
    }),
  ).run();
}

async function isSubscriptionRecordedCancelled(env: Env, subscriptionId: string): Promise<boolean> {
  const row = await env.DB.prepare(`
    SELECT 1 AS cancelled
    FROM events
    WHERE id = ?
  `).bind(`sub_cancel:${subscriptionId}`).first<{ cancelled: number }>();
  return Boolean(row);
}

async function downgradeSubscription(
  env: Env,
  subscription: StripeSubscriptionPayload,
  status: string,
  clearSubscriptionLink: boolean,
): Promise<void> {
  const subscriptionId = typeof subscription.id === 'string' ? subscription.id : '';

  if (!subscriptionId) {
    console.error('Webhook: inactive subscription event missing id');
    return;
  }

  const org = await findOrgBySubscriptionId(env, subscriptionId);
  const isTerminal = clearSubscriptionLink || TERMINAL_SUBSCRIPTION_STATUSES.includes(status);

  if (isTerminal) {
    const metadataOrg = org ? null : await resolveOrgFromMetadata(env, subscription.metadata);
    const targetForAudit = org ?? metadataOrg;
    if (!targetForAudit || !isOrgUnlimited(env, targetForAudit)) {
      await recordCancelledSubscription(env, subscriptionId, targetForAudit?.id ?? null);
    }
  }

  if (!org) {
    console.error(`Webhook: inactive subscription ${redactIdentifier(subscriptionId)} did not match the current org subscription`);
    return;
  }

  if (isOrgUnlimited(env, org)) {
    console.log(`Webhook: ignoring downgrade for unlimited org ${redactIdentifier(org.id)}`);
    return;
  }

  // Only downgrade when the org still holds this exact subscription id.
  const updated = clearSubscriptionLink
    ? await env.DB.prepare(`
        UPDATE orgs
        SET plan = 'free', stripe_subscription_id = NULL, updated_at = datetime('now')
        WHERE id = ? AND stripe_subscription_id = ? AND plan != 'unlimited'
      `).bind(org.id, subscriptionId).run()
    : await env.DB.prepare(`
        UPDATE orgs
        SET plan = 'free', updated_at = datetime('now')
        WHERE id = ? AND stripe_subscription_id = ? AND plan != 'unlimited'
      `).bind(org.id, subscriptionId).run();

  if ((updated.meta?.changes ?? 0) === 0) {
    return;
  }

  await beginDomainGrace(env, org.id);

  console.log(`Subscription ${redactIdentifier(subscriptionId)} status ${status} - org ${redactIdentifier(org.id)} downgraded to free`);
}

function readMetadataOrgId(metadata: unknown): string | null {
  if (!metadata || typeof metadata !== 'object') {
    return null;
  }

  const record = metadata as Record<string, unknown>;
  const value = record.org_id ?? record.vanish_org_id;
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function readMetadataUserId(metadata: unknown): string | null {
  if (!metadata || typeof metadata !== 'object') {
    return null;
  }

  const record = metadata as Record<string, unknown>;
  const value = record.vanish_user_id ?? record.user_id;
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function readCheckoutTier(value: string | undefined): PaidTier | null {
  if (!value) {
    return 'pro';
  }
  return value === 'pro' ? value : null;
}

function readMetadataTier(metadata: unknown): PaidTier | null {
  if (!metadata || typeof metadata !== 'object') {
    return null;
  }

  const value = (metadata as Record<string, unknown>).vanish_tier;
  return value === 'pro' ? value : null;
}

function planName(_tier: PaidTier): string {
  return 'Pro';
}

function redactIdentifier(value: string): string {
  if (value.length <= 8) {
    return '<redacted>';
  }

  return `${value.slice(0, 4)}...${value.slice(-4)}`;
}

async function readOptionalJsonObject(
  request: Request,
): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false }> {
  const text = await request.text();
  if (!text.trim()) {
    return { ok: true, value: {} };
  }
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { ok: true, value: parsed as Record<string, unknown> };
    }
    return { ok: false };
  } catch {
    return { ok: false };
  }
}
