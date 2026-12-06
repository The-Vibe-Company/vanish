import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index.js';
import { hashApiKey } from '../src/lib/api-key.js';
import type { Env, OrgPlan, OrgRole, Tier } from '../src/types.js';
import { createSqliteD1 } from './helpers/sqlite-d1.js';

const OWNER_PERSONAL = 'vnsh_owner_personal';
const OWNER_WEB = 'vnsh_owner_web';
const OWNER_ACME = 'vnsh_owner_acme';
const ADMIN_ACME = 'vnsh_admin_acme';
const MEMBER_ACME = 'vnsh_member_acme';
const OUTSIDER_PERSONAL = 'vnsh_outsider_personal';
const SERVICE_ACME = 'vnsh_service_acme';

describe('billing routes (organization billing)', () => {
  let sqlite: DatabaseSync;
  let env: Env;

  beforeEach(async () => {
    const db = createSqliteD1();
    sqlite = db.sqlite;
    env = {
      DB: db.d1,
      BUCKET: {} as R2Bucket,
      BASE_URL: 'https://vanish.sh',
      SELF_HOSTED: 'false',
      DEFAULT_TIER: 'free',
      PRODUCT_EVENTS: 'true',
      STRIPE_SECRET_KEY: 'sk_test_secret',
      STRIPE_PRICE_ID: 'price_test',
      STRIPE_PRO_PRICE_ID_EUR_10: 'price_pro_eur_10',
      STRIPE_WEBHOOK_SECRET: 'whsec_test',
      UNLIMITED_ORG_SLUGS: 'tvc',
    };

    await seedUser('owner1', 'free', OWNER_PERSONAL, { email: 'owner1@example.com' });
    await seedKey(OWNER_WEB, 'owner1', null, 'personal', 'web');
    await seedUser('admin1', 'free', 'vnsh_admin_personal', { email: 'admin1@example.com' });
    await seedUser('member1', 'free', 'vnsh_member_personal', { email: 'member1@example.com' });
    await seedUser('outsider1', 'free', OUTSIDER_PERSONAL, { email: 'outsider@example.com' });

    seedOrg('org_acme', 'acme', 'Acme Corp', 'free', [
      ['owner1', 'owner'],
      ['admin1', 'admin'],
      ['member1', 'member'],
    ]);
    await seedKey(OWNER_ACME, 'owner1', 'org_acme');
    await seedKey(ADMIN_ACME, 'admin1', 'org_acme');
    await seedKey(MEMBER_ACME, 'member1', 'org_acme');
    await seedKey(SERVICE_ACME, 'owner1', 'org_acme', 'service');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    sqlite.close();
  });

  it('creates an org Stripe customer with org_id metadata, starts checkout, and reuses the customer', async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      const body = String(init?.body || '');
      if (target.endsWith('/customers')) {
        expect(body).toContain('metadata%5Borg_id%5D=org_acme');
        expect(body).toContain('name=Acme+Corp');
        expect(body).toContain('email=admin1%40example.com');
        return Response.json({ id: 'cus_org_acme' });
      }
      if (target.endsWith('/checkout/sessions')) {
        expect(body).toContain('customer=cus_org_acme');
        expect(body).toContain('line_items%5B0%5D%5Bprice%5D=price_pro_eur_10');
        expect(body).toContain('metadata%5Borg_id%5D=org_acme');
        expect(body).toContain('subscription_data%5Bmetadata%5D%5Borg_id%5D=org_acme');
        expect(body).toContain('metadata%5Bvanish_tier%5D=pro');
        expect(body).toContain('subscription_data%5Bmetadata%5D%5Bvanish_tier%5D=pro');
        expect(body).toContain('success_url=https%3A%2F%2Fvanish.sh%2Fbilling%2Fsuccess%3Ftier%3Dpro');
        expect(body).toContain('cancel_url=https%3A%2F%2Fvanish.sh%2Fbilling%2Fcancel');
        return Response.json({ id: 'cs_acme', url: 'https://stripe.test/acme-checkout' });
      }
      throw new Error(`Unexpected Stripe call: ${target}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    // Admin can start checkout for the active org (POST JSON).
    const first = await request(env, '/billing/checkout?tier=pro', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ADMIN_ACME}` },
    });
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ url: 'https://stripe.test/acme-checkout' });
    expect(fetchMock).toHaveBeenCalledTimes(2); // POST /customers + POST /checkout/sessions

    expect(orgRow('org_acme')).toMatchObject({ stripe_customer_id: 'cus_org_acme', plan: 'free' });

    const events = allEvents();
    expect(events).toEqual([
      expect.objectContaining({
        name: 'upgrade_clicked',
        user_id: 'admin1',
        properties: JSON.stringify({ tier: 'free', target_tier: 'pro', checkout_provider: 'stripe' }),
      }),
    ]);
    expect(events[0].properties).not.toContain('cus_org_acme');
    expect(events[0].properties).not.toContain('price_pro_eur_10');

    // Second checkout reuses the stored org Stripe customer without calling /customers again (GET redirect).
    const second = await request(env, '/billing/checkout?org=acme', {
      headers: { Authorization: `Bearer ${OWNER_PERSONAL}` },
    });
    expect(second.status).toBe(302);
    expect(second.headers.get('Location')).toBe('https://stripe.test/acme-checkout');
    expect(fetchMock).toHaveBeenCalledTimes(3); // Only one extra /checkout/sessions call
  });

  it('allows admins/owners to open checkout and portal while rejecting members, outsiders, and service keys', async () => {
    sqlite.prepare("UPDATE orgs SET stripe_customer_id = 'cus_acme_existing' WHERE id = 'org_acme'").run();
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      const body = String(init?.body || '');
      if (target.endsWith('/billing_portal/sessions')) {
        expect(body).toContain('customer=cus_acme_existing');
        expect(body).toContain('return_url=https%3A%2F%2Fvanish.sh%2Fdashboard%23billing');
        expect(body).not.toContain('vnsh_');
        return Response.json({ url: 'https://stripe.test/portal' });
      }
      if (target.endsWith('/checkout/sessions')) {
        return Response.json({ id: 'cs_1', url: 'https://stripe.test/checkout' });
      }
      throw new Error(`Unexpected Stripe call: ${target}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    // Non-admin member cannot open checkout or portal (via active org or explicit org param).
    for (const [path, method, body] of [
      ['/billing/checkout', 'POST', undefined],
      ['/billing/checkout?org=acme', 'GET', undefined],
      ['/billing/checkout', 'POST', JSON.stringify({ org: 'acme' })],
      ['/billing/portal', 'POST', undefined],
      ['/billing/portal?org=acme', 'GET', undefined],
      ['/billing/portal', 'POST', JSON.stringify({ org: 'acme' })],
    ] as const) {
      const res = await request(env, path, {
        method,
        headers: {
          Authorization: `Bearer ${MEMBER_ACME}`,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body,
      });
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'org_admin_required' });
    }

    // Outsider gets 404 (never leaks org existence).
    const outsiderRes = await request(env, '/billing/checkout', {
      method: 'POST',
      headers: { Authorization: `Bearer ${OUTSIDER_PERSONAL}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ org: 'acme' }),
    });
    expect(outsiderRes.status).toBe(404);
    expect(await outsiderRes.json()).toMatchObject({ code: 'org_not_found' });

    // Service key cannot open checkout or portal.
    expect((await request(env, '/billing/checkout', {
      method: 'POST',
      headers: { Authorization: `Bearer ${SERVICE_ACME}` },
    })).status).toBe(403);
    expect((await request(env, '/billing/portal', {
      method: 'POST',
      headers: { Authorization: `Bearer ${SERVICE_ACME}` },
    })).status).toBe(403);

    // Admin can open portal (POST JSON and GET redirect) and checkout.
    const adminPortal = await request(env, '/billing/portal', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ADMIN_ACME}` },
    });
    expect(adminPortal.status).toBe(200);
    expect(await adminPortal.json()).toEqual({ url: 'https://stripe.test/portal' });

    const adminPortalGet = await request(env, '/billing/portal?org=acme', {
      headers: { Authorization: `Bearer ${OWNER_PERSONAL}` },
    });
    expect(adminPortalGet.status).toBe(302);
    expect(adminPortalGet.headers.get('Location')).toBe('https://stripe.test/portal');

    // /me reflects has_billing_account per org + role.
    const adminMe = await (await request(env, '/me', { headers: { Authorization: `Bearer ${ADMIN_ACME}` } })).json() as {
      billing: { has_billing_account: boolean };
    };
    const memberMe = await (await request(env, '/me', { headers: { Authorization: `Bearer ${MEMBER_ACME}` } })).json() as {
      billing: { has_billing_account: boolean };
    };
    expect(adminMe.billing.has_billing_account).toBe(true);
    expect(memberMe.billing.has_billing_account).toBe(false);
  });

  it('checks the target org plan (not active org) so a free user on a Pro team org can upgrade their personal org', async () => {
    // Switch owner1's web session onto a Pro team org while their personal org is still Free.
    sqlite.prepare("UPDATE orgs SET plan = 'pro' WHERE id = 'org_acme'").run();
    sqlite.prepare("UPDATE users SET current_org_id = 'org_acme' WHERE id = 'owner1'").run();

    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      const body = String(init?.body || '');
      if (target.endsWith('/customers')) {
        expect(body).toContain('metadata%5Borg_id%5D=porg_owner1');
        return Response.json({ id: 'cus_porg_owner1' });
      }
      if (target.endsWith('/checkout/sessions')) {
        expect(body).toContain('metadata%5Borg_id%5D=porg_owner1');
        return Response.json({ id: 'cs_personal', url: 'https://stripe.test/personal-checkout' });
      }
      throw new Error(`Unexpected Stripe call: ${target}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    // Checkout targeting the active Pro team org is rejected as already on Pro.
    const activePro = await request(env, '/billing/checkout', {
      method: 'POST',
      headers: { Authorization: `Bearer ${OWNER_WEB}` },
    });
    expect(activePro.status).toBe(400);
    expect(await activePro.json()).toMatchObject({ error: 'Already on Pro tier', tier: 'pro', org: 'acme' });

    // Checkout explicitly targeting personal succeeds even while the session is on Pro team org!
    const personalCheckout = await request(env, '/billing/checkout', {
      method: 'POST',
      headers: { Authorization: `Bearer ${OWNER_WEB}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ org: 'personal' }),
    });
    expect(personalCheckout.status).toBe(200);
    expect(await personalCheckout.json()).toEqual({ url: 'https://stripe.test/personal-checkout' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('refuses checkout for unlimited orgs (by plan column or UNLIMITED_ORG_SLUGS) without calling Stripe', async () => {
    seedOrg('org_tvc', 'tvc', 'The Vibe Company', 'free', [['owner1', 'owner']]);
    seedOrg('org_vip', 'vip', 'VIP Org', 'unlimited', [['owner1', 'owner']]);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    for (const slug of ['tvc', 'vip']) {
      const res = await request(env, `/billing/checkout?org=${slug}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${OWNER_PERSONAL}` },
      });
      expect(res.status, slug).toBe(400);
      expect(await res.json()).toMatchObject({
        code: 'org_unlimited',
        error: expect.stringMatching(/unlimited/i),
      });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('activates an org subscription via signed webhook, upgrades every member to Pro, and handles duplicate delivery idempotently', async () => {
    // Before upgrade, every member resolves to free.
    for (const key of [OWNER_ACME, ADMIN_ACME, MEMBER_ACME, SERVICE_ACME]) {
      const me = await (await request(env, '/me', { headers: { Authorization: `Bearer ${key}` } })).json() as {
        tier: Tier;
        limits: { rateLimit: number };
      };
      expect(me.tier).toBe('free');
      expect(me.limits.rateLimit).toBe(50);
    }

    const body = JSON.stringify({
      type: 'checkout.session.completed',
      data: {
        object: {
          metadata: { org_id: 'org_acme', vanish_tier: 'pro' },
          customer: 'cus_acme_1',
          subscription: 'sub_acme_1',
        },
      },
    });
    const res = await sendSignedWebhook(env, body);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true });

    expect(orgRow('org_acme')).toMatchObject({
      plan: 'pro',
      stripe_customer_id: 'cus_acme_1',
      stripe_subscription_id: 'sub_acme_1',
    });

    // Every member (owner, admin, member, service key) now resolves to Pro with Pro limits.
    for (const key of [OWNER_ACME, ADMIN_ACME, MEMBER_ACME, SERVICE_ACME]) {
      const me = await (await request(env, '/me', { headers: { Authorization: `Bearer ${key}` } })).json() as {
        tier: Tier;
        org: { slug: string; plan: OrgPlan };
        limits: { rateLimit: number; customTtl: boolean };
      };
      expect(me).toMatchObject({
        tier: 'pro',
        org: { slug: 'acme', plan: 'pro' },
        limits: { rateLimit: 500, customTtl: true },
      });
    }

    // Personal orgs stay free.
    const ownerPersonalMe = await (await request(env, '/me', {
      headers: { Authorization: `Bearer ${OWNER_PERSONAL}` },
    })).json() as { tier: Tier };
    expect(ownerPersonalMe.tier).toBe('free');

    // Exactly one upgrade_completed event without leaking Stripe IDs.
    const events = allEvents();
    expect(events).toEqual([
      expect.objectContaining({
        name: 'upgrade_completed',
        user_id: null,
        properties: JSON.stringify({
          tier: 'pro',
          checkout_provider: 'stripe',
          subscription_status: 'active',
        }),
      }),
    ]);
    expect(events[0].properties).not.toContain('cus_acme_1');
    expect(events[0].properties).not.toContain('sub_acme_1');

    // Duplicate delivery of checkout.session.completed and follow-up subscription.created are idempotent.
    expect((await sendSignedWebhook(env, body)).status).toBe(200);
    const createdBody = JSON.stringify({
      type: 'customer.subscription.created',
      data: {
        object: {
          id: 'sub_acme_1',
          status: 'active',
          customer: 'cus_acme_1',
          metadata: { org_id: 'org_acme', vanish_tier: 'pro' },
        },
      },
    });
    expect((await sendSignedWebhook(env, createdBody)).status).toBe(200);
    expect(allEvents()).toHaveLength(1);
  });

  it('supports legacy user-metadata webhooks by resolving that user personal org', async () => {
    const checkoutBody = JSON.stringify({
      type: 'checkout.session.completed',
      data: {
        object: {
          metadata: { vanish_user_id: 'owner1' },
          customer: 'cus_legacy_1',
          subscription: 'sub_legacy_1',
        },
      },
    });
    expect((await sendSignedWebhook(env, checkoutBody)).status).toBe(200);

    expect(orgRow('porg_owner1')).toMatchObject({
      plan: 'pro',
      stripe_customer_id: 'cus_legacy_1',
      stripe_subscription_id: 'sub_legacy_1',
    });
    const me = await (await request(env, '/me', {
      headers: { Authorization: `Bearer ${OWNER_PERSONAL}` },
    })).json() as { tier: Tier; billing: { has_billing_account: boolean } };
    expect(me.tier).toBe('pro');
    expect(me.billing.has_billing_account).toBe(true);

    // Also accepts plain `user_id` metadata on subscription.created.
    const subCreated = JSON.stringify({
      type: 'customer.subscription.created',
      data: {
        object: {
          id: 'sub_legacy_admin',
          status: 'active',
          customer: 'cus_legacy_admin',
          metadata: { user_id: 'admin1' },
        },
      },
    });
    expect((await sendSignedWebhook(env, subCreated)).status).toBe(200);
    expect(orgRow('porg_admin1')).toMatchObject({
      plan: 'pro',
      stripe_customer_id: 'cus_legacy_admin',
      stripe_subscription_id: 'sub_legacy_admin',
    });
  });

  it('downgrades an org on cancellation, applies domain grace per org, and resumes on reactivation', async () => {
    // Set org_acme and porg_owner1 both on Pro, each with an active custom domain.
    sqlite.prepare("UPDATE orgs SET plan = 'pro', stripe_customer_id = 'cus_acme', stripe_subscription_id = 'sub_acme' WHERE id = 'org_acme'").run();
    sqlite.prepare("UPDATE orgs SET plan = 'pro', stripe_customer_id = 'cus_own', stripe_subscription_id = 'sub_own' WHERE id = 'porg_owner1'").run();
    seedCustomDomain('acme.example.com', 'owner1', 'org_acme');
    seedCustomDomain('personal.example.com', 'owner1', 'porg_owner1');

    // Recoverable unpaid status downgrades org_acme, keeps subscription link, sets grace on org_acme only.
    const unpaidBody = JSON.stringify({
      type: 'customer.subscription.updated',
      data: {
        object: {
          id: 'sub_acme',
          status: 'unpaid',
          customer: 'cus_acme',
          metadata: {},
        },
      },
    });
    expect((await sendSignedWebhook(env, unpaidBody)).status).toBe(200);
    expect(orgRow('org_acme')).toMatchObject({
      plan: 'free',
      stripe_customer_id: 'cus_acme',
      stripe_subscription_id: 'sub_acme',
    });
    const acmeDomainAfterUnpaid = domainRow('acme.example.com');
    expect(acmeDomainAfterUnpaid.grace_expires_at).not.toBeNull();
    // Personal org domain is untouched!
    expect(domainRow('personal.example.com').grace_expires_at).toBeNull();

    // Every member of org_acme now resolves to free.
    for (const key of [OWNER_ACME, ADMIN_ACME, MEMBER_ACME]) {
      const me = await (await request(env, '/me', { headers: { Authorization: `Bearer ${key}` } })).json() as { tier: Tier };
      expect(me.tier).toBe('free');
    }

    // Reconcile back to active repairs plan to Pro and clears domain grace.
    const reactivateBody = JSON.stringify({
      type: 'customer.subscription.updated',
      data: {
        object: {
          id: 'sub_acme',
          status: 'active',
          customer: 'cus_acme',
          metadata: {},
        },
      },
    });
    expect((await sendSignedWebhook(env, reactivateBody)).status).toBe(200);
    expect(orgRow('org_acme')).toMatchObject({ plan: 'pro', stripe_subscription_id: 'sub_acme' });
    expect(domainRow('acme.example.com').grace_expires_at).toBeNull();

    // Full cancellation clears stripe_subscription_id, downgrades to free, and applies domain grace.
    const deletedBody = JSON.stringify({
      type: 'customer.subscription.deleted',
      data: {
        object: {
          id: 'sub_acme',
          status: 'canceled',
          customer: 'cus_acme',
          metadata: { org_id: 'org_acme' },
        },
      },
    });
    expect((await sendSignedWebhook(env, deletedBody)).status).toBe(200);
    expect(orgRow('org_acme')).toMatchObject({
      plan: 'free',
      stripe_customer_id: 'cus_acme',
      stripe_subscription_id: null,
    });
    expect(domainRow('acme.example.com').grace_expires_at).not.toBeNull();
    for (const key of [OWNER_ACME, ADMIN_ACME, MEMBER_ACME]) {
      const me = await (await request(env, '/me', { headers: { Authorization: `Bearer ${key}` } })).json() as { tier: Tier };
      expect(me.tier).toBe('free');
    }

    // Duplicate deletion is a safe no-op.
    expect((await sendSignedWebhook(env, deletedBody)).status).toBe(200);
    expect(orgRow('org_acme')).toMatchObject({ plan: 'free', stripe_subscription_id: null });
  });

  it('ignores stale inactive events for old subscriptions', async () => {
    sqlite.prepare("UPDATE orgs SET plan = 'pro', stripe_customer_id = 'cus_new', stripe_subscription_id = 'sub_new' WHERE id = 'org_acme'").run();
    seedCustomDomain('acme.example.com', 'owner1', 'org_acme');

    const staleBody = JSON.stringify({
      type: 'customer.subscription.deleted',
      data: {
        object: {
          id: 'sub_old',
          status: 'canceled',
          customer: 'cus_old',
          metadata: { org_id: 'org_acme' },
        },
      },
    });
    expect((await sendSignedWebhook(env, staleBody)).status).toBe(200);
    expect(orgRow('org_acme')).toMatchObject({
      plan: 'pro',
      stripe_customer_id: 'cus_new',
      stripe_subscription_id: 'sub_new',
    });
    expect(domainRow('acme.example.com').grace_expires_at).toBeNull();
  });

  it('never modifies unlimited orgs (DB plan=unlimited or UNLIMITED_ORG_SLUGS) from any webhook event', async () => {
    seedOrg('org_tvc', 'tvc', 'The Vibe Company', 'pro', [['owner1', 'owner']]);
    sqlite.prepare("UPDATE orgs SET stripe_customer_id = 'cus_tvc', stripe_subscription_id = 'sub_tvc' WHERE id = 'org_tvc'").run();
    seedCustomDomain('tvc.example.com', 'owner1', 'org_tvc');

    seedOrg('org_vip', 'vip', 'VIP Org', 'unlimited', [['owner1', 'owner']]);
    sqlite.prepare("UPDATE orgs SET stripe_customer_id = 'cus_vip', stripe_subscription_id = 'sub_vip' WHERE id = 'org_vip'").run();
    seedCustomDomain('vip.example.com', 'owner1', 'org_vip');

    const payloads = [
      {
        type: 'checkout.session.completed',
        data: { object: { metadata: { org_id: 'org_tvc' }, customer: 'cus_other', subscription: 'sub_other' } },
      },
      {
        type: 'customer.subscription.updated',
        data: { object: { id: 'sub_tvc', status: 'unpaid', customer: 'cus_tvc', metadata: { org_id: 'org_tvc' } } },
      },
      {
        type: 'customer.subscription.deleted',
        data: { object: { id: 'sub_tvc', status: 'canceled', customer: 'cus_tvc', metadata: { org_id: 'org_tvc' } } },
      },
      {
        type: 'checkout.session.completed',
        data: { object: { metadata: { org_id: 'org_vip' }, customer: 'cus_other', subscription: 'sub_other' } },
      },
      {
        type: 'customer.subscription.updated',
        data: { object: { id: 'sub_vip', status: 'active', customer: 'cus_vip', metadata: { org_id: 'org_vip' } } },
      },
      {
        type: 'customer.subscription.deleted',
        data: { object: { id: 'sub_vip', status: 'canceled', customer: 'cus_vip', metadata: { org_id: 'org_vip' } } },
      },
    ];

    for (const payload of payloads) {
      const res = await sendSignedWebhook(env, JSON.stringify(payload));
      expect(res.status).toBe(200);
    }

    expect(orgRow('org_tvc')).toMatchObject({
      plan: 'pro',
      stripe_customer_id: 'cus_tvc',
      stripe_subscription_id: 'sub_tvc',
    });
    expect(orgRow('org_vip')).toMatchObject({
      plan: 'unlimited',
      stripe_customer_id: 'cus_vip',
      stripe_subscription_id: 'sub_vip',
    });
    expect(domainRow('tvc.example.com').grace_expires_at).toBeNull();
    expect(domainRow('vip.example.com').grace_expires_at).toBeNull();
    expect(allEvents()).toHaveLength(0);
  });

  it('rejects missing or invalid webhook signatures and unconfigured webhook secret', async () => {
    const body = JSON.stringify({ type: 'checkout.session.completed', data: { object: {} } });

    const missing = await request(env, '/webhooks/stripe', { method: 'POST', body });
    expect(missing.status).toBe(400);

    const invalid = await request(env, '/webhooks/stripe', {
      method: 'POST',
      headers: { 'Stripe-Signature': 't=123456,v1=deadbeef' },
      body,
    });
    expect(invalid.status).toBe(400);

    const noSecret = await request({ ...env, STRIPE_WEBHOOK_SECRET: undefined }, '/webhooks/stripe', {
      method: 'POST',
      body,
    });
    expect(noSecret.status).toBe(503);
  });

  // --- helpers -------------------------------------------------------------

  async function seedUser(
    id: string,
    tier: Tier,
    key: string,
    options: { email?: string; githubUsername?: string } = {},
  ) {
    sqlite.prepare('INSERT INTO users (id, github_username, email, tier) VALUES (?, ?, ?, ?)')
      .run(id, options.githubUsername ?? id, options.email ?? null, tier);
    await seedKey(key, id, null);
  }

  async function seedKey(
    key: string,
    userId: string,
    orgId: string | null,
    kind: 'personal' | 'service' = 'personal',
    source: 'manual' | 'web' | 'cli' = 'manual',
  ) {
    sqlite.prepare('INSERT INTO api_keys (key_hash, user_id, org_id, kind, key_prefix, source) VALUES (?, ?, ?, ?, ?, ?)')
      .run(await hashApiKey(key), userId, orgId, kind, key.slice(0, 12), source);
  }

  function seedOrg(id: string, slug: string, name: string, plan: OrgPlan, members: Array<[string, OrgRole]>) {
    sqlite.prepare('INSERT INTO orgs (id, slug, name, plan) VALUES (?, ?, ?, ?)').run(id, slug, name, plan);
    for (const [userId, role] of members) {
      sqlite.prepare('INSERT INTO org_members (org_id, user_id, role) VALUES (?, ?, ?)').run(id, userId, role);
    }
  }

  function seedCustomDomain(hostname: string, userId: string, orgId: string) {
    sqlite.prepare(`
      INSERT INTO custom_domains (hostname, user_id, org_id, channel, status)
      VALUES (?, ?, ?, 'demo', 'active')
    `).run(hostname, userId, orgId);
  }

  function orgRow(id: string) {
    return sqlite.prepare(
      'SELECT id, slug, plan, stripe_customer_id, stripe_subscription_id FROM orgs WHERE id = ?',
    ).get(id) as {
      id: string;
      slug: string;
      plan: OrgPlan;
      stripe_customer_id: string | null;
      stripe_subscription_id: string | null;
    };
  }

  function domainRow(hostname: string) {
    return sqlite.prepare(
      'SELECT hostname, status, grace_expires_at FROM custom_domains WHERE hostname = ?',
    ).get(hostname) as { hostname: string; status: string; grace_expires_at: string | null };
  }

  function allEvents() {
    return sqlite.prepare('SELECT id, name, user_id, properties FROM events ORDER BY rowid ASC').all() as Array<{
      id: string;
      name: string;
      user_id: string | null;
      properties: string;
    }>;
  }
});

function request(env: Env, path: string, init?: RequestInit) {
  return worker.fetch(new Request(`https://vanish.sh${path}`, init), env, {
    waitUntil: () => undefined,
    passThroughOnException: () => undefined,
  } as unknown as ExecutionContext);
}

async function sendSignedWebhook(env: Env, body: string) {
  const signature = await createStripeSignature(body, env.STRIPE_WEBHOOK_SECRET!);
  return request(env, '/webhooks/stripe', {
    method: 'POST',
    headers: { 'Stripe-Signature': signature },
    body,
  });
}

async function createStripeSignature(body: string, secret: string): Promise<string> {
  const timestamp = Math.floor(Date.now() / 1000);
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode(`${timestamp}.${body}`),
  );
  const hex = Array.from(new Uint8Array(signature))
    .map(byte => byte.toString(16).padStart(2, '0'))
    .join('');
  return `t=${timestamp},v1=${hex}`;
}
