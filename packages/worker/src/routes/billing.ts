import { Hono } from 'hono';
import type { Context } from 'hono';
import type { Env, Org, OrgRole, PurchasableTier as PaidTier, User } from '../types.js';
import { TIER_LIMITS } from '../types.js';
import { StripeClient, verifyWebhookSignature } from '../lib/stripe.js';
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
  if (targetOrg.stripe_subscription_id) {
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

  const priceId = c.env.STRIPE_PRO_PRICE_ID_EUR_10;
  if (!c.env.STRIPE_SECRET_KEY || !priceId) {
    return c.json({ error: 'Stripe not configured' }, 503);
  }

  const stripe = new StripeClient(c.env.STRIPE_SECRET_KEY);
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

  switch (event.type) {
    case 'checkout.session.completed': {
      const session = eventObject;
      const paidTier = readMetadataTier(session.metadata) || 'pro';
      const customerId = typeof session.customer === 'string' ? session.customer : '';
      const subscriptionId = typeof session.subscription === 'string' ? session.subscription : '';

      if (!customerId || !subscriptionId) {
        console.error('Webhook: checkout.session.completed missing customer or subscription');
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

      await activateOrgSubscription(c.env, targetOrg, customerId, subscriptionId, paidTier);
      break;
    }

    case 'customer.subscription.created':
    case 'customer.subscription.updated': {
      const subscription = eventObject as StripeSubscriptionPayload;
      const outcome = await reconcileSubscription(c.env, subscription);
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

    default:
      // Ignore unhandled events
      break;
  }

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
    await activateOrgSubscription(env, org, customerId, subscriptionId, paidTier);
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
): Promise<void> {
  if (await isSubscriptionRecordedCancelled(env, subscriptionId)) {
    console.log(`Webhook: ignoring active event for already-cancelled subscription ${redactIdentifier(subscriptionId)}`);
    return;
  }

  const stripe = new StripeClient(env.STRIPE_SECRET_KEY!);
  const liveSub = await stripe.getSubscription(subscriptionId);
  const liveStatus = liveSub.status;
  const resolvedCustomerId = liveSub.customer || customerId;

  if (!ACTIVE_SUBSCRIPTION_STATUSES.includes(liveStatus)) {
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

  // Never overwrite an active stored subscription with a different subscription id:
  // keep the first and cancel the duplicate immediately.
  if (currentOrg.stripe_subscription_id && currentOrg.stripe_subscription_id !== subscriptionId) {
    const storedStillActive = await isStoredSubscriptionStillActive(env, stripe, currentOrg);
    if (storedStillActive) {
      await cancelDuplicateSubscription(
        env,
        stripe,
        currentOrg.id,
        currentOrg.stripe_subscription_id,
        subscriptionId,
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
        await cancelDuplicateSubscription(env, stripe, winner.id, winner.stripe_subscription_id, subscriptionId);
      }
      return;
    }
  }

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

async function isStoredSubscriptionStillActive(
  env: Env,
  stripe: StripeClient,
  org: BillingOrgRecord,
): Promise<boolean> {
  const storedId = org.stripe_subscription_id;
  if (!storedId) {
    return false;
  }
  if (await isSubscriptionRecordedCancelled(env, storedId)) {
    return false;
  }
  const storedSub = await stripe.getSubscription(storedId);
  if (ACTIVE_SUBSCRIPTION_STATUSES.includes(storedSub.status)) {
    return true;
  }
  if (TERMINAL_SUBSCRIPTION_STATUSES.includes(storedSub.status)) {
    await recordCancelledSubscription(env, storedId, org.id);
  }
  return false;
}

async function cancelDuplicateSubscription(
  env: Env,
  stripe: StripeClient,
  orgId: string,
  keptSubscriptionId: string,
  duplicateSubscriptionId: string,
): Promise<void> {
  await stripe.cancelSubscription(duplicateSubscriptionId);
  await recordCancelledSubscription(env, duplicateSubscriptionId, orgId);
  await env.DB.prepare(`
    INSERT OR IGNORE INTO events (id, name, user_id, site_id, upload_id, properties)
    VALUES (?, 'duplicate_subscription_cancelled', NULL, NULL, NULL, ?)
  `).bind(
    `dup_cancel:${orgId}:${duplicateSubscriptionId}`,
    JSON.stringify({
      org_id: orgId,
      kept_subscription_id: keptSubscriptionId,
      cancelled_subscription_id: duplicateSubscriptionId,
      cancelled_at: new Date().toISOString(),
    }),
  ).run();
  console.warn(
    `Duplicate subscription ${redactIdentifier(duplicateSubscriptionId)} cancelled for org ${redactIdentifier(orgId)}; kept ${redactIdentifier(keptSubscriptionId)}`,
  );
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
