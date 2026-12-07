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

type FakeStripeSub = {
  id: string;
  status: string;
  customer: string;
  canceled_at?: number | null;
  metadata?: Record<string, string>;
};
type FakeStripeSession = { id: string; url: string; status: string; expires_at: number; customer: string };
type FakeStripeInvoicePayment = {
  status: string;
  payment: {
    type?: string;
    payment_intent?: string | null;
    charge?: string | null;
  };
};
type FakeStripeInvoice = {
  id: string;
  subscription: string;
  status: string;
  amount_paid: number;
  amount_due?: number;
  currency: string;
  created?: number;
  payment_intent?: string | null;
  charge?: string | null;
  /** Optional 2025-03-31.basil payments list (returned when expanded, or via /v1/invoice_payments). */
  basilPayments?: FakeStripeInvoicePayment[];
  /** When true, omit payments from expanded /v1/invoices so /v1/invoice_payments fallback is exercised. */
  basilPaymentsEndpointOnly?: boolean;
};
type FakeStripeRefund = {
  id: string;
  amount: number;
  currency: string;
  status: string;
  payment_intent: string | null;
  charge: string | null;
  reason: string | null;
  idempotencyKey: string | null;
};
type CapturedEmail = {
  from: string;
  to: string[];
  subject: string;
  text: string;
  idempotencyKey: string | null;
};

class FakeStripe {
  customers = new Map<string, { id: string; body: string }>();
  subscriptions = new Map<string, FakeStripeSub>();
  invoices: FakeStripeInvoice[] = [];
  refunds: FakeStripeRefund[] = [];
  refundsByIdempotencyKey = new Map<string, FakeStripeRefund>();
  sessions: FakeStripeSession[] = [];
  emails: CapturedEmail[] = [];
  cancelledIds: string[] = [];
  voidedInvoiceIds: string[] = [];
  calls: Array<{ method: string; path: string; body: string; headers: Record<string, string> }> = [];
  failCancelAfterMutate = new Set<string>();
  failCancelBeforeMutate = new Map<string, { status: number; code?: string; message: string }>();
  failStampBeforeCancel = new Set<string>();
  failStampError = new Map<string, { status: number; code?: string; message: string; once?: boolean }>();
  failVoidInvoice = new Map<string, { status: number; code?: string; message: string }>();
  failNextRefundCount = 0;
  failNextRefundStatus = 500;
  failRefundError: { status: number; code?: string; message: string } | null = null;
  failSubscriptionGetStatus = new Map<string, number>();
  failCustomerGetStatus = new Map<string, number>();
  rejectInvoiceExpand = false;
  failResend = false;
  resendGate: Promise<void> | null = null;
  private nextCustomer = 1;
  private nextSession = 1;
  private nextRefund = 1;

  addCustomer(id: string) {
    this.customers.set(id, { id, body: '' });
  }

  addSubscription(sub: FakeStripeSub) {
    this.subscriptions.set(sub.id, { ...sub, metadata: { ...(sub.metadata || {}) } });
  }

  addInvoice(invoice: FakeStripeInvoice) {
    this.invoices.push({ ...invoice });
  }

  addSession(session: FakeStripeSession) {
    this.sessions.push({ ...session });
  }

  install() {
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const parsed = new URL(String(url));
      const method = (init?.method || 'GET').toUpperCase();
      const rawHeaders = init?.headers;
      const headers: Record<string, string> = {};
      if (rawHeaders instanceof Headers) {
        rawHeaders.forEach((v, k) => { headers[k] = v; });
      } else if (Array.isArray(rawHeaders)) {
        for (const [k, v] of rawHeaders) { headers[k] = v; }
      } else if (rawHeaders) {
        Object.assign(headers, rawHeaders);
      }

      if (parsed.hostname === 'api.resend.com' && method === 'POST' && parsed.pathname === '/emails') {
        if (this.resendGate) {
          await this.resendGate;
        }
        if (this.failResend) {
          return Response.json({ message: 'Resend outage' }, { status: 503 });
        }
        const payload = JSON.parse(String(init?.body || '{}')) as {
          from: string;
          to: string[];
          subject: string;
          text: string;
        };
        this.emails.push({
          from: payload.from,
          to: payload.to,
          subject: payload.subject,
          text: payload.text,
          idempotencyKey: headers['Idempotency-Key'] ?? null,
        });
        return Response.json({ id: `em_fake_${this.emails.length}` });
      }

      const path = parsed.pathname.replace(/^\/v1/, '') + parsed.search;
      const body = String(init?.body || '');
      this.calls.push({ method, path, body, headers });

      if (method === 'POST' && parsed.pathname === '/v1/customers') {
        const id = `cus_fake_${this.nextCustomer++}`;
        this.customers.set(id, { id, body });
        return Response.json({ id });
      }

      const customerMatch = parsed.pathname.match(/^\/v1\/customers\/([^/]+)$/);
      if (customerMatch && method === 'GET') {
        const id = decodeURIComponent(customerMatch[1]);
        const forcedStatus = this.failCustomerGetStatus.get(id);
        if (forcedStatus) {
          return Response.json(
            { error: { message: `Forced customer error ${forcedStatus}` } },
            { status: forcedStatus },
          );
        }
        const customer = this.customers.get(id);
        if (!customer) {
          return Response.json(
            { error: { message: `No such customer: ${id}`, code: 'resource_missing' } },
            { status: 404 },
          );
        }
        return Response.json({ id: customer.id });
      }

      if (method === 'POST' && parsed.pathname === '/v1/checkout/sessions') {
        const params = new URLSearchParams(body);
        const id = `cs_fake_${this.nextSession++}`;
        const session: FakeStripeSession = {
          id,
          url: `https://stripe.test/checkout/${id}`,
          status: 'open',
          expires_at: Math.floor(Date.now() / 1000) + 1800,
          customer: params.get('customer') || '',
        };
        this.sessions.push(session);
        return Response.json({ id: session.id, url: session.url });
      }

      if (method === 'GET' && parsed.pathname === '/v1/checkout/sessions') {
        const customer = parsed.searchParams.get('customer') || '';
        const status = parsed.searchParams.get('status') || '';
        const data = this.sessions.filter(
          s => (!customer || s.customer === customer) && (!status || s.status === status),
        );
        return Response.json({ data });
      }

      if (method === 'POST' && parsed.pathname === '/v1/billing_portal/sessions') {
        const params = new URLSearchParams(body);
        return Response.json({ url: `https://stripe.test/portal/${params.get('customer')}` });
      }

      if (method === 'GET' && parsed.pathname === '/v1/subscriptions') {
        const customer = parsed.searchParams.get('customer') || '';
        const limit = Number(parsed.searchParams.get('limit') || '10');
        const startingAfter = parsed.searchParams.get('starting_after') || '';
        const matching = Array.from(this.subscriptions.values()).filter(s => !customer || s.customer === customer);
        let startIndex = 0;
        if (startingAfter) {
          const found = matching.findIndex(s => s.id === startingAfter);
          startIndex = found >= 0 ? found + 1 : matching.length;
        }
        const page = matching.slice(startIndex, startIndex + limit);
        const has_more = startIndex + limit < matching.length;
        return Response.json({ data: page, has_more });
      }

      const subMatch = parsed.pathname.match(/^\/v1\/subscriptions\/([^/]+)$/);
      if (subMatch) {
        const id = decodeURIComponent(subMatch[1]);
        const sub = this.subscriptions.get(id);
        if (method === 'GET') {
          const forcedStatus = this.failSubscriptionGetStatus.get(id);
          if (forcedStatus) {
            return Response.json({ error: { message: `Forced Stripe error ${forcedStatus}` } }, { status: forcedStatus });
          }
          if (!sub) {
            return Response.json(
              { error: { message: `No such subscription: ${id}`, code: 'resource_missing' } },
              { status: 404 },
            );
          }
          return Response.json(sub);
        }
        if (method === 'POST') {
          if (this.failStampBeforeCancel.has(id)) {
            this.failStampBeforeCancel.delete(id);
            return Response.json({ error: { message: 'Temporary error before cancel' } }, { status: 500 });
          }
          const stampErr = this.failStampError.get(id);
          if (stampErr) {
            if (stampErr.once) {
              this.failStampError.delete(id);
            }
            return Response.json(
              { error: { message: stampErr.message, code: stampErr.code } },
              { status: stampErr.status },
            );
          }
          if (!sub) {
            return Response.json(
              { error: { message: `No such subscription: ${id}`, code: 'resource_missing' } },
              { status: 404 },
            );
          }
          const params = new URLSearchParams(body);
          sub.metadata = { ...(sub.metadata || {}) };
          for (const [k, v] of params.entries()) {
            const metaMatch = k.match(/^metadata\[(.+)\]$/);
            if (metaMatch) {
              if (v === '') {
                delete sub.metadata[metaMatch[1]];
              } else {
                sub.metadata[metaMatch[1]] = v;
              }
            }
          }
          return Response.json(sub);
        }
        if (method === 'DELETE') {
          const preErr = this.failCancelBeforeMutate.get(id);
          if (preErr) {
            if (preErr.status >= 500) {
              this.failCancelBeforeMutate.delete(id);
            }
            return Response.json(
              { error: { message: preErr.message, code: preErr.code } },
              { status: preErr.status },
            );
          }
          this.cancelledIds.push(id);
          const canceledAt = Math.floor(Date.now() / 1000);
          if (sub) {
            sub.status = 'canceled';
            sub.canceled_at = sub.canceled_at ?? canceledAt;
          }
          if (this.failCancelAfterMutate.has(id)) {
            this.failCancelAfterMutate.delete(id);
            return Response.json({ error: { message: 'Simulated response drop after cancel' } }, { status: 500 });
          }
          return Response.json({ id, status: 'canceled', canceled_at: sub?.canceled_at ?? canceledAt });
        }
      }

      const invoiceVoidMatch = parsed.pathname.match(/^\/v1\/invoices\/([^/]+)\/void$/);
      if (invoiceVoidMatch && method === 'POST') {
        const invoiceId = decodeURIComponent(invoiceVoidMatch[1]);
        const voidErr = this.failVoidInvoice.get(invoiceId);
        if (voidErr) {
          return Response.json(
            { error: { message: voidErr.message, code: voidErr.code } },
            { status: voidErr.status },
          );
        }
        const inv = this.invoices.find(entry => entry.id === invoiceId);
        if (!inv) {
          return Response.json({ error: { message: `No such invoice: ${invoiceId}`, code: 'resource_missing' } }, { status: 404 });
        }
        inv.status = 'void';
        inv.amount_due = 0;
        this.voidedInvoiceIds.push(invoiceId);
        return Response.json({ id: invoiceId, status: 'void' });
      }

      const invoiceGetMatch = parsed.pathname.match(/^\/v1\/invoices\/([^/]+)$/);
      if (invoiceGetMatch && method === 'GET') {
        const invoiceId = decodeURIComponent(invoiceGetMatch[1]);
        const expand = parsed.searchParams.getAll('expand[]');
        if (this.rejectInvoiceExpand && expand.includes('payments')) {
          return Response.json(
            { error: { message: 'This property cannot be expanded (payments)' } },
            { status: 400 },
          );
        }
        const inv = this.invoices.find(entry => entry.id === invoiceId);
        if (!inv) {
          return Response.json({ error: { message: `No such invoice: ${invoiceId}`, code: 'resource_missing' } }, { status: 404 });
        }
        const wire: Record<string, unknown> = {
          id: inv.id,
          subscription: inv.subscription,
          status: inv.status,
          amount_paid: inv.amount_paid,
          amount_due: inv.amount_due ?? 0,
          currency: inv.currency,
          ...(inv.created !== undefined ? { created: inv.created } : {}),
        };
        if (inv.payment_intent !== undefined) wire.payment_intent = inv.payment_intent;
        if (inv.charge !== undefined) wire.charge = inv.charge;
        if (inv.basilPayments && expand.includes('payments') && !inv.basilPaymentsEndpointOnly) {
          wire.payments = { data: inv.basilPayments };
        }
        return Response.json(wire);
      }

      if (method === 'GET' && parsed.pathname === '/v1/invoices') {
        const expand = parsed.searchParams.getAll('expand[]');
        if (this.rejectInvoiceExpand && expand.includes('data.payments')) {
          return Response.json(
            { error: { message: 'This property cannot be expanded (data.payments)' } },
            { status: 400 },
          );
        }
        const subscription = parsed.searchParams.get('subscription') || '';
        const status = parsed.searchParams.get('status') || '';
        const data = this.invoices
          .filter(inv => (!subscription || inv.subscription === subscription) && (!status || inv.status === status))
          .map(inv => {
            const wire: Record<string, unknown> = {
              id: inv.id,
              subscription: inv.subscription,
              status: inv.status,
              amount_paid: inv.amount_paid,
              amount_due: inv.amount_due ?? 0,
              currency: inv.currency,
              ...(inv.created !== undefined ? { created: inv.created } : {}),
            };
            if (inv.payment_intent !== undefined) {
              wire.payment_intent = inv.payment_intent;
            }
            if (inv.charge !== undefined) {
              wire.charge = inv.charge;
            }
            if (inv.basilPayments && expand.includes('data.payments') && !inv.basilPaymentsEndpointOnly) {
              wire.payments = { data: inv.basilPayments };
            }
            return wire;
          });
        return Response.json({ data });
      }

      if (method === 'GET' && parsed.pathname === '/v1/invoice_payments') {
        const invoiceId = parsed.searchParams.get('invoice') || '';
        const status = parsed.searchParams.get('status') || '';
        const inv = this.invoices.find(entry => entry.id === invoiceId);
        const payments = (inv?.basilPayments || []).filter(p => !status || p.status === status);
        return Response.json({ data: payments });
      }

      if (method === 'POST' && parsed.pathname === '/v1/refunds') {
        if (this.failRefundError) {
          const err = this.failRefundError;
          return Response.json(
            { error: { message: err.message, code: err.code } },
            { status: err.status },
          );
        }
        if (this.failNextRefundCount > 0) {
          this.failNextRefundCount--;
          return Response.json(
            { error: { message: 'Temporary refund error' } },
            { status: this.failNextRefundStatus },
          );
        }
        const idempotencyKey = headers['Idempotency-Key'] ?? null;
        if (idempotencyKey && this.refundsByIdempotencyKey.has(idempotencyKey)) {
          return Response.json(this.refundsByIdempotencyKey.get(idempotencyKey));
        }
        const params = new URLSearchParams(body);
        const paymentIntent = params.get('payment_intent');
        const charge = params.get('charge');
        const matchedInvoice = this.invoices.find(
          inv =>
            (paymentIntent && (
              inv.payment_intent === paymentIntent ||
              inv.basilPayments?.some(p => p.payment.payment_intent === paymentIntent)
            )) ||
            (charge && (
              inv.charge === charge ||
              inv.basilPayments?.some(p => p.payment.charge === charge)
            )),
        );
        const refund: FakeStripeRefund = {
          id: `re_fake_${this.nextRefund++}`,
          amount: matchedInvoice?.amount_paid ?? 1000,
          currency: matchedInvoice?.currency ?? 'eur',
          status: 'succeeded',
          payment_intent: paymentIntent,
          charge,
          reason: params.get('reason'),
          idempotencyKey,
        };
        this.refunds.push(refund);
        if (idempotencyKey) {
          this.refundsByIdempotencyKey.set(idempotencyKey, refund);
        }
        return Response.json(refund);
      }

      throw new Error(`Unexpected Stripe API call: ${method} ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }
}

describe('billing routes (organization billing)', () => {
  let sqlite: DatabaseSync;
  let env: Env;
  let fakeStripe: FakeStripe;

  beforeEach(async () => {
    const db = createSqliteD1();
    sqlite = db.sqlite;
    fakeStripe = new FakeStripe();
    fakeStripe.install();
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

  it('creates an org Stripe customer with org_id metadata, starts checkout, and reuses an open unexpired checkout session', async () => {
    // Admin 1 starts checkout for the active org (POST JSON).
    const first = await request(env, '/billing/checkout?tier=pro', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ADMIN_ACME}` },
    });
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ url: 'https://stripe.test/checkout/cs_fake_1' });

    const customerCall = fakeStripe.calls.find(c => c.method === 'POST' && c.path === '/customers');
    expect(customerCall?.body).toContain('metadata%5Borg_id%5D=org_acme');
    expect(customerCall?.body).toContain('name=Acme+Corp');
    expect(customerCall?.body).toContain('email=admin1%40example.com');

    const checkoutCall = fakeStripe.calls.find(c => c.method === 'POST' && c.path === '/checkout/sessions');
    expect(checkoutCall?.body).toContain('customer=cus_fake_1');
    expect(checkoutCall?.body).toContain('line_items%5B0%5D%5Bprice%5D=price_pro_eur_10');
    expect(checkoutCall?.body).toContain('metadata%5Borg_id%5D=org_acme');
    expect(checkoutCall?.body).toContain('subscription_data%5Bmetadata%5D%5Borg_id%5D=org_acme');
    expect(checkoutCall?.body).toContain('metadata%5Bvanish_tier%5D=pro');
    expect(checkoutCall?.body).toContain('subscription_data%5Bmetadata%5D%5Bvanish_tier%5D=pro');
    expect(checkoutCall?.body).toContain('success_url=https%3A%2F%2Fvanish.sh%2Fbilling%2Fsuccess%3Ftier%3Dpro');
    expect(checkoutCall?.body).toContain('cancel_url=https%3A%2F%2Fvanish.sh%2Fbilling%2Fcancel');

    expect(orgRow('org_acme')).toMatchObject({ stripe_customer_id: 'cus_fake_1', plan: 'free' });

    const events = allEvents();
    expect(events).toEqual([
      expect.objectContaining({
        name: 'upgrade_clicked',
        user_id: 'admin1',
        properties: JSON.stringify({ tier: 'free', target_tier: 'pro', checkout_provider: 'stripe' }),
      }),
    ]);
    expect(events[0].properties).not.toContain('cus_fake_1');
    expect(events[0].properties).not.toContain('price_pro_eur_10');

    // Second admin starting checkout while cs_fake_1 is still open gets the SAME checkout URL
    // without creating a second Stripe customer or a second checkout session.
    const second = await request(env, '/billing/checkout?org=acme', {
      headers: { Authorization: `Bearer ${OWNER_PERSONAL}` },
    });
    expect(second.status).toBe(302);
    expect(second.headers.get('Location')).toBe('https://stripe.test/checkout/cs_fake_1');
    expect(fakeStripe.calls.filter(c => c.method === 'POST' && c.path === '/customers')).toHaveLength(1);
    expect(fakeStripe.calls.filter(c => c.method === 'POST' && c.path === '/checkout/sessions')).toHaveLength(1);

    // Once cs_fake_1 expires, a new checkout session IS created reusing the same customer.
    fakeStripe.sessions[0].expires_at = Math.floor(Date.now() / 1000) - 60;
    const third = await request(env, '/billing/checkout?org=acme', {
      method: 'POST',
      headers: { Authorization: `Bearer ${OWNER_PERSONAL}` },
    });
    expect(third.status).toBe(200);
    expect(await third.json()).toEqual({ url: 'https://stripe.test/checkout/cs_fake_2' });
    expect(fakeStripe.calls.filter(c => c.method === 'POST' && c.path === '/customers')).toHaveLength(1);
    expect(fakeStripe.calls.filter(c => c.method === 'POST' && c.path === '/checkout/sessions')).toHaveLength(2);
  });

  it.each(['active', 'trialing', 'past_due'])(
    'refuses checkout with 409 when Stripe already has a %s subscription for the org customer',
    async (status) => {
      sqlite.prepare("UPDATE orgs SET stripe_customer_id = 'cus_existing' WHERE id = 'org_acme'").run();
      fakeStripe.addSubscription({ id: 'sub_in_stripe', status, customer: 'cus_existing' });

      const res = await request(env, '/billing/checkout', {
        method: 'POST',
        headers: { Authorization: `Bearer ${ADMIN_ACME}` },
      });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        manageBilling: true,
        org: 'acme',
      });
      expect(fakeStripe.calls.filter(c => c.method === 'POST' && c.path === '/checkout/sessions')).toHaveLength(0);
    },
  );

  it('reproduces the two-admins double-purchase race: keeps sub_1, cancels duplicate sub_2, logs duplicate_subscription_cancelled, and ignores sub_2 cancellation', async () => {
    sqlite.prepare("UPDATE orgs SET stripe_customer_id = 'cus_acme' WHERE id = 'org_acme'").run();
    seedCustomDomain('acme.example.com', 'owner1', 'org_acme');
    fakeStripe.addSubscription({ id: 'sub_1', status: 'active', customer: 'cus_acme' });
    fakeStripe.addSubscription({ id: 'sub_2', status: 'active', customer: 'cus_acme' });

    // Admin 1's checkout completes first -> org_acme records sub_1.
    const complete1 = JSON.stringify({
      type: 'checkout.session.completed',
      data: {
        object: {
          metadata: { org_id: 'org_acme', vanish_tier: 'pro' },
          customer: 'cus_acme',
          subscription: 'sub_1',
        },
      },
    });
    expect((await sendSignedWebhook(env, complete1)).status).toBe(200);
    expect(orgRow('org_acme')).toMatchObject({ plan: 'pro', stripe_subscription_id: 'sub_1' });

    // Admin 2's checkout completes right after with sub_2 -> MUST NOT overwrite sub_1;
    // cancels sub_2 immediately and logs duplicate_subscription_cancelled with both ids.
    const complete2 = JSON.stringify({
      type: 'checkout.session.completed',
      data: {
        object: {
          metadata: { org_id: 'org_acme', vanish_tier: 'pro' },
          customer: 'cus_acme',
          subscription: 'sub_2',
        },
      },
    });
    expect((await sendSignedWebhook(env, complete2)).status).toBe(200);
    expect(orgRow('org_acme')).toMatchObject({ plan: 'pro', stripe_subscription_id: 'sub_1' });
    expect(fakeStripe.cancelledIds).toEqual(['sub_2']);
    expect(fakeStripe.subscriptions.get('sub_2')?.status).toBe('canceled');

    const dupEvent = allEvents().find(e => e.name === 'duplicate_subscription_cancelled');
    expect(dupEvent).toBeDefined();
    expect(JSON.parse(dupEvent!.properties)).toMatchObject({
      org_id: 'org_acme',
      kept_subscription_id: 'sub_1',
      cancelled_subscription_id: 'sub_2',
    });

    // Renewal for sub_1 keeps sub_1 and Pro.
    const renew1 = JSON.stringify({
      type: 'customer.subscription.updated',
      data: {
        object: {
          id: 'sub_1',
          status: 'active',
          customer: 'cus_acme',
          metadata: { org_id: 'org_acme', vanish_tier: 'pro' },
        },
      },
    });
    expect((await sendSignedWebhook(env, renew1)).status).toBe(200);
    expect(orgRow('org_acme')).toMatchObject({ plan: 'pro', stripe_subscription_id: 'sub_1' });

    // Unpaid and deleted events for duplicate sub_2 NEVER downgrade org_acme (which holds sub_1).
    const unpaid2 = JSON.stringify({
      type: 'customer.subscription.updated',
      data: {
        object: {
          id: 'sub_2',
          status: 'unpaid',
          customer: 'cus_acme',
          metadata: { org_id: 'org_acme' },
        },
      },
    });
    const deleted2 = JSON.stringify({
      type: 'customer.subscription.deleted',
      data: {
        object: {
          id: 'sub_2',
          status: 'canceled',
          customer: 'cus_acme',
          metadata: { org_id: 'org_acme' },
        },
      },
    });
    expect((await sendSignedWebhook(env, unpaid2)).status).toBe(200);
    expect((await sendSignedWebhook(env, deleted2)).status).toBe(200);
    expect(orgRow('org_acme')).toMatchObject({ plan: 'pro', stripe_subscription_id: 'sub_1' });
    expect(domainRow('acme.example.com').grace_expires_at).toBeNull();

    // Also verify duplicate arrival via customer.subscription.created is cancelled the same way.
    fakeStripe.addSubscription({ id: 'sub_3', status: 'active', customer: 'cus_acme' });
    const created3 = JSON.stringify({
      type: 'customer.subscription.created',
      data: {
        object: {
          id: 'sub_3',
          status: 'active',
          customer: 'cus_acme',
          metadata: { org_id: 'org_acme', vanish_tier: 'pro' },
        },
      },
    });
    expect((await sendSignedWebhook(env, created3)).status).toBe(200);
    expect(orgRow('org_acme')).toMatchObject({ plan: 'pro', stripe_subscription_id: 'sub_1' });
    expect(fakeStripe.cancelledIds).toEqual(['sub_2', 'sub_3']);
  });

  it('prevents late or out-of-order active webhooks after cancellation from re-upgrading the org, and never upgrades by customer id alone', async () => {
    sqlite.prepare("UPDATE orgs SET plan = 'pro', stripe_customer_id = 'cus_acme', stripe_subscription_id = 'sub_old' WHERE id = 'org_acme'").run();
    fakeStripe.addSubscription({ id: 'sub_old', status: 'canceled', customer: 'cus_acme' });

    // 1) Subscription deleted arrives first -> org downgrades to free and records sub_old as cancelled.
    const deletedOld = JSON.stringify({
      type: 'customer.subscription.deleted',
      data: {
        object: {
          id: 'sub_old',
          status: 'canceled',
          customer: 'cus_acme',
          metadata: { org_id: 'org_acme' },
        },
      },
    });
    expect((await sendSignedWebhook(env, deletedOld)).status).toBe(200);
    expect(orgRow('org_acme')).toMatchObject({ plan: 'free', stripe_subscription_id: null });
    const cancelAudit = allEvents().find(e => e.name === 'subscription_cancelled');
    expect(cancelAudit).toBeDefined();
    expect(JSON.parse(cancelAudit!.properties)).toMatchObject({
      org_id: 'org_acme',
      subscription_id: 'sub_old',
    });

    // 2) Late/retried customer.subscription.updated(active) and checkout.session.completed for sub_old MUST be ignored.
    const lateUpdated = JSON.stringify({
      type: 'customer.subscription.updated',
      data: {
        object: {
          id: 'sub_old',
          status: 'active',
          customer: 'cus_acme',
          metadata: { org_id: 'org_acme', vanish_tier: 'pro' },
        },
      },
    });
    const lateCheckout = JSON.stringify({
      type: 'checkout.session.completed',
      data: {
        object: {
          metadata: { org_id: 'org_acme', vanish_tier: 'pro' },
          customer: 'cus_acme',
          subscription: 'sub_old',
        },
      },
    });
    expect((await sendSignedWebhook(env, lateUpdated)).status).toBe(200);
    expect((await sendSignedWebhook(env, lateCheckout)).status).toBe(200);
    expect(orgRow('org_acme')).toMatchObject({ plan: 'free', stripe_subscription_id: null });

    // 3) Out-of-order: active webhook for sub_already_dead arrives BEFORE deleted webhook,
    //    but Stripe live GET /v1/subscriptions/sub_already_dead returns status='canceled' -> MUST NOT upgrade.
    fakeStripe.addSubscription({ id: 'sub_already_dead', status: 'canceled', customer: 'cus_acme' });
    const outOfOrderActive = JSON.stringify({
      type: 'customer.subscription.updated',
      data: {
        object: {
          id: 'sub_already_dead',
          status: 'active',
          customer: 'cus_acme',
          metadata: { org_id: 'org_acme', vanish_tier: 'pro' },
        },
      },
    });
    expect((await sendSignedWebhook(env, outOfOrderActive)).status).toBe(200);
    expect(orgRow('org_acme')).toMatchObject({ plan: 'free', stripe_subscription_id: null });

    // 4) Active event with NO metadata and only customer='cus_acme' (not linked by stripe_subscription_id)
    //    MUST NOT match org_acme by customer id alone.
    fakeStripe.addSubscription({ id: 'sub_unlinked', status: 'active', customer: 'cus_acme' });
    const customerOnlyEvent = JSON.stringify({
      type: 'customer.subscription.updated',
      data: {
        object: {
          id: 'sub_unlinked',
          status: 'active',
          customer: 'cus_acme',
          metadata: {},
        },
      },
    });
    expect((await sendSignedWebhook(env, customerOnlyEvent)).status).toBe(200);
    expect(orgRow('org_acme')).toMatchObject({ plan: 'free', stripe_subscription_id: null });
  });

  it('allows admins/owners to open checkout and portal while rejecting members, outsiders, and service keys', async () => {
    sqlite.prepare("UPDATE orgs SET stripe_customer_id = 'cus_acme_existing' WHERE id = 'org_acme'").run();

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

    // Admin can open portal (POST JSON and GET redirect) without leaking API keys in URL.
    const adminPortal = await request(env, '/billing/portal', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ADMIN_ACME}` },
    });
    expect(adminPortal.status).toBe(200);
    expect(await adminPortal.json()).toEqual({ url: 'https://stripe.test/portal/cus_acme_existing' });
    const portalCall = fakeStripe.calls.find(c => c.method === 'POST' && c.path === '/billing_portal/sessions');
    expect(portalCall?.body).toContain('customer=cus_acme_existing');
    expect(portalCall?.body).toContain('return_url=https%3A%2F%2Fvanish.sh%2Fdashboard%23billing');
    expect(portalCall?.body).not.toContain('vnsh_');

    const adminPortalGet = await request(env, '/billing/portal?org=acme', {
      headers: { Authorization: `Bearer ${OWNER_PERSONAL}` },
    });
    expect(adminPortalGet.status).toBe(302);
    expect(adminPortalGet.headers.get('Location')).toBe('https://stripe.test/portal/cus_acme_existing');

    // /me reflects has_billing_account per org + role.
    const adminMe = await (await request(env, '/me', { headers: { Authorization: `Bearer ${ADMIN_ACME}` } })).json() as {
      billing: { has_billing_account: boolean; can_manage: boolean; org: string };
    };
    const memberMe = await (await request(env, '/me', { headers: { Authorization: `Bearer ${MEMBER_ACME}` } })).json() as {
      billing: { has_billing_account: boolean; can_manage: boolean; org: string };
    };
    expect(adminMe.billing).toMatchObject({ has_billing_account: true, can_manage: true, org: 'acme' });
    expect(memberMe.billing).toMatchObject({ has_billing_account: false, can_manage: false, org: 'acme' });
  });

  it('reports per-org billing in /me and lets a personal Pro subscriber open /billing/portal?org=personal while session is on a team org', async () => {
    sqlite.prepare("UPDATE orgs SET plan = 'pro', stripe_customer_id = 'cus_personal_pro', stripe_subscription_id = 'sub_p' WHERE id = 'porg_owner1'").run();
    sqlite.prepare("UPDATE users SET current_org_id = 'org_acme' WHERE id = 'owner1'").run();

    // Dashboard session is on free team org (acme), while personal org is Pro with a Stripe customer.
    const me = await (await request(env, '/me', {
      headers: { Authorization: `Bearer ${OWNER_WEB}` },
    })).json() as {
      tier: Tier;
      billing: {
        has_billing_account: boolean;
        can_manage: boolean;
        org: string;
        orgs: Array<{ slug: string; personal: boolean; plan: OrgPlan; can_manage: boolean; has_billing_account: boolean; current: boolean }>;
      };
    };

    expect(me.tier).toBe('free');
    expect(me.billing.has_billing_account).toBe(false);
    expect(me.billing.org).toBe('acme');
    expect(me.billing.orgs).toEqual([
      { slug: '~owner1', personal: true, plan: 'pro', can_manage: true, has_billing_account: true, current: false },
      { slug: 'acme', personal: false, plan: 'free', can_manage: true, has_billing_account: false, current: true },
    ]);

    // Portal with ?org=personal reaches the personal Stripe customer even while the session is on acme.
    const portalPost = await request(env, '/billing/portal?org=personal', {
      method: 'POST',
      headers: { Authorization: `Bearer ${OWNER_WEB}` },
    });
    expect(portalPost.status).toBe(200);
    expect(await portalPost.json()).toEqual({ url: 'https://stripe.test/portal/cus_personal_pro' });

    const portalGet = await request(env, '/billing/portal?org=personal', {
      headers: { Authorization: `Bearer ${OWNER_WEB}` },
    });
    expect(portalGet.status).toBe(302);
    expect(portalGet.headers.get('Location')).toBe('https://stripe.test/portal/cus_personal_pro');
  });

  it('checks the target org plan (not active org) so a free user on a Pro team org can upgrade their personal org', async () => {
    sqlite.prepare("UPDATE orgs SET plan = 'pro' WHERE id = 'org_acme'").run();
    sqlite.prepare("UPDATE users SET current_org_id = 'org_acme' WHERE id = 'owner1'").run();

    // Checkout targeting the active Pro team org is rejected as already on Pro.
    const activePro = await request(env, '/billing/checkout', {
      method: 'POST',
      headers: { Authorization: `Bearer ${OWNER_WEB}` },
    });
    expect(activePro.status).toBe(400);
    expect(await activePro.json()).toMatchObject({ error: 'Already on Pro tier', tier: 'pro', org: 'acme' });

    // Checkout explicitly targeting personal succeeds even while the session is on Pro team org.
    const personalCheckout = await request(env, '/billing/checkout', {
      method: 'POST',
      headers: { Authorization: `Bearer ${OWNER_WEB}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ org: 'personal' }),
    });
    expect(personalCheckout.status).toBe(200);
    expect(await personalCheckout.json()).toEqual({ url: 'https://stripe.test/checkout/cs_fake_1' });
    const customerCall = fakeStripe.calls.find(c => c.method === 'POST' && c.path === '/customers');
    expect(customerCall?.body).toContain('metadata%5Borg_id%5D=porg_owner1');
  });

  it('refuses checkout for unlimited orgs (by plan column or UNLIMITED_ORG_SLUGS) without calling Stripe', async () => {
    seedOrg('org_tvc', 'tvc', 'The Vibe Company', 'free', [['owner1', 'owner']]);
    seedOrg('org_vip', 'vip', 'VIP Org', 'unlimited', [['owner1', 'owner']]);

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
    expect(fakeStripe.calls).toHaveLength(0);
  });

  it('activates an org subscription via signed webhook, upgrades every member to Pro, and handles duplicate delivery idempotently', async () => {
    fakeStripe.addSubscription({ id: 'sub_acme_1', status: 'active', customer: 'cus_acme_1' });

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

    const ownerPersonalMe = await (await request(env, '/me', {
      headers: { Authorization: `Bearer ${OWNER_PERSONAL}` },
    })).json() as { tier: Tier };
    expect(ownerPersonalMe.tier).toBe('free');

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
    fakeStripe.addSubscription({ id: 'sub_legacy_1', status: 'active', customer: 'cus_legacy_1' });
    fakeStripe.addSubscription({ id: 'sub_legacy_admin', status: 'active', customer: 'cus_legacy_admin' });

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
    sqlite.prepare("UPDATE orgs SET plan = 'pro', stripe_customer_id = 'cus_acme', stripe_subscription_id = 'sub_acme' WHERE id = 'org_acme'").run();
    sqlite.prepare("UPDATE orgs SET plan = 'pro', stripe_customer_id = 'cus_own', stripe_subscription_id = 'sub_own' WHERE id = 'porg_owner1'").run();
    seedCustomDomain('acme.example.com', 'owner1', 'org_acme');
    seedCustomDomain('personal.example.com', 'owner1', 'porg_owner1');
    fakeStripe.addSubscription({ id: 'sub_acme', status: 'active', customer: 'cus_acme' });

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
    expect(domainRow('acme.example.com').grace_expires_at).not.toBeNull();
    expect(domainRow('personal.example.com').grace_expires_at).toBeNull();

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
    fakeStripe.subscriptions.get('sub_acme')!.status = 'canceled';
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
    expect(fakeStripe.calls).toHaveLength(0);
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

  // --- Hardening findings 1–5 ----------------------------------------------

  it('refunds a duplicate subscription paid invoice in full with idempotency key, logs both audit events, and sends one plain-text alert email to owners/admins + OPS_ALERT_EMAIL', async () => {
    const alertEnv: Env = {
      ...env,
      RESEND_API_KEY: 're_test_key',
      ACCESS_EMAIL_FROM: 'Vanish <access@vanish.sh>',
      OPS_ALERT_EMAIL: 'ops@vanish.sh',
    };
    sqlite.prepare("UPDATE orgs SET plan = 'pro', stripe_customer_id = 'cus_acme', stripe_subscription_id = 'sub_1' WHERE id = 'org_acme'").run();
    fakeStripe.addSubscription({ id: 'sub_1', status: 'active', customer: 'cus_acme' });
    fakeStripe.addSubscription({ id: 'sub_2', status: 'active', customer: 'cus_acme' });
    fakeStripe.addInvoice({
      id: 'in_dup_2',
      subscription: 'sub_2',
      status: 'paid',
      amount_paid: 1000,
      currency: 'eur',
      payment_intent: 'pi_dup_2',
      charge: 'ch_dup_2',
    });

    const dupCheckout = JSON.stringify({
      type: 'checkout.session.completed',
      data: {
        object: {
          metadata: { org_id: 'org_acme', vanish_tier: 'pro' },
          customer: 'cus_acme',
          subscription: 'sub_2',
        },
      },
    });
    const res = await sendSignedWebhook(alertEnv, dupCheckout);
    expect(res.status).toBe(200);

    expect(orgRow('org_acme')).toMatchObject({ plan: 'pro', stripe_subscription_id: 'sub_1' });
    expect(fakeStripe.cancelledIds).toEqual(['sub_2']);
    expect(fakeStripe.refunds).toEqual([
      expect.objectContaining({
        id: 're_fake_1',
        amount: 1000,
        currency: 'eur',
        payment_intent: 'pi_dup_2',
        reason: 'duplicate',
        idempotencyKey: 'refund:sub_2',
      }),
    ]);

    const cancelEvent = allEvents().find(e => e.name === 'duplicate_subscription_cancelled');
    expect(cancelEvent).toBeDefined();
    expect(JSON.parse(cancelEvent!.properties)).toMatchObject({
      org_id: 'org_acme',
      kept_subscription_id: 'sub_1',
      cancelled_subscription_id: 'sub_2',
      amount: 1000,
      currency: 'eur',
    });

    const refundEvent = allEvents().find(e => e.name === 'duplicate_subscription_refunded');
    expect(refundEvent).toBeDefined();
    expect(JSON.parse(refundEvent!.properties)).toMatchObject({
      org_id: 'org_acme',
      kept_subscription_id: 'sub_1',
      cancelled_subscription_id: 'sub_2',
      invoice_id: 'in_dup_2',
      refund_id: 're_fake_1',
      amount: 1000,
      currency: 'eur',
    });

    // Exactly one plain-text email sent to owners/admins + OPS_ALERT_EMAIL (never regular members).
    expect(fakeStripe.emails).toHaveLength(1);
    expect(fakeStripe.emails[0]).toMatchObject({
      from: 'Vanish <access@vanish.sh>',
      to: ['admin1@example.com', 'owner1@example.com', 'ops@vanish.sh'],
      idempotencyKey: 'duplicate-sub-alert:org_acme:sub_2',
    });
    expect(fakeStripe.emails[0].to).not.toContain('member1@example.com');
    expect(fakeStripe.emails[0].subject).toMatch(/cancelled and refunded/i);
    expect(fakeStripe.emails[0].text).toContain('charged twice');
    expect(fakeStripe.emails[0].text).toContain('10.00 EUR');
    expect(fakeStripe.emails[0].text).toContain('sub_1');
    expect(fakeStripe.emails[0].text).toContain('sub_2');
    expect(fakeStripe.emails[0].text).toContain('re_fake_1');

    // Duplicate delivery after completion is a no-op (no second refund or email).
    expect((await sendSignedWebhook(alertEnv, dupCheckout)).status).toBe(200);
    expect(fakeStripe.refunds).toHaveLength(1);
    expect(fakeStripe.emails).toHaveLength(1);
  });

  it('refunds charge-only paid invoices and handles unset OPS_ALERT_EMAIL or Resend outages without crashing', async () => {
    const noOpsEnv: Env = {
      ...env,
      RESEND_API_KEY: 're_test_key',
      ACCESS_EMAIL_FROM: 'Vanish <access@vanish.sh>',
      OPS_ALERT_EMAIL: undefined,
    };
    sqlite.prepare("UPDATE orgs SET plan = 'pro', stripe_customer_id = 'cus_acme', stripe_subscription_id = 'sub_1' WHERE id = 'org_acme'").run();
    fakeStripe.addSubscription({ id: 'sub_1', status: 'active', customer: 'cus_acme' });
    fakeStripe.addSubscription({ id: 'sub_charge_only', status: 'active', customer: 'cus_acme' });
    fakeStripe.addInvoice({
      id: 'in_charge_only',
      subscription: 'sub_charge_only',
      status: 'paid',
      amount_paid: 1000,
      currency: 'eur',
      payment_intent: null,
      charge: 'ch_only_1',
    });

    const res = await sendSignedWebhook(noOpsEnv, JSON.stringify({
      type: 'customer.subscription.created',
      data: {
        object: {
          id: 'sub_charge_only',
          status: 'active',
          customer: 'cus_acme',
          metadata: { org_id: 'org_acme', vanish_tier: 'pro' },
        },
      },
    }));
    expect(res.status).toBe(200);
    expect(fakeStripe.refunds).toEqual([
      expect.objectContaining({
        charge: 'ch_only_1',
        payment_intent: null,
        idempotencyKey: 'refund:sub_charge_only',
      }),
    ]);
    expect(fakeStripe.emails).toHaveLength(1);
    expect(fakeStripe.emails[0].to).toEqual(['admin1@example.com', 'owner1@example.com']);

    // Resend outage does not fail the webhook after cancel + refund succeed.
    fakeStripe.failResend = true;
    fakeStripe.addSubscription({ id: 'sub_resend_down', status: 'active', customer: 'cus_acme' });
    fakeStripe.addInvoice({
      id: 'in_resend_down',
      subscription: 'sub_resend_down',
      status: 'paid',
      amount_paid: 1000,
      currency: 'eur',
      payment_intent: 'pi_resend_down',
    });
    const res2 = await sendSignedWebhook(noOpsEnv, JSON.stringify({
      type: 'checkout.session.completed',
      data: {
        object: {
          metadata: { org_id: 'org_acme', vanish_tier: 'pro' },
          customer: 'cus_acme',
          subscription: 'sub_resend_down',
        },
      },
    }));
    expect(res2.status).toBe(200);
    expect(fakeStripe.refunds).toHaveLength(2);
    expect(allEvents().some(e => e.id === 'dup_refund:org_acme:sub_resend_down')).toBe(true);
  });

  it('completes duplicate cancel logging, idempotent refund, and alerting on retry when cancel succeeded in Stripe before response failed (even if deleted webhook interleaved)', async () => {
    const alertEnv: Env = {
      ...env,
      RESEND_API_KEY: 're_test_key',
      ACCESS_EMAIL_FROM: 'Vanish <access@vanish.sh>',
      OPS_ALERT_EMAIL: 'ops@vanish.sh',
    };
    sqlite.prepare("UPDATE orgs SET plan = 'pro', stripe_customer_id = 'cus_acme', stripe_subscription_id = 'sub_1' WHERE id = 'org_acme'").run();
    fakeStripe.addSubscription({ id: 'sub_1', status: 'active', customer: 'cus_acme' });
    fakeStripe.addSubscription({ id: 'sub_retry_cancel', status: 'active', customer: 'cus_acme' });
    fakeStripe.addInvoice({
      id: 'in_retry_cancel',
      subscription: 'sub_retry_cancel',
      status: 'paid',
      amount_paid: 1000,
      currency: 'eur',
      payment_intent: 'pi_retry_cancel',
    });
    // Stripe executes the cancel (setting status='canceled') then drops the response (500).
    fakeStripe.failCancelAfterMutate.add('sub_retry_cancel');

    const dupWebhook = JSON.stringify({
      type: 'checkout.session.completed',
      data: {
        object: {
          metadata: { org_id: 'org_acme', vanish_tier: 'pro' },
          customer: 'cus_acme',
          subscription: 'sub_retry_cancel',
        },
      },
    });

    // Attempt 1 fails with 500 after Stripe already cancelled sub_retry_cancel.
    const attempt1 = await sendSignedWebhook(alertEnv, dupWebhook);
    expect(attempt1.status).toBe(500);
    expect(fakeStripe.subscriptions.get('sub_retry_cancel')?.status).toBe('canceled');
    expect(fakeStripe.refunds).toHaveLength(0);
    expect(allEvents().filter(e => e.name === 'duplicate_subscription_cancelled')).toHaveLength(0);

    // Even if Stripe delivers customer.subscription.deleted before the retry arrives,
    // org_acme keeps sub_1 and the pending cleanup survives for the retry.
    const interleavedDeleted = await sendSignedWebhook(alertEnv, JSON.stringify({
      type: 'customer.subscription.deleted',
      data: {
        object: {
          id: 'sub_retry_cancel',
          status: 'canceled',
          customer: 'cus_acme',
          metadata: { org_id: 'org_acme' },
        },
      },
    }));
    expect(interleavedDeleted.status).toBe(200);
    expect(orgRow('org_acme')).toMatchObject({ plan: 'pro', stripe_subscription_id: 'sub_1' });

    // Attempt 2 (Stripe retry): MUST log duplicate_subscription_cancelled, refund idempotently,
    // log duplicate_subscription_refunded, and send the alert email without calling DELETE again.
    const attempt2 = await sendSignedWebhook(alertEnv, dupWebhook);
    expect(attempt2.status).toBe(200);
    expect(fakeStripe.cancelledIds).toEqual(['sub_retry_cancel']);
    expect(fakeStripe.refunds).toEqual([
      expect.objectContaining({
        payment_intent: 'pi_retry_cancel',
        amount: 1000,
        idempotencyKey: 'refund:sub_retry_cancel',
      }),
    ]);
    expect(allEvents().find(e => e.id === 'dup_cancel:org_acme:sub_retry_cancel')).toBeDefined();
    expect(allEvents().find(e => e.id === 'dup_refund:org_acme:sub_retry_cancel')).toBeDefined();
    expect(fakeStripe.emails).toHaveLength(1);

    // Attempt 3: clean no-op.
    expect((await sendSignedWebhook(alertEnv, dupWebhook)).status).toBe(200);
    expect(fakeStripe.refunds).toHaveLength(1);
    expect(fakeStripe.emails).toHaveLength(1);
  });

  it('retries refund idempotently when refund fails on first attempt, and also recovers when duplicate is already canceled in Stripe without a prior pending record', async () => {
    const alertEnv: Env = {
      ...env,
      RESEND_API_KEY: 're_test_key',
      ACCESS_EMAIL_FROM: 'Vanish <access@vanish.sh>',
    };
    sqlite.prepare("UPDATE orgs SET plan = 'pro', stripe_customer_id = 'cus_acme', stripe_subscription_id = 'sub_1' WHERE id = 'org_acme'").run();
    fakeStripe.addSubscription({ id: 'sub_1', status: 'active', customer: 'cus_acme' });
    fakeStripe.addSubscription({ id: 'sub_refund_retry', status: 'active', customer: 'cus_acme' });
    fakeStripe.addInvoice({
      id: 'in_refund_retry',
      subscription: 'sub_refund_retry',
      status: 'paid',
      amount_paid: 1000,
      currency: 'eur',
      payment_intent: 'pi_refund_retry',
    });
    fakeStripe.failNextRefundCount = 1;

    const retryBody = JSON.stringify({
      type: 'customer.subscription.created',
      data: {
        object: {
          id: 'sub_refund_retry',
          status: 'active',
          customer: 'cus_acme',
          metadata: { org_id: 'org_acme', vanish_tier: 'pro' },
        },
      },
    });
    expect((await sendSignedWebhook(alertEnv, retryBody)).status).toBe(500);
    expect(fakeStripe.refunds).toHaveLength(0);
    expect(allEvents().find(e => e.id === 'dup_cancel:org_acme:sub_refund_retry')).toBeDefined();

    // Retry completes refund and alert.
    expect((await sendSignedWebhook(alertEnv, retryBody)).status).toBe(200);
    expect(fakeStripe.refunds).toEqual([
      expect.objectContaining({
        payment_intent: 'pi_refund_retry',
        idempotencyKey: 'refund:sub_refund_retry',
      }),
    ]);
    expect(fakeStripe.subscriptions.get('sub_refund_retry')?.metadata).toMatchObject({
      vanish_duplicate_of: 'sub_1',
    });
    expect(allEvents().find(e => e.id === 'dup_refund:org_acme:sub_refund_retry')).toBeDefined();
    expect(fakeStripe.emails).toHaveLength(1);

    // Flipped sub_precanceled: a canceled subscription with NO pending D1 row and NO
    // vanish_duplicate_of Stripe metadata MUST NOT be treated as a duplicate (no cancel, no refund, no email).
    fakeStripe.addSubscription({ id: 'sub_precanceled', status: 'canceled', customer: 'cus_acme' });
    fakeStripe.addInvoice({
      id: 'in_precanceled',
      subscription: 'sub_precanceled',
      status: 'paid',
      amount_paid: 1000,
      currency: 'eur',
      payment_intent: 'pi_precanceled',
    });
    const precanceledBody = JSON.stringify({
      type: 'checkout.session.completed',
      data: {
        object: {
          metadata: { org_id: 'org_acme', vanish_tier: 'pro' },
          customer: 'cus_acme',
          subscription: 'sub_precanceled',
        },
      },
    });
    expect((await sendSignedWebhook(alertEnv, precanceledBody)).status).toBe(200);
    expect(fakeStripe.cancelledIds).toEqual(['sub_refund_retry']);
    expect(fakeStripe.refunds).toHaveLength(1);
    expect(allEvents().find(e => e.id === 'dup_cancel:org_acme:sub_precanceled')).toBeUndefined();
    expect(allEvents().find(e => e.id === 'dup_refund:org_acme:sub_precanceled')).toBeUndefined();
    expect(fakeStripe.emails).toHaveLength(1);

    // Whereas a canceled subscription WITH durable Stripe metadata proof (vanish_duplicate_of='sub_1')
    // DOES complete duplicate cleanup, refund, and alerting even if the D1 pending row was lost.
    fakeStripe.addSubscription({
      id: 'sub_stamped_dup',
      status: 'canceled',
      customer: 'cus_acme',
      metadata: { vanish_duplicate_of: 'sub_1' },
    });
    fakeStripe.addInvoice({
      id: 'in_stamped_dup',
      subscription: 'sub_stamped_dup',
      status: 'paid',
      amount_paid: 1000,
      currency: 'eur',
      payment_intent: 'pi_stamped_dup',
    });
    expect((await sendSignedWebhook(alertEnv, JSON.stringify({
      type: 'checkout.session.completed',
      data: {
        object: {
          metadata: { org_id: 'org_acme', vanish_tier: 'pro' },
          customer: 'cus_acme',
          subscription: 'sub_stamped_dup',
        },
      },
    }))).status).toBe(200);
    expect(fakeStripe.refunds).toHaveLength(2);
    expect(fakeStripe.refunds[1]).toMatchObject({
      payment_intent: 'pi_stamped_dup',
      idempotencyKey: 'refund:sub_stamped_dup',
    });
    expect(allEvents().find(e => e.id === 'dup_cancel:org_acme:sub_stamped_dup')).toBeDefined();
    expect(allEvents().find(e => e.id === 'dup_refund:org_acme:sub_stamped_dup')).toBeDefined();
    expect(fakeStripe.emails).toHaveLength(2);
  });

  it('never refunds a legitimate subscription cancelled before PR #98 when resubscribed and old active events are replayed in any order', async () => {
    const alertEnv: Env = {
      ...env,
      RESEND_API_KEY: 're_test_key',
      ACCESS_EMAIL_FROM: 'Vanish <access@vanish.sh>',
      OPS_ALERT_EMAIL: 'ops@vanish.sh',
    };
    // Customer had sub_legacy_paid before PR #98 (canceled in Stripe, no sub_cancel: row in D1),
    // then later resubscribed with sub_current_active.
    sqlite.prepare("UPDATE orgs SET plan = 'pro', stripe_customer_id = 'cus_acme', stripe_subscription_id = 'sub_current_active' WHERE id = 'org_acme'").run();
    fakeStripe.addCustomer('cus_acme');
    fakeStripe.addSubscription({ id: 'sub_current_active', status: 'active', customer: 'cus_acme' });
    fakeStripe.addSubscription({ id: 'sub_legacy_a', status: 'canceled', customer: 'cus_acme' });
    fakeStripe.addSubscription({ id: 'sub_legacy_b', status: 'canceled', customer: 'cus_acme' });
    fakeStripe.addSubscription({ id: 'sub_legacy_c', status: 'canceled', customer: 'cus_acme' });
    for (const id of ['sub_legacy_a', 'sub_legacy_b', 'sub_legacy_c']) {
      fakeStripe.addInvoice({
        id: `in_${id}`,
        subscription: id,
        status: 'paid',
        amount_paid: 1000,
        currency: 'eur',
        payment_intent: `pi_${id}`,
      });
    }

    // Replay all 3 active event types across separate pre-PR-98 canceled subscriptions (no prior sub_cancel: rows).
    const replays = [
      {
        type: 'checkout.session.completed',
        data: { object: { metadata: { org_id: 'org_acme', vanish_tier: 'pro' }, customer: 'cus_acme', subscription: 'sub_legacy_a' } },
      },
      {
        type: 'customer.subscription.created',
        data: { object: { id: 'sub_legacy_b', status: 'active', customer: 'cus_acme', metadata: { org_id: 'org_acme', vanish_tier: 'pro' } } },
      },
      {
        type: 'customer.subscription.updated',
        data: { object: { id: 'sub_legacy_c', status: 'active', customer: 'cus_acme', metadata: { org_id: 'org_acme', vanish_tier: 'pro' } } },
      },
      // Also replay in reverse order on the same subscription.
      {
        type: 'customer.subscription.updated',
        data: { object: { id: 'sub_legacy_a', status: 'active', customer: 'cus_acme', metadata: { org_id: 'org_acme', vanish_tier: 'pro' } } },
      },
      {
        type: 'checkout.session.completed',
        data: { object: { metadata: { org_id: 'org_acme', vanish_tier: 'pro' }, customer: 'cus_acme', subscription: 'sub_legacy_c' } },
      },
    ];

    for (const payload of replays) {
      const res = await sendSignedWebhook(alertEnv, JSON.stringify(payload));
      expect(res.status).toBe(200);
    }

    expect(orgRow('org_acme')).toMatchObject({ plan: 'pro', stripe_subscription_id: 'sub_current_active' });
    expect(fakeStripe.cancelledIds).toEqual([]);
    expect(fakeStripe.refunds).toEqual([]);
    expect(fakeStripe.emails).toEqual([]);
    expect(allEvents().filter(e => e.name.startsWith('duplicate_subscription_'))).toEqual([]);
  });

  it('refunds duplicates across pre-basil and 2025-03-31.basil invoice payloads, and marks unresolvable paid invoices as needs_manual instead of claiming no refund was needed', async () => {
    const alertEnv: Env = {
      ...env,
      RESEND_API_KEY: 're_test_key',
      ACCESS_EMAIL_FROM: 'Vanish <access@vanish.sh>',
      OPS_ALERT_EMAIL: 'ops@vanish.sh',
    };
    sqlite.prepare("UPDATE orgs SET plan = 'pro', stripe_customer_id = 'cus_acme', stripe_subscription_id = 'sub_1' WHERE id = 'org_acme'").run();
    fakeStripe.addCustomer('cus_acme');
    fakeStripe.addSubscription({ id: 'sub_1', status: 'active', customer: 'cus_acme' });

    // 1) Pre-basil account rejects expand[]=data.payments with 400 -> fallback resolves payment_intent and refunds.
    fakeStripe.rejectInvoiceExpand = true;
    fakeStripe.addSubscription({ id: 'sub_pre_basil', status: 'active', customer: 'cus_acme' });
    fakeStripe.addInvoice({
      id: 'in_pre_basil',
      subscription: 'sub_pre_basil',
      status: 'paid',
      amount_paid: 1000,
      currency: 'eur',
      payment_intent: 'pi_pre_basil',
    });
    expect((await sendSignedWebhook(alertEnv, JSON.stringify({
      type: 'checkout.session.completed',
      data: { object: { metadata: { org_id: 'org_acme', vanish_tier: 'pro' }, customer: 'cus_acme', subscription: 'sub_pre_basil' } },
    }))).status).toBe(200);
    expect(fakeStripe.refunds).toContainEqual(expect.objectContaining({
      payment_intent: 'pi_pre_basil',
      idempotencyKey: 'refund:sub_pre_basil',
    }));
    fakeStripe.rejectInvoiceExpand = false;

    // 2) Basil expanded payments payload (no top-level payment_intent / charge).
    fakeStripe.addSubscription({ id: 'sub_basil_exp', status: 'active', customer: 'cus_acme' });
    fakeStripe.addInvoice({
      id: 'in_basil_exp',
      subscription: 'sub_basil_exp',
      status: 'paid',
      amount_paid: 1000,
      currency: 'eur',
      basilPayments: [
        { status: 'paid', payment: { type: 'payment_intent', payment_intent: 'pi_basil_exp' } },
      ],
    });
    expect((await sendSignedWebhook(alertEnv, JSON.stringify({
      type: 'checkout.session.completed',
      data: { object: { metadata: { org_id: 'org_acme', vanish_tier: 'pro' }, customer: 'cus_acme', subscription: 'sub_basil_exp' } },
    }))).status).toBe(200);
    expect(fakeStripe.refunds).toContainEqual(expect.objectContaining({
      payment_intent: 'pi_basil_exp',
      idempotencyKey: 'refund:sub_basil_exp',
    }));

    // 3) Basil /v1/invoice_payments fallback when expanded payments were absent.
    fakeStripe.addSubscription({ id: 'sub_basil_fb', status: 'active', customer: 'cus_acme' });
    fakeStripe.addInvoice({
      id: 'in_basil_fb',
      subscription: 'sub_basil_fb',
      status: 'paid',
      amount_paid: 1000,
      currency: 'eur',
      basilPayments: [
        { status: 'paid', payment: { type: 'charge', charge: 'ch_basil_fb' } },
      ],
      basilPaymentsEndpointOnly: true,
    });
    expect((await sendSignedWebhook(alertEnv, JSON.stringify({
      type: 'checkout.session.completed',
      data: { object: { metadata: { org_id: 'org_acme', vanish_tier: 'pro' }, customer: 'cus_acme', subscription: 'sub_basil_fb' } },
    }))).status).toBe(200);
    expect(fakeStripe.refunds).toContainEqual(expect.objectContaining({
      charge: 'ch_basil_fb',
      idempotencyKey: 'refund:sub_basil_fb',
    }));

    // 4) Paid invoice (amount_paid > 0) with NO resolvable payment_intent or charge -> error path (needs_manual),
    //    NEVER emails 'no refund was needed'.
    const emailsBefore = fakeStripe.emails.length;
    fakeStripe.addSubscription({ id: 'sub_no_ref', status: 'active', customer: 'cus_acme' });
    fakeStripe.addInvoice({
      id: 'in_no_ref',
      subscription: 'sub_no_ref',
      status: 'paid',
      amount_paid: 1000,
      currency: 'eur',
    });
    expect((await sendSignedWebhook(alertEnv, JSON.stringify({
      type: 'checkout.session.completed',
      data: { object: { metadata: { org_id: 'org_acme', vanish_tier: 'pro' }, customer: 'cus_acme', subscription: 'sub_no_ref' } },
    }))).status).toBe(200);

    const failedEvent = allEvents().find(e => e.id === 'dup_refund_failed:org_acme:sub_no_ref');
    expect(failedEvent).toBeDefined();
    expect(JSON.parse(failedEvent!.properties)).toMatchObject({
      org_id: 'org_acme',
      kept_subscription_id: 'sub_1',
      cancelled_subscription_id: 'sub_no_ref',
      amount: 1000,
      error_code: 'missing_payment_reference',
    });
    const newEmails = fakeStripe.emails.slice(emailsBefore);
    expect(newEmails).toHaveLength(2);
    expect(newEmails[0].to).toEqual(['ops@vanish.sh']);
    expect(newEmails[0].text).toContain('missing_payment_reference');
    expect(newEmails[1].to).toEqual(['admin1@example.com', 'owner1@example.com']);
    expect(newEmails[1].text).toContain('will contact you');
    expect(newEmails[1].text).not.toMatch(/no refund was needed/i);
  });

  it('stops retrying permanent 4xx refund errors (e.g. charge_disputed) with needs_manual + alerts + 200, while still retrying 429', async () => {
    const alertEnv: Env = {
      ...env,
      RESEND_API_KEY: 're_test_key',
      ACCESS_EMAIL_FROM: 'Vanish <access@vanish.sh>',
      OPS_ALERT_EMAIL: 'ops@vanish.sh',
    };
    sqlite.prepare("UPDATE orgs SET plan = 'pro', stripe_customer_id = 'cus_acme', stripe_subscription_id = 'sub_1' WHERE id = 'org_acme'").run();
    fakeStripe.addCustomer('cus_acme');
    fakeStripe.addSubscription({ id: 'sub_1', status: 'active', customer: 'cus_acme' });
    fakeStripe.addSubscription({ id: 'sub_disputed', status: 'active', customer: 'cus_acme' });
    fakeStripe.addInvoice({
      id: 'in_disputed',
      subscription: 'sub_disputed',
      status: 'paid',
      amount_paid: 1000,
      currency: 'eur',
      payment_intent: 'pi_disputed',
    });
    fakeStripe.failRefundError = {
      status: 400,
      code: 'charge_disputed',
      message: 'Charge has been disputed and cannot be refunded',
    };

    const disputedWebhook = JSON.stringify({
      type: 'checkout.session.completed',
      data: {
        object: {
          metadata: { org_id: 'org_acme', vanish_tier: 'pro' },
          customer: 'cus_acme',
          subscription: 'sub_disputed',
        },
      },
    });

    // Returns 200 (not 500!), records duplicate_subscription_refund_failed, marks pending row needs_manual, alerts ops + customer.
    expect((await sendSignedWebhook(alertEnv, disputedWebhook)).status).toBe(200);
    const failedEvent = allEvents().find(e => e.id === 'dup_refund_failed:org_acme:sub_disputed');
    expect(failedEvent).toBeDefined();
    expect(JSON.parse(failedEvent!.properties)).toMatchObject({
      org_id: 'org_acme',
      kept_subscription_id: 'sub_1',
      cancelled_subscription_id: 'sub_disputed',
      amount: 1000,
      error_code: 'charge_disputed',
      error_status: 400,
    });
    const pendingRow = sqlite.prepare(
      "SELECT response_json FROM idempotency_keys WHERE scope = 'duplicate-subscription' AND idempotency_key = 'sub_disputed'",
    ).get() as { response_json: string } | undefined;
    expect(pendingRow).toBeDefined();
    expect(JSON.parse(pendingRow!.response_json)).toMatchObject({
      state: 'needs_manual',
      error_code: 'charge_disputed',
    });
    expect(fakeStripe.emails).toHaveLength(2);
    expect(fakeStripe.emails[0].to).toEqual(['ops@vanish.sh']);
    expect(fakeStripe.emails[0].text).toContain('charge_disputed');
    expect(fakeStripe.emails[1].to).toEqual(['admin1@example.com', 'owner1@example.com']);
    expect(fakeStripe.emails[1].text).toContain('will contact you');

    // Replaying the webhook answers 200 without retrying refund or re-sending emails.
    const refundCallsBefore = fakeStripe.calls.filter(c => c.path === '/refunds').length;
    expect((await sendSignedWebhook(alertEnv, disputedWebhook)).status).toBe(200);
    expect(fakeStripe.calls.filter(c => c.path === '/refunds').length).toBe(refundCallsBefore);
    expect(fakeStripe.emails).toHaveLength(2);

    // By contrast, 429 rate-limit error IS retryable -> returns 500 then succeeds on retry.
    fakeStripe.failRefundError = null;
    fakeStripe.failNextRefundCount = 1;
    fakeStripe.failNextRefundStatus = 429;
    fakeStripe.addSubscription({ id: 'sub_rate_limited', status: 'active', customer: 'cus_acme' });
    fakeStripe.addInvoice({
      id: 'in_rate_limited',
      subscription: 'sub_rate_limited',
      status: 'paid',
      amount_paid: 1000,
      currency: 'eur',
      payment_intent: 'pi_rate_limited',
    });
    const rlBody = JSON.stringify({
      type: 'checkout.session.completed',
      data: {
        object: {
          metadata: { org_id: 'org_acme', vanish_tier: 'pro' },
          customer: 'cus_acme',
          subscription: 'sub_rate_limited',
        },
      },
    });
    expect((await sendSignedWebhook(alertEnv, rlBody)).status).toBe(500);
    expect((await sendSignedWebhook(alertEnv, rlBody)).status).toBe(200);
    expect(fakeStripe.refunds).toContainEqual(expect.objectContaining({
      payment_intent: 'pi_rate_limited',
      idempotencyKey: 'refund:sub_rate_limited',
    }));
  });

  it('promotes the pending duplicate instead of cancelling/refunding it when the kept subscription was cancelled before retry', async () => {
    const alertEnv: Env = {
      ...env,
      RESEND_API_KEY: 're_test_key',
      ACCESS_EMAIL_FROM: 'Vanish <access@vanish.sh>',
      OPS_ALERT_EMAIL: 'ops@vanish.sh',
    };
    sqlite.prepare("UPDATE orgs SET plan = 'pro', stripe_customer_id = 'cus_acme', stripe_subscription_id = 'sub_kept' WHERE id = 'org_acme'").run();
    seedCustomDomain('acme.example.com', 'owner1', 'org_acme');
    fakeStripe.addCustomer('cus_acme');
    fakeStripe.addSubscription({ id: 'sub_kept', status: 'active', customer: 'cus_acme' });
    fakeStripe.addSubscription({ id: 'sub_candidate', status: 'active', customer: 'cus_acme' });
    fakeStripe.addInvoice({
      id: 'in_candidate',
      subscription: 'sub_candidate',
      status: 'paid',
      amount_paid: 1000,
      currency: 'eur',
      payment_intent: 'pi_candidate',
    });
    // Fail BEFORE cancelling sub_candidate so the pending row is written while sub_candidate remains active.
    fakeStripe.failStampBeforeCancel.add('sub_candidate');

    const dupWebhook = JSON.stringify({
      type: 'checkout.session.completed',
      data: {
        object: {
          metadata: { org_id: 'org_acme', vanish_tier: 'pro' },
          customer: 'cus_acme',
          subscription: 'sub_candidate',
        },
      },
    });
    expect((await sendSignedWebhook(alertEnv, dupWebhook)).status).toBe(500);
    expect(fakeStripe.subscriptions.get('sub_candidate')?.status).toBe('active');
    expect(fakeStripe.cancelledIds).toEqual([]);

    // Meanwhile, sub_kept is cancelled!
    fakeStripe.subscriptions.get('sub_kept')!.status = 'canceled';
    expect((await sendSignedWebhook(alertEnv, JSON.stringify({
      type: 'customer.subscription.deleted',
      data: {
        object: {
          id: 'sub_kept',
          status: 'canceled',
          customer: 'cus_acme',
          metadata: { org_id: 'org_acme' },
        },
      },
    }))).status).toBe(200);
    expect(orgRow('org_acme')).toMatchObject({ plan: 'free', stripe_subscription_id: null });
    expect(domainRow('acme.example.com').grace_expires_at).not.toBeNull();

    // Retry for sub_candidate MUST promote sub_candidate to be the org's Pro subscription (no cancel, no refund, no email).
    expect((await sendSignedWebhook(alertEnv, dupWebhook)).status).toBe(200);
    expect(orgRow('org_acme')).toMatchObject({ plan: 'pro', stripe_subscription_id: 'sub_candidate' });
    expect(domainRow('acme.example.com').grace_expires_at).toBeNull();
    expect(fakeStripe.cancelledIds).toEqual([]);
    expect(fakeStripe.refunds).toEqual([]);
    expect(fakeStripe.emails).toEqual([]);
    const promoted = allEvents().find(e => e.id === 'dup_promote:org_acme:sub_candidate');
    expect(promoted).toBeDefined();
    expect(JSON.parse(promoted!.properties)).toMatchObject({
      org_id: 'org_acme',
      previous_kept_subscription_id: 'sub_kept',
      promoted_subscription_id: 'sub_candidate',
    });
    const pendingRow = sqlite.prepare(
      "SELECT 1 FROM idempotency_keys WHERE scope = 'duplicate-subscription' AND idempotency_key = 'sub_candidate'",
    ).get();
    expect(pendingRow).toBeUndefined();
  });

  it('keeps a past_due stored subscription when a raced duplicate arrives, cancels and refunds the duplicate, and restores Pro when the overdue invoice is paid', async () => {
    const alertEnv: Env = {
      ...env,
      RESEND_API_KEY: 're_test_key',
      ACCESS_EMAIL_FROM: 'Vanish <access@vanish.sh>',
    };
    sqlite.prepare("UPDATE orgs SET plan = 'pro', stripe_customer_id = 'cus_acme', stripe_subscription_id = 'sub_past_due' WHERE id = 'org_acme'").run();
    seedCustomDomain('acme.example.com', 'owner1', 'org_acme');
    fakeStripe.addSubscription({ id: 'sub_past_due', status: 'past_due', customer: 'cus_acme' });
    fakeStripe.addSubscription({ id: 'sub_raced_dup', status: 'active', customer: 'cus_acme' });
    fakeStripe.addInvoice({
      id: 'in_raced_dup',
      subscription: 'sub_raced_dup',
      status: 'paid',
      amount_paid: 1000,
      currency: 'eur',
      payment_intent: 'pi_raced_dup',
    });

    // 1) Original subscription goes past_due -> downgraded to free, keeps stripe_subscription_id='sub_past_due'.
    expect((await sendSignedWebhook(alertEnv, JSON.stringify({
      type: 'customer.subscription.updated',
      data: {
        object: {
          id: 'sub_past_due',
          status: 'past_due',
          customer: 'cus_acme',
          metadata: { org_id: 'org_acme' },
        },
      },
    }))).status).toBe(200);
    expect(orgRow('org_acme')).toMatchObject({ plan: 'free', stripe_subscription_id: 'sub_past_due' });
    expect(domainRow('acme.example.com').grace_expires_at).not.toBeNull();

    // 2) Raced duplicate completes -> MUST NOT replace sub_past_due; cancels & refunds sub_raced_dup instead.
    expect((await sendSignedWebhook(alertEnv, JSON.stringify({
      type: 'checkout.session.completed',
      data: {
        object: {
          metadata: { org_id: 'org_acme', vanish_tier: 'pro' },
          customer: 'cus_acme',
          subscription: 'sub_raced_dup',
        },
      },
    }))).status).toBe(200);
    expect(orgRow('org_acme')).toMatchObject({ plan: 'free', stripe_subscription_id: 'sub_past_due' });
    expect(fakeStripe.cancelledIds).toEqual(['sub_raced_dup']);
    expect(fakeStripe.refunds).toEqual([
      expect.objectContaining({
        payment_intent: 'pi_raced_dup',
        idempotencyKey: 'refund:sub_raced_dup',
      }),
    ]);

    // 3) Customer pays overdue invoice on sub_past_due -> returns to active, org restored to Pro, NOT cancelled.
    fakeStripe.subscriptions.get('sub_past_due')!.status = 'active';
    expect((await sendSignedWebhook(alertEnv, JSON.stringify({
      type: 'customer.subscription.updated',
      data: {
        object: {
          id: 'sub_past_due',
          status: 'active',
          customer: 'cus_acme',
          metadata: { org_id: 'org_acme', vanish_tier: 'pro' },
        },
      },
    }))).status).toBe(200);
    expect(orgRow('org_acme')).toMatchObject({ plan: 'pro', stripe_subscription_id: 'sub_past_due' });
    expect(domainRow('acme.example.com').grace_expires_at).toBeNull();
    expect(fakeStripe.cancelledIds).toEqual(['sub_raced_dup']);
  });

  it('recovers from a stored subscription id that returns 404 in Stripe on both active webhooks and checkout once customer sanity check passes, and refuses state changes when sanity check fails', async () => {
    // 1) Org holds stale sub_missing (not in Stripe -> 404) while cus_acme exists (200 sanity check).
    sqlite.prepare("UPDATE orgs SET plan = 'free', stripe_customer_id = 'cus_acme', stripe_subscription_id = 'sub_missing' WHERE id = 'org_acme'").run();
    fakeStripe.addCustomer('cus_acme');

    // Checkout MUST verify sub_missing, see 404 + customer 200, clear the stale subscription id, and create a checkout session (200, not 409).
    const checkoutRes = await request(env, '/billing/checkout', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ADMIN_ACME}` },
    });
    expect(checkoutRes.status).toBe(200);
    expect(await checkoutRes.json()).toEqual({ url: 'https://stripe.test/checkout/cs_fake_1' });
    expect(orgRow('org_acme')).toMatchObject({ plan: 'free', stripe_subscription_id: null });

    // Checkout still blocks with 409 when stored subscription exists and is past_due/active, and fails closed on 500.
    sqlite.prepare("UPDATE orgs SET plan = 'free', stripe_subscription_id = 'sub_still_past_due' WHERE id = 'org_acme'").run();
    fakeStripe.addSubscription({ id: 'sub_still_past_due', status: 'past_due', customer: 'cus_acme' });
    expect((await request(env, '/billing/checkout', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ADMIN_ACME}` },
    })).status).toBe(409);

    fakeStripe.failSubscriptionGetStatus.set('sub_still_past_due', 500);
    expect((await request(env, '/billing/checkout', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ADMIN_ACME}` },
    })).status).toBe(500);
    expect(orgRow('org_acme').stripe_subscription_id).toBe('sub_still_past_due');
    fakeStripe.failSubscriptionGetStatus.delete('sub_still_past_due');

    // 2) Active webhook for a new subscription when stored sub is 404 (and customer sanity check passes) -> 200 and activates new sub.
    sqlite.prepare("UPDATE orgs SET plan = 'pro', stripe_customer_id = 'cus_acme', stripe_subscription_id = 'sub_gone_in_stripe' WHERE id = 'org_acme'").run();
    fakeStripe.addSubscription({ id: 'sub_fresh', status: 'active', customer: 'cus_acme' });

    const activeFresh = await sendSignedWebhook(env, JSON.stringify({
      type: 'checkout.session.completed',
      data: {
        object: {
          metadata: { org_id: 'org_acme', vanish_tier: 'pro' },
          customer: 'cus_acme',
          subscription: 'sub_fresh',
        },
      },
    }));
    expect(activeFresh.status).toBe(200);
    expect(orgRow('org_acme')).toMatchObject({ plan: 'pro', stripe_subscription_id: 'sub_fresh' });

    // 3) Active webhook for a subscription id that itself is 404 in Stripe (and customer sanity passes) -> 200 and clears stale link.
    sqlite.prepare("UPDATE orgs SET plan = 'pro', stripe_customer_id = 'cus_acme', stripe_subscription_id = 'sub_self_404' WHERE id = 'org_acme'").run();
    const self404 = await sendSignedWebhook(env, JSON.stringify({
      type: 'customer.subscription.updated',
      data: {
        object: {
          id: 'sub_self_404',
          status: 'active',
          customer: 'cus_acme',
          metadata: { org_id: 'org_acme', vanish_tier: 'pro' },
        },
      },
    }));
    expect(self404.status).toBe(200);
    expect(orgRow('org_acme')).toMatchObject({ plan: 'free', stripe_subscription_id: null });

    // 4) Wrong-mode / rotated STRIPE_SECRET_KEY: subscription lookup returns 404 AND customer sanity check ALSO returns 404 ->
    //    MUST return 500 + ops alert and make ZERO state changes (neither downgrade nor sub_cancel: record).
    const opsEnv: Env = {
      ...env,
      RESEND_API_KEY: 're_test_key',
      ACCESS_EMAIL_FROM: 'Vanish <access@vanish.sh>',
      OPS_ALERT_EMAIL: 'ops@vanish.sh',
    };
    sqlite.prepare("UPDATE orgs SET plan = 'pro', stripe_customer_id = 'cus_wrong_mode', stripe_subscription_id = 'sub_wrong_mode' WHERE id = 'org_acme'").run();
    const wrongModeWebhook = await sendSignedWebhook(opsEnv, JSON.stringify({
      type: 'customer.subscription.updated',
      data: {
        object: {
          id: 'sub_wrong_mode',
          status: 'active',
          customer: 'cus_wrong_mode',
          metadata: { org_id: 'org_acme', vanish_tier: 'pro' },
        },
      },
    }));
    expect(wrongModeWebhook.status).toBe(500);
    expect(orgRow('org_acme')).toMatchObject({ plan: 'pro', stripe_subscription_id: 'sub_wrong_mode' });
    expect(allEvents().find(e => e.id === 'sub_cancel:sub_wrong_mode')).toBeUndefined();
    expect(fakeStripe.emails).toHaveLength(1);
    expect(fakeStripe.emails[0].to).toEqual(['ops@vanish.sh']);
    expect(fakeStripe.emails[0].subject).toMatch(/sanity check failed/i);

    // Checkout also returns 500 + ops alert without clearing stripe_subscription_id when sanity check fails.
    sqlite.prepare("UPDATE orgs SET plan = 'free', stripe_customer_id = 'cus_wrong_mode', stripe_subscription_id = 'sub_wrong_mode' WHERE id = 'org_acme'").run();
    const wrongModeCheckout = await request(opsEnv, '/billing/checkout', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ADMIN_ACME}` },
    });
    expect(wrongModeCheckout.status).toBe(500);
    expect(orgRow('org_acme')).toMatchObject({ plan: 'free', stripe_subscription_id: 'sub_wrong_mode' });
    expect(allEvents().find(e => e.id === 'sub_cancel:sub_wrong_mode')).toBeUndefined();
  });

  it('sends duplicate alert emails via waitUntil after the webhook response decision without blocking HTTP 200', async () => {
    const alertEnv: Env = {
      ...env,
      RESEND_API_KEY: 're_test_key',
      ACCESS_EMAIL_FROM: 'Vanish <access@vanish.sh>',
      OPS_ALERT_EMAIL: 'ops@vanish.sh',
    };
    sqlite.prepare("UPDATE orgs SET plan = 'pro', stripe_customer_id = 'cus_acme', stripe_subscription_id = 'sub_1' WHERE id = 'org_acme'").run();
    fakeStripe.addCustomer('cus_acme');
    fakeStripe.addSubscription({ id: 'sub_1', status: 'active', customer: 'cus_acme' });
    fakeStripe.addSubscription({ id: 'sub_async_mail', status: 'active', customer: 'cus_acme' });
    fakeStripe.addInvoice({
      id: 'in_async_mail',
      subscription: 'sub_async_mail',
      status: 'paid',
      amount_paid: 1000,
      currency: 'eur',
      payment_intent: 'pi_async_mail',
    });

    let releaseResend!: () => void;
    fakeStripe.resendGate = new Promise<void>((resolve) => {
      releaseResend = resolve;
    });

    const { response, waitUntilPromises } = await sendSignedWebhookRaw(alertEnv, JSON.stringify({
      type: 'checkout.session.completed',
      data: {
        object: {
          metadata: { org_id: 'org_acme', vanish_tier: 'pro' },
          customer: 'cus_acme',
          subscription: 'sub_async_mail',
        },
      },
    }));

    // Webhook returned 200 BEFORE Resend finished, and scheduled email via waitUntil.
    expect(response.status).toBe(200);
    expect(waitUntilPromises).toHaveLength(1);
    expect(fakeStripe.emails).toHaveLength(0);

    releaseResend();
    await Promise.all(waitUntilPromises);
    expect(fakeStripe.emails).toHaveLength(1);
    expect(fakeStripe.emails[0].to).toEqual(['admin1@example.com', 'owner1@example.com', 'ops@vanish.sh']);
  });

  // --- Second review findings 1–3 ------------------------------------------

  it('never refunds a promoted subscription even when clearing vanish_duplicate_of fails, retries via promote_pending, and blocks renewal refunds by promotion/stored guards and cancel cutoff', async () => {
    const alertEnv: Env = {
      ...env,
      RESEND_API_KEY: 're_test_key',
      ACCESS_EMAIL_FROM: 'Vanish <access@vanish.sh>',
      OPS_ALERT_EMAIL: 'ops@vanish.sh',
    };
    const t0 = Math.floor(Date.now() / 1000) - 3_600;
    sqlite.prepare("UPDATE orgs SET plan = 'pro', stripe_customer_id = 'cus_acme', stripe_subscription_id = 'sub_kept_old' WHERE id = 'org_acme'").run();
    fakeStripe.addCustomer('cus_acme');
    fakeStripe.addSubscription({ id: 'sub_kept_old', status: 'active', customer: 'cus_acme' });
    fakeStripe.addSubscription({ id: 'sub_promo_5step', status: 'active', customer: 'cus_acme' });
    fakeStripe.addInvoice({
      id: 'in_initial_promo',
      subscription: 'sub_promo_5step',
      status: 'paid',
      amount_paid: 1000,
      currency: 'eur',
      created: t0,
      payment_intent: 'pi_initial_promo',
    });

    // Step 1: Duplicate arrives -> stamps vanish_duplicate_of in Stripe, then DELETE fails with 500 BEFORE cancelling.
    fakeStripe.failCancelBeforeMutate.set('sub_promo_5step', { status: 500, message: 'Transient cancel timeout' });
    const dupWebhook = JSON.stringify({
      type: 'checkout.session.completed',
      data: {
        object: {
          metadata: { org_id: 'org_acme', vanish_tier: 'pro' },
          customer: 'cus_acme',
          subscription: 'sub_promo_5step',
        },
      },
    });
    expect((await sendSignedWebhook(alertEnv, dupWebhook)).status).toBe(500);
    expect(fakeStripe.subscriptions.get('sub_promo_5step')?.status).toBe('active');
    expect(fakeStripe.subscriptions.get('sub_promo_5step')?.metadata?.vanish_duplicate_of).toBe('sub_kept_old');

    // Step 2: Kept subscription ends meanwhile.
    fakeStripe.subscriptions.get('sub_kept_old')!.status = 'canceled';
    expect((await sendSignedWebhook(alertEnv, JSON.stringify({
      type: 'customer.subscription.deleted',
      data: {
        object: {
          id: 'sub_kept_old',
          status: 'canceled',
          customer: 'cus_acme',
          metadata: { org_id: 'org_acme' },
        },
      },
    }))).status).toBe(200);
    expect(orgRow('org_acme')).toMatchObject({ plan: 'free', stripe_subscription_id: null });

    // Step 3: Retry promotes sub_promo_5step, but clearing vanish_duplicate_of fails with 500 ->
    // MUST return 500 and keep pending row in state='promote_pending' so Stripe retries!
    fakeStripe.failStampError.set('sub_promo_5step', { status: 500, message: 'Transient clear-marker failure', once: true });
    expect((await sendSignedWebhook(alertEnv, dupWebhook)).status).toBe(500);
    expect(orgRow('org_acme')).toMatchObject({ plan: 'pro', stripe_subscription_id: 'sub_promo_5step' });
    const promotePendingRow = sqlite.prepare(
      "SELECT response_json FROM idempotency_keys WHERE scope = 'duplicate-subscription' AND idempotency_key = 'sub_promo_5step'",
    ).get() as { response_json: string } | undefined;
    expect(promotePendingRow).toBeDefined();
    expect(JSON.parse(promotePendingRow!.response_json)).toMatchObject({ state: 'promote_pending' });

    // Step 4: Retry clears vanish_duplicate_of in Stripe and removes promote_pending (200).
    expect((await sendSignedWebhook(alertEnv, dupWebhook)).status).toBe(200);
    expect(fakeStripe.subscriptions.get('sub_promo_5step')?.metadata?.vanish_duplicate_of).toBeUndefined();
    const afterClearRow = sqlite.prepare(
      "SELECT 1 FROM idempotency_keys WHERE scope = 'duplicate-subscription' AND idempotency_key = 'sub_promo_5step'",
    ).get();
    expect(afterClearRow).toBeUndefined();

    // Step 5 (worst-case adversarial): Even if the stale vanish_duplicate_of marker STILL existed in Stripe,
    // sub_promo_5step renews 30 days later, customer cancels it legitimately, and a stale
    // customer.subscription.updated(active) arrives BEFORE customer.subscription.deleted -> ZERO refund, ZERO email!
    fakeStripe.subscriptions.get('sub_promo_5step')!.metadata = {
      vanish_duplicate_of: 'sub_kept_old',
      vanish_duplicate_at: String(t0),
    };
    fakeStripe.subscriptions.get('sub_promo_5step')!.status = 'canceled';
    fakeStripe.subscriptions.get('sub_promo_5step')!.canceled_at = t0 + 35 * 86_400;
    fakeStripe.invoices.unshift({
      id: 'in_renewal_30d',
      subscription: 'sub_promo_5step',
      status: 'paid',
      amount_paid: 1000,
      currency: 'eur',
      created: t0 + 30 * 86_400,
      payment_intent: 'pi_renewal_30d',
    });

    const staleUpdatedBeforeDeleted = JSON.stringify({
      type: 'customer.subscription.updated',
      data: {
        object: {
          id: 'sub_promo_5step',
          status: 'active',
          customer: 'cus_acme',
          metadata: { org_id: 'org_acme', vanish_tier: 'pro' },
        },
      },
    });
    expect((await sendSignedWebhook(alertEnv, staleUpdatedBeforeDeleted)).status).toBe(200);
    expect(fakeStripe.refunds).toEqual([]);
    expect(fakeStripe.emails).toEqual([]);
    expect(allEvents().filter(e => e.name === 'duplicate_subscription_refunded')).toEqual([]);

    // Also verify cutoff guard (1c) independently: an unpromoted canceled duplicate stamped at t0
    // MUST NOT refund an invoice created after t0 + skew (e.g. a later renewal).
    fakeStripe.addSubscription({
      id: 'sub_post_cancel_inv',
      status: 'canceled',
      customer: 'cus_acme',
      canceled_at: t0 + 5,
      metadata: { vanish_duplicate_of: 'sub_kept_old', vanish_duplicate_at: String(t0) },
    });
    fakeStripe.addInvoice({
      id: 'in_future_renewal',
      subscription: 'sub_post_cancel_inv',
      status: 'paid',
      amount_paid: 1000,
      currency: 'eur',
      created: t0 + 30 * 86_400,
      payment_intent: 'pi_future_renewal',
    });
    expect((await sendSignedWebhook(alertEnv, JSON.stringify({
      type: 'checkout.session.completed',
      data: {
        object: {
          metadata: { org_id: 'org_acme', vanish_tier: 'pro' },
          customer: 'cus_acme',
          subscription: 'sub_post_cancel_inv',
        },
      },
    }))).status).toBe(200);
    expect(fakeStripe.refunds).toEqual([]);
    expect(fakeStripe.emails).toEqual([]);
  });

  it('voids voidable open invoices and tracks unvoidable SEPA/open invoices as refund_pending + needs_manual, then refunds automatically on invoice.paid or payment_intent.succeeded', async () => {
    const alertEnv: Env = {
      ...env,
      RESEND_API_KEY: 're_test_key',
      ACCESS_EMAIL_FROM: 'Vanish <access@vanish.sh>',
      OPS_ALERT_EMAIL: 'ops@vanish.sh',
    };
    const nowUnix = Math.floor(Date.now() / 1000);
    sqlite.prepare("UPDATE orgs SET plan = 'pro', stripe_customer_id = 'cus_acme', stripe_subscription_id = 'sub_1' WHERE id = 'org_acme'").run();
    fakeStripe.addCustomer('cus_acme');
    fakeStripe.addSubscription({ id: 'sub_1', status: 'active', customer: 'cus_acme' });

    // 1) Open invoice that Stripe ALLOWS voiding -> voids it cleanly, no refund needed.
    fakeStripe.addSubscription({ id: 'sub_open_void', status: 'active', customer: 'cus_acme' });
    fakeStripe.addInvoice({
      id: 'in_open_void',
      subscription: 'sub_open_void',
      status: 'open',
      amount_paid: 0,
      amount_due: 1000,
      currency: 'eur',
      created: nowUnix - 10,
      payment_intent: 'pi_open_void',
    });
    expect((await sendSignedWebhook(alertEnv, JSON.stringify({
      type: 'checkout.session.completed',
      data: {
        object: {
          metadata: { org_id: 'org_acme', vanish_tier: 'pro' },
          customer: 'cus_acme',
          subscription: 'sub_open_void',
        },
      },
    }))).status).toBe(200);
    expect(fakeStripe.voidedInvoiceIds).toEqual(['in_open_void']);
    expect(fakeStripe.refunds).toHaveLength(0);
    expect(fakeStripe.emails).toHaveLength(1);
    expect(fakeStripe.emails[0].text).toContain('voided');

    // 2) Open/processing SEPA invoice that Stripe REFUSES to void (400) ->
    //    records duplicate_subscription_refund_pending, marks needs_manual (awaiting_settlement),
    //    alerts ops + tells owner we will refund once payment settles (NEVER 'no refund was needed').
    const emailsBeforeSepa = fakeStripe.emails.length;
    fakeStripe.addSubscription({ id: 'sub_sepa_1', status: 'active', customer: 'cus_acme' });
    fakeStripe.addInvoice({
      id: 'in_sepa_1',
      subscription: 'sub_sepa_1',
      status: 'open',
      amount_paid: 0,
      amount_due: 1000,
      currency: 'eur',
      created: nowUnix - 10,
      payment_intent: 'pi_sepa_1',
    });
    fakeStripe.failVoidInvoice.set('in_sepa_1', {
      status: 400,
      code: 'invoice_payment_intent_requires_action',
      message: 'Cannot void invoice while payment is processing',
    });

    expect((await sendSignedWebhook(alertEnv, JSON.stringify({
      type: 'checkout.session.completed',
      data: {
        object: {
          metadata: { org_id: 'org_acme', vanish_tier: 'pro' },
          customer: 'cus_acme',
          subscription: 'sub_sepa_1',
        },
      },
    }))).status).toBe(200);

    const pendingEvent = allEvents().find(e => e.id === 'dup_refund_pending:org_acme:sub_sepa_1');
    expect(pendingEvent).toBeDefined();
    expect(JSON.parse(pendingEvent!.properties)).toMatchObject({
      org_id: 'org_acme',
      kept_subscription_id: 'sub_1',
      cancelled_subscription_id: 'sub_sepa_1',
      invoice_id: 'in_sepa_1',
      amount: 1000,
    });
    const sepaRow = sqlite.prepare(
      "SELECT response_json, expires_at FROM idempotency_keys WHERE scope = 'duplicate-subscription' AND idempotency_key = 'sub_sepa_1'",
    ).get() as { response_json: string; expires_at: string } | undefined;
    expect(sepaRow).toBeDefined();
    expect(JSON.parse(sepaRow!.response_json)).toMatchObject({
      state: 'needs_manual',
      awaiting_settlement: true,
      invoice_id: 'in_sepa_1',
      payment_intent_id: 'pi_sepa_1',
    });
    // Awaiting-settlement records must be retained for 90 days (not 30).
    const expiresMs = Date.parse(sepaRow!.expires_at.replace(' ', 'T') + 'Z');
    const daysUntilExpiry = (expiresMs - Date.now()) / (24 * 60 * 60 * 1000);
    expect(daysUntilExpiry).toBeGreaterThan(85);
    expect(daysUntilExpiry).toBeLessThanOrEqual(91);

    // Durable ops_alert row is always recorded and surfaced via GET /api/stats (opsAlertsOpen).
    const statsEnv: Env = { ...alertEnv, STATS_TOKEN: 'stats_test_token' };
    const openOpsAlert = allEvents().find(e => e.id === 'ops_alert:refund_pending:org_acme:sub_sepa_1');
    expect(openOpsAlert).toBeDefined();
    expect(openOpsAlert?.name).toBe('ops_alert');
    expect(JSON.parse(openOpsAlert!.properties)).toMatchObject({
      kind: 'duplicate_subscription_refund_pending',
      org_id: 'org_acme',
      kept_subscription_id: 'sub_1',
      duplicate_subscription_id: 'sub_sepa_1',
      invoice_id: 'in_sepa_1',
      amount: 1000,
    });
    const statsBeforeSettle = await (await request(statsEnv, '/api/stats', {
      headers: { Authorization: 'Bearer stats_test_token' },
    })).json() as { opsAlertsOpen: number };
    expect(statsBeforeSettle.opsAlertsOpen).toBe(1);

    const sepaEmails = fakeStripe.emails.slice(emailsBeforeSepa);
    expect(sepaEmails).toHaveLength(2);
    expect(sepaEmails[0].to).toEqual(['ops@vanish.sh']);
    expect(sepaEmails[1].to).toEqual(['admin1@example.com', 'owner1@example.com']);
    expect(sepaEmails[1].text).toMatch(/refunded as soon as the payment settles/i);
    expect(sepaEmails[1].text).toMatch(/team has been notified/i);
    expect(sepaEmails[1].text).not.toMatch(/automatically refund/i);
    expect(sepaEmails[1].text).not.toMatch(/no refund was needed/i);

    // Later, SEPA settles and invoice.paid arrives -> automatically refunds with Idempotency-Key refund:sub_sepa_1
    // and acknowledges the pending ops_alert row so opsAlertsOpen drops back to 0!
    const sepaInv = fakeStripe.invoices.find(i => i.id === 'in_sepa_1')!;
    sepaInv.status = 'paid';
    sepaInv.amount_paid = 1000;
    sepaInv.amount_due = 0;

    expect((await sendSignedWebhook(alertEnv, JSON.stringify({
      type: 'invoice.paid',
      data: {
        object: {
          id: 'in_sepa_1',
          subscription: 'sub_sepa_1',
          payment_intent: 'pi_sepa_1',
          amount_paid: 1000,
          currency: 'eur',
        },
      },
    }))).status).toBe(200);
    expect(fakeStripe.refunds).toContainEqual(expect.objectContaining({
      payment_intent: 'pi_sepa_1',
      amount: 1000,
      idempotencyKey: 'refund:sub_sepa_1',
    }));
    expect(allEvents().find(e => e.id === 'dup_refund:org_acme:sub_sepa_1')).toBeDefined();
    const statsAfterSettle = await (await request(statsEnv, '/api/stats', {
      headers: { Authorization: 'Bearer stats_test_token' },
    })).json() as { opsAlertsOpen: number };
    expect(statsAfterSettle.opsAlertsOpen).toBe(0);

    // 3) Delayed settlement via payment_intent.succeeded also triggers automatic refund.
    fakeStripe.addSubscription({ id: 'sub_sepa_2', status: 'active', customer: 'cus_acme' });
    fakeStripe.addInvoice({
      id: 'in_sepa_2',
      subscription: 'sub_sepa_2',
      status: 'open',
      amount_paid: 0,
      amount_due: 1000,
      currency: 'eur',
      created: nowUnix - 10,
      payment_intent: 'pi_sepa_2',
    });
    fakeStripe.failVoidInvoice.set('in_sepa_2', {
      status: 400,
      code: 'invoice_payment_intent_requires_action',
      message: 'Cannot void invoice while payment is processing',
    });
    expect((await sendSignedWebhook(alertEnv, JSON.stringify({
      type: 'checkout.session.completed',
      data: {
        object: {
          metadata: { org_id: 'org_acme', vanish_tier: 'pro' },
          customer: 'cus_acme',
          subscription: 'sub_sepa_2',
        },
      },
    }))).status).toBe(200);

    expect((await sendSignedWebhook(alertEnv, JSON.stringify({
      type: 'payment_intent.succeeded',
      data: {
        object: {
          id: 'pi_sepa_2',
          invoice: 'in_sepa_2',
          amount: 1000,
          currency: 'eur',
        },
      },
    }))).status).toBe(200);
    expect(fakeStripe.refunds).toContainEqual(expect.objectContaining({
      payment_intent: 'pi_sepa_2',
      idempotencyKey: 'refund:sub_sepa_2',
    }));
    expect(allEvents().find(e => e.id === 'dup_refund:org_acme:sub_sepa_2')).toBeDefined();
  });

  it('handles permanent non-404 4xx errors on metadata stamp and cancel calls by recording failure event, alerting ops, marking needs_manual, and returning 200', async () => {
    const alertEnv: Env = {
      ...env,
      RESEND_API_KEY: 're_test_key',
      ACCESS_EMAIL_FROM: 'Vanish <access@vanish.sh>',
      OPS_ALERT_EMAIL: 'ops@vanish.sh',
    };
    sqlite.prepare("UPDATE orgs SET plan = 'pro', stripe_customer_id = 'cus_acme', stripe_subscription_id = 'sub_1' WHERE id = 'org_acme'").run();
    fakeStripe.addCustomer('cus_acme');
    fakeStripe.addSubscription({ id: 'sub_1', status: 'active', customer: 'cus_acme' });

    // 1) Permanent 400 on marker write (POST /v1/subscriptions/:id).
    fakeStripe.addSubscription({ id: 'sub_stamp_400', status: 'active', customer: 'cus_acme' });
    fakeStripe.failStampError.set('sub_stamp_400', {
      status: 400,
      code: 'parameter_invalid_string_blank',
      message: 'Metadata rejected',
    });
    const stampWebhook = JSON.stringify({
      type: 'checkout.session.completed',
      data: {
        object: {
          metadata: { org_id: 'org_acme', vanish_tier: 'pro' },
          customer: 'cus_acme',
          subscription: 'sub_stamp_400',
        },
      },
    });
    expect((await sendSignedWebhook(alertEnv, stampWebhook)).status).toBe(200);
    const stampFailEvent = allEvents().find(e => e.id === 'dup_cancel_failed:org_acme:sub_stamp_400');
    expect(stampFailEvent).toBeDefined();
    expect(JSON.parse(stampFailEvent!.properties)).toMatchObject({
      step: 'stamp_metadata',
      error_code: 'parameter_invalid_string_blank',
      error_status: 400,
    });
    expect(fakeStripe.emails).toHaveLength(1);
    expect(fakeStripe.emails[0].to).toEqual(['ops@vanish.sh']);
    expect(fakeStripe.emails[0].text).toContain('stamp_metadata');

    // Replay returns 200 without re-calling Stripe or re-sending email.
    const callsBeforeReplay = fakeStripe.calls.length;
    expect((await sendSignedWebhook(alertEnv, stampWebhook)).status).toBe(200);
    expect(fakeStripe.calls.length).toBe(callsBeforeReplay);
    expect(fakeStripe.emails).toHaveLength(1);

    // 2) Permanent 400 on cancel call (DELETE /v1/subscriptions/:id) while subscription remains active.
    fakeStripe.addSubscription({ id: 'sub_cancel_400', status: 'active', customer: 'cus_acme' });
    fakeStripe.failCancelBeforeMutate.set('sub_cancel_400', {
      status: 400,
      code: 'subscription_cancel_forbidden',
      message: 'Cannot cancel subscription',
    });
    const cancelWebhook = JSON.stringify({
      type: 'checkout.session.completed',
      data: {
        object: {
          metadata: { org_id: 'org_acme', vanish_tier: 'pro' },
          customer: 'cus_acme',
          subscription: 'sub_cancel_400',
        },
      },
    });
    expect((await sendSignedWebhook(alertEnv, cancelWebhook)).status).toBe(200);
    const cancelFailEvent = allEvents().find(e => e.id === 'dup_cancel_failed:org_acme:sub_cancel_400');
    expect(cancelFailEvent).toBeDefined();
    expect(JSON.parse(cancelFailEvent!.properties)).toMatchObject({
      step: 'cancel_subscription',
      error_code: 'subscription_cancel_forbidden',
      error_status: 400,
    });
    expect(fakeStripe.emails).toHaveLength(2);
    expect(fakeStripe.emails[1].to).toEqual(['ops@vanish.sh']);
    expect(fakeStripe.emails[1].text).toContain('cancel_subscription');

    // Both permanent failures also recorded durable ops_alert rows even if OPS_ALERT_EMAIL were unset.
    const opsAlerts = allEvents().filter(e => e.name === 'ops_alert');
    expect(opsAlerts.map(e => e.id)).toEqual([
      'ops_alert:cancel_failed:org_acme:sub_stamp_400',
      'ops_alert:cancel_failed:org_acme:sub_cancel_400',
    ]);
  });

  it('records durable ops_alert rows and exposes them in GET /api/stats even when OPS_ALERT_EMAIL is unset', async () => {
    const noOpsEmailEnv: Env = {
      ...env,
      OPS_ALERT_EMAIL: undefined,
      STATS_TOKEN: 'stats_secret_token',
    };
    sqlite.prepare("UPDATE orgs SET plan = 'pro', stripe_customer_id = 'cus_acme', stripe_subscription_id = 'sub_1' WHERE id = 'org_acme'").run();
    fakeStripe.addCustomer('cus_acme');
    fakeStripe.addSubscription({ id: 'sub_1', status: 'active', customer: 'cus_acme' });
    fakeStripe.addSubscription({ id: 'sub_no_ops_email', status: 'active', customer: 'cus_acme' });
    fakeStripe.addInvoice({
      id: 'in_no_ops_email',
      subscription: 'sub_no_ops_email',
      status: 'paid',
      amount_paid: 1000,
      currency: 'eur',
      payment_intent: 'pi_no_ops_email',
    });
    fakeStripe.failRefundError = {
      status: 400,
      code: 'charge_disputed',
      message: 'Disputed charge',
    };

    expect((await sendSignedWebhook(noOpsEmailEnv, JSON.stringify({
      type: 'checkout.session.completed',
      data: {
        object: {
          metadata: { org_id: 'org_acme', vanish_tier: 'pro' },
          customer: 'cus_acme',
          subscription: 'sub_no_ops_email',
        },
      },
    }))).status).toBe(200);

    // No email sent (OPS_ALERT_EMAIL and RESEND_API_KEY unset), yet ops_alert is persisted and visible in /api/stats.
    expect(fakeStripe.emails).toHaveLength(0);
    const alertRow = allEvents().find(e => e.id === 'ops_alert:refund_failed:org_acme:sub_no_ops_email');
    expect(alertRow).toBeDefined();
    expect(JSON.parse(alertRow!.properties)).toMatchObject({
      kind: 'duplicate_subscription_refund_failed',
      org_id: 'org_acme',
      kept_subscription_id: 'sub_1',
      duplicate_subscription_id: 'sub_no_ops_email',
      error_code: 'charge_disputed',
    });

    const statsRes = await request(noOpsEmailEnv, '/api/stats', {
      headers: { Authorization: 'Bearer stats_secret_token' },
    });
    expect(statsRes.status).toBe(200);
    expect(await statsRes.json()).toMatchObject({ opsAlertsOpen: 1 });
  });

  it('paginates customer subscriptions beyond 10 (and beyond 100) in the checkout guard', async () => {
    sqlite.prepare("UPDATE orgs SET stripe_customer_id = 'cus_many_subs' WHERE id = 'org_acme'").run();
    for (let i = 1; i <= 105; i++) {
      fakeStripe.addSubscription({
        id: `sub_hist_${String(i).padStart(3, '0')}`,
        status: 'canceled',
        customer: 'cus_many_subs',
      });
    }
    fakeStripe.addSubscription({
      id: 'sub_live_106',
      status: 'active',
      customer: 'cus_many_subs',
    });

    const blocked = await request(env, '/billing/checkout', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ADMIN_ACME}` },
    });
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ manageBilling: true, org: 'acme' });
    expect(fakeStripe.calls.filter(c => c.method === 'POST' && c.path === '/checkout/sessions')).toHaveLength(0);
    expect(fakeStripe.calls.filter(c => c.method === 'GET' && c.path.startsWith('/subscriptions?'))).toHaveLength(2);

    // Once the 106th subscription is canceled too, checkout succeeds.
    fakeStripe.subscriptions.get('sub_live_106')!.status = 'canceled';
    const allowed = await request(env, '/billing/checkout', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ADMIN_ACME}` },
    });
    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toEqual({ url: 'https://stripe.test/checkout/cs_fake_1' });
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

async function requestRaw(env: Env, path: string, init?: RequestInit) {
  const waitUntilPromises: Array<Promise<unknown>> = [];
  const response = await worker.fetch(new Request(`https://vanish.sh${path}`, init), env, {
    waitUntil: (promise: Promise<unknown>) => {
      waitUntilPromises.push(promise);
    },
    passThroughOnException: () => undefined,
  } as unknown as ExecutionContext);
  return { response, waitUntilPromises };
}

async function request(env: Env, path: string, init?: RequestInit) {
  const { response, waitUntilPromises } = await requestRaw(env, path, init);
  if (waitUntilPromises.length > 0) {
    await Promise.all(waitUntilPromises);
  }
  return response;
}

async function sendSignedWebhookRaw(env: Env, body: string) {
  const signature = await createStripeSignature(body, env.STRIPE_WEBHOOK_SECRET!);
  return requestRaw(env, '/webhooks/stripe', {
    method: 'POST',
    headers: { 'Stripe-Signature': signature },
    body,
  });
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
