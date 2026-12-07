import { afterEach, describe, it, expect, vi } from 'vitest';
import {
  StripeApiError,
  StripeClient,
  StripeTimeoutError,
  isRetryableStripeError,
  isStripeNotFoundError,
  verifyWebhookSignature,
} from '../src/lib/stripe.js';

describe('verifyWebhookSignature', () => {
  const secret = 'whsec_test_secret_key';

  async function createSignature(payload: string, secret: string, timestamp?: number): Promise<string> {
    const ts = timestamp || Math.floor(Date.now() / 1000);
    const signedPayload = `${ts}.${payload}`;
    const key = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const signatureBuffer = await crypto.subtle.sign(
      'HMAC',
      key,
      new TextEncoder().encode(signedPayload)
    );
    const signature = Array.from(new Uint8Array(signatureBuffer))
      .map(b => b.toString(16).padStart(2, '0'))
      .join('');
    return `t=${ts},v1=${signature}`;
  }

  it('accepts a valid signature', async () => {
    const payload = '{"type":"checkout.session.completed"}';
    const sigHeader = await createSignature(payload, secret);
    const result = await verifyWebhookSignature(payload, sigHeader, secret);
    expect(result).toBe(true);
  });

  it('rejects an invalid signature', async () => {
    const payload = '{"type":"checkout.session.completed"}';
    const sigHeader = 't=1234567890,v1=invalidsignature';
    const result = await verifyWebhookSignature(payload, sigHeader, secret);
    expect(result).toBe(false);
  });

  it('rejects a tampered payload', async () => {
    const payload = '{"type":"checkout.session.completed"}';
    const sigHeader = await createSignature(payload, secret);
    const tamperedPayload = '{"type":"customer.subscription.deleted"}';
    const result = await verifyWebhookSignature(tamperedPayload, sigHeader, secret);
    expect(result).toBe(false);
  });

  it('rejects a wrong secret', async () => {
    const payload = '{"type":"test"}';
    const sigHeader = await createSignature(payload, 'wrong_secret');
    const result = await verifyWebhookSignature(payload, sigHeader, secret);
    expect(result).toBe(false);
  });

  it('rejects an expired timestamp', async () => {
    const payload = '{"type":"test"}';
    const oldTimestamp = Math.floor(Date.now() / 1000) - 600; // 10 minutes ago
    const sigHeader = await createSignature(payload, secret, oldTimestamp);
    const result = await verifyWebhookSignature(payload, sigHeader, secret, 300);
    expect(result).toBe(false);
  });

  it('rejects missing signature parts', async () => {
    const result1 = await verifyWebhookSignature('{}', 'invalid_header', secret);
    expect(result1).toBe(false);

    const result2 = await verifyWebhookSignature('{}', 't=123', secret);
    expect(result2).toBe(false);

    const result3 = await verifyWebhookSignature('{}', 'v1=abc', secret);
    expect(result3).toBe(false);
  });
});

describe('StripeClient.createCustomer', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends org_id metadata and optional name/email to Stripe customers endpoint', async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe('https://api.stripe.com/v1/customers');
      expect(init?.method).toBe('POST');
      const body = String(init?.body || '');
      expect(body).toContain('email=owner%40acme.test');
      expect(body).toContain('name=Acme');
      expect(body).toContain('metadata%5Borg_id%5D=org_acme');
      return Response.json({ id: 'cus_created_123' });
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = new StripeClient('sk_test_fake');
    const customer = await client.createCustomer({
      email: 'owner@acme.test',
      name: 'Acme',
      metadata: { org_id: 'org_acme' },
    });

    expect(customer).toEqual({ id: 'cus_created_123' });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('lists customer subscriptions with limit=100, open checkout sessions, and cancels subscriptions', async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      const target = String(url);
      if (target === 'https://api.stripe.com/v1/subscriptions?customer=cus_1&status=all&limit=100') {
        expect(init?.method).toBe('GET');
        return Response.json({ data: [{ id: 'sub_1', status: 'active', customer: 'cus_1' }], has_more: false });
      }
      if (target === 'https://api.stripe.com/v1/checkout/sessions?customer=cus_1&status=open&limit=10') {
        expect(init?.method).toBe('GET');
        return Response.json({ data: [{ id: 'cs_1', url: 'https://stripe.test/cs_1', status: 'open', expires_at: 9999999999 }] });
      }
      if (target === 'https://api.stripe.com/v1/subscriptions/sub_dup') {
        expect(init?.method).toBe('DELETE');
        return Response.json({ id: 'sub_dup', status: 'canceled' });
      }
      throw new Error(`Unexpected URL: ${target}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = new StripeClient('sk_test_fake');
    expect(await client.listCustomerSubscriptions('cus_1')).toEqual([
      { id: 'sub_1', status: 'active', customer: 'cus_1' },
    ]);
    expect(await client.listOpenCheckoutSessions('cus_1')).toEqual([
      { id: 'cs_1', url: 'https://stripe.test/cs_1', status: 'open', expires_at: 9999999999 },
    ]);
    expect(await client.cancelSubscription('sub_dup')).toEqual({
      id: 'sub_dup',
      status: 'canceled',
      canceled_at: null,
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('lists all subscription invoices, voids open invoices, and retrieves single invoices', async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target === 'https://api.stripe.com/v1/invoices?subscription=sub_sepa&limit=10&expand%5B%5D=data.payments') {
        return Response.json({
          data: [
            {
              id: 'in_open_1',
              subscription: 'sub_sepa',
              status: 'open',
              amount_paid: 0,
              amount_due: 1000,
              currency: 'eur',
              created: 1700000000,
              payment_intent: 'pi_sepa_1',
            },
          ],
        });
      }
      if (target === 'https://api.stripe.com/v1/invoices/in_open_1/void' && init?.method === 'POST') {
        const headers = init.headers as Record<string, string>;
        expect(headers['Idempotency-Key']).toBe('void-dup:sub_sepa:in_open_1');
        return Response.json({ id: 'in_open_1', status: 'void' });
      }
      if (target === 'https://api.stripe.com/v1/invoices/in_open_1?expand[]=payments' && init?.method === 'GET') {
        return Response.json({
          id: 'in_open_1',
          parent: { subscription_details: { subscription: 'sub_sepa' } },
          status: 'paid',
          amount_paid: 1000,
          amount_due: 0,
          currency: 'eur',
          created: 1700000000,
          payments: { data: [{ status: 'paid', payment: { payment_intent: 'pi_sepa_1' } }] },
        });
      }
      throw new Error(`Unexpected call: ${init?.method} ${target}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = new StripeClient('sk_test_fake');
    const invoices = await client.listSubscriptionInvoices('sub_sepa');
    expect(invoices).toEqual([
      {
        id: 'in_open_1',
        subscription: 'sub_sepa',
        status: 'open',
        amount_paid: 0,
        amount_due: 1000,
        currency: 'eur',
        created: 1700000000,
        payment_intent: 'pi_sepa_1',
        charge: null,
      },
    ]);

    expect(await client.voidInvoice('in_open_1', { idempotencyKey: 'void-dup:sub_sepa:in_open_1' })).toEqual({
      id: 'in_open_1',
      status: 'void',
    });

    expect(await client.getInvoice('in_open_1')).toEqual({
      id: 'in_open_1',
      subscription: 'sub_sepa',
      status: 'paid',
      amount_paid: 1000,
      amount_due: 0,
      currency: 'eur',
      created: 1700000000,
      payment_intent: 'pi_sepa_1',
      charge: null,
    });
  });

  it('paginates listCustomerSubscriptions across pages using starting_after until has_more is false', async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const target = String(url);
      if (target === 'https://api.stripe.com/v1/subscriptions?customer=cus_many&status=all&limit=100') {
        return Response.json({
          data: [
            { id: 'sub_1', status: 'canceled', customer: 'cus_many' },
            { id: 'sub_2', status: 'canceled', customer: 'cus_many' },
          ],
          has_more: true,
        });
      }
      if (target === 'https://api.stripe.com/v1/subscriptions?customer=cus_many&status=all&limit=100&starting_after=sub_2') {
        return Response.json({
          data: [
            { id: 'sub_3', status: 'active', customer: 'cus_many' },
          ],
          has_more: false,
        });
      }
      throw new Error(`Unexpected URL: ${target}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = new StripeClient('sk_test_fake');
    const subs = await client.listCustomerSubscriptions('cus_many');
    expect(subs).toEqual([
      { id: 'sub_1', status: 'canceled', customer: 'cus_many' },
      { id: 'sub_2', status: 'canceled', customer: 'cus_many' },
      { id: 'sub_3', status: 'active', customer: 'cus_many' },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('aborts hanging Stripe requests when timeoutMs elapses', async () => {
    const fetchMock = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        expect(signal).toBeInstanceOf(AbortSignal);
        signal?.addEventListener('abort', () => {
          reject(signal.reason ?? new Error('Aborted'));
        });
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = new StripeClient('sk_test_fake', { timeoutMs: 25 });
    await expect(client.getSubscription('sub_slow')).rejects.toThrow();
  });

  it('throws StripeApiError with status and code, and identifies 404 via isStripeNotFoundError', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(
      { error: { message: 'No such subscription: sub_missing', code: 'resource_missing', type: 'invalid_request_error' } },
      { status: 404 },
    )));

    const client = new StripeClient('sk_test_fake');
    let caught: unknown;
    try {
      await client.getSubscription('sub_missing');
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(StripeApiError);
    expect((caught as StripeApiError).status).toBe(404);
    expect((caught as StripeApiError).code).toBe('resource_missing');
    expect(isStripeNotFoundError(caught)).toBe(true);
    expect(isStripeNotFoundError(new StripeApiError('Server error', 500))).toBe(false);
    expect(isStripeNotFoundError(new Error('Other'))).toBe(false);
  });

  it('enforces an overall deadlineMs across calls and classifies retryable vs permanent Stripe errors', async () => {
    const fetchMock = vi.fn(async () => Response.json({ id: 'sub_1', status: 'active', customer: 'cus_1' }));
    vi.stubGlobal('fetch', fetchMock);

    const expiredClient = new StripeClient('sk_test_fake', { timeoutMs: 5_000, deadlineMs: Date.now() - 1 });
    await expect(expiredClient.getSubscription('sub_1')).rejects.toBeInstanceOf(StripeTimeoutError);
    expect(fetchMock).not.toHaveBeenCalled();

    expect(isRetryableStripeError(new StripeApiError('Server error', 500))).toBe(true);
    expect(isRetryableStripeError(new StripeApiError('Rate limited', 429))).toBe(true);
    expect(isRetryableStripeError(new StripeTimeoutError())).toBe(true);
    expect(isRetryableStripeError(new Error('network reset'))).toBe(true);
    expect(isRetryableStripeError(new StripeApiError('Disputed', 400, { code: 'charge_disputed' }))).toBe(false);
    expect(isRetryableStripeError(new StripeApiError('Not found', 404, { code: 'resource_missing' }))).toBe(false);
  });

  it('stamps subscription metadata and retrieves customers and subscription metadata', async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target === 'https://api.stripe.com/v1/subscriptions/sub_dup' && init?.method === 'POST') {
        const headers = init.headers as Record<string, string>;
        expect(headers['Idempotency-Key']).toBe('stamp-dup:sub_dup');
        expect(String(init.body)).toContain('metadata%5Bvanish_duplicate_of%5D=sub_kept');
        return Response.json({
          id: 'sub_dup',
          status: 'active',
          customer: 'cus_1',
          metadata: { org_id: 'org_acme', vanish_duplicate_of: 'sub_kept' },
        });
      }
      if (target === 'https://api.stripe.com/v1/subscriptions/sub_dup' && init?.method === 'GET') {
        return Response.json({
          id: 'sub_dup',
          status: 'canceled',
          customer: 'cus_1',
          metadata: { org_id: 'org_acme', vanish_duplicate_of: 'sub_kept' },
        });
      }
      if (target === 'https://api.stripe.com/v1/customers/cus_1' && init?.method === 'GET') {
        return Response.json({ id: 'cus_1' });
      }
      throw new Error(`Unexpected call: ${init?.method} ${target}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = new StripeClient('sk_test_fake');
    const stamped = await client.updateSubscriptionMetadata(
      'sub_dup',
      { vanish_duplicate_of: 'sub_kept' },
      { idempotencyKey: 'stamp-dup:sub_dup' },
    );
    expect(stamped.metadata).toEqual({ org_id: 'org_acme', vanish_duplicate_of: 'sub_kept' });

    const fetched = await client.getSubscription('sub_dup');
    expect(fetched.metadata.vanish_duplicate_of).toBe('sub_kept');

    const customer = await client.getCustomer('cus_1');
    expect(customer).toEqual({ id: 'cus_1', deleted: false });
  });

  it('retrieves latest paid invoice across pre-basil (400 expand fallback), basil expanded payments, basil invoice_payments fallback, and unresolvable payment references', async () => {
    // 1) Pre-basil account rejects expand[]=data.payments with 400 -> retries without expand and reads payment_intent.
    const preBasilFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target === 'https://api.stripe.com/v1/invoices?subscription=sub_pre&status=paid&limit=10&expand%5B%5D=data.payments') {
        return Response.json({ error: { message: 'This property cannot be expanded (data.payments)' } }, { status: 400 });
      }
      if (target === 'https://api.stripe.com/v1/invoices?subscription=sub_pre&status=paid&limit=10') {
        expect(init?.method).toBe('GET');
        return Response.json({
          data: [
            { id: 'in_zero', status: 'paid', amount_paid: 0, currency: 'eur', payment_intent: null, charge: null },
            { id: 'in_pre', status: 'paid', amount_paid: 1000, currency: 'eur', payment_intent: 'pi_pre_1', charge: 'ch_pre_1' },
          ],
        });
      }
      throw new Error(`Unexpected pre-basil URL: ${target}`);
    });
    vi.stubGlobal('fetch', preBasilFetch);

    const client = new StripeClient('sk_test_fake');
    expect(await client.getLatestPaidInvoice('sub_pre')).toEqual({
      id: 'in_pre',
      status: 'paid',
      amount_paid: 1000,
      currency: 'eur',
      payment_intent: 'pi_pre_1',
      charge: 'ch_pre_1',
    });

    // 2) Basil 2025-03-31.basil payload: no top-level payment_intent/charge, resolved from expanded data.payments.
    const basilExpandedFetch = vi.fn(async (url: string | URL | Request) => {
      const target = String(url);
      if (target === 'https://api.stripe.com/v1/invoices?subscription=sub_basil&status=paid&limit=10&expand%5B%5D=data.payments') {
        return Response.json({
          data: [
            {
              id: 'in_basil',
              status: 'paid',
              amount_paid: 1000,
              currency: 'eur',
              payments: {
                data: [
                  { status: 'open', payment: { type: 'payment_intent', payment_intent: 'pi_open_ignored' } },
                  { status: 'paid', payment: { type: 'payment_intent', payment_intent: 'pi_basil_1' } },
                ],
              },
            },
          ],
        });
      }
      throw new Error(`Unexpected basil expanded URL: ${target}`);
    });
    vi.stubGlobal('fetch', basilExpandedFetch);

    expect(await client.getLatestPaidInvoice('sub_basil')).toEqual({
      id: 'in_basil',
      status: 'paid',
      amount_paid: 1000,
      currency: 'eur',
      payment_intent: 'pi_basil_1',
      charge: null,
    });

    // 3) Basil payload where payments was not expanded -> falls back to GET /v1/invoice_payments?invoice=<id>&status=paid&limit=10.
    const basilPaymentsEndpointFetch = vi.fn(async (url: string | URL | Request) => {
      const target = String(url);
      if (target === 'https://api.stripe.com/v1/invoices?subscription=sub_basil_fb&status=paid&limit=10&expand%5B%5D=data.payments') {
        return Response.json({
          data: [
            { id: 'in_basil_fb', status: 'paid', amount_paid: 1000, currency: 'eur' },
          ],
        });
      }
      if (target === 'https://api.stripe.com/v1/invoice_payments?invoice=in_basil_fb&status=paid&limit=10') {
        return Response.json({
          data: [
            { status: 'paid', payment: { type: 'charge', charge: 'ch_basil_fb' } },
          ],
        });
      }
      throw new Error(`Unexpected basil fallback URL: ${target}`);
    });
    vi.stubGlobal('fetch', basilPaymentsEndpointFetch);

    expect(await client.getLatestPaidInvoice('sub_basil_fb')).toEqual({
      id: 'in_basil_fb',
      status: 'paid',
      amount_paid: 1000,
      currency: 'eur',
      payment_intent: null,
      charge: 'ch_basil_fb',
    });

    // 4) Paid invoice (amount_paid > 0) with NO resolvable payment reference -> returns invoice with null refs (never null!).
    const unresolvableFetch = vi.fn(async (url: string | URL | Request) => {
      const target = String(url);
      if (target.startsWith('https://api.stripe.com/v1/invoices?')) {
        return Response.json({
          data: [{ id: 'in_no_ref', status: 'paid', amount_paid: 1000, currency: 'eur' }],
        });
      }
      if (target === 'https://api.stripe.com/v1/invoice_payments?invoice=in_no_ref&status=paid&limit=10') {
        return Response.json({ data: [] });
      }
      throw new Error(`Unexpected unresolvable URL: ${target}`);
    });
    vi.stubGlobal('fetch', unresolvableFetch);

    expect(await client.getLatestPaidInvoice('sub_no_ref')).toEqual({
      id: 'in_no_ref',
      status: 'paid',
      amount_paid: 1000,
      currency: 'eur',
      payment_intent: null,
      charge: null,
    });
  });

  it('creates idempotent full refunds', async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target === 'https://api.stripe.com/v1/refunds') {
        expect(init?.method).toBe('POST');
        const headers = init?.headers as Record<string, string>;
        expect(headers['Idempotency-Key']).toBe('refund:sub_dup');
        const body = String(init?.body || '');
        expect(body).toContain('payment_intent=pi_123');
        expect(body).toContain('reason=duplicate');
        expect(body).not.toContain('amount=');
        return Response.json({
          id: 're_123',
          amount: 1000,
          currency: 'eur',
          status: 'succeeded',
          payment_intent: 'pi_123',
          charge: 'ch_123',
        });
      }
      throw new Error(`Unexpected URL: ${target}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = new StripeClient('sk_test_fake');
    const refund = await client.createRefund({
      paymentIntent: 'pi_123',
      charge: 'ch_123',
      reason: 'duplicate',
      idempotencyKey: 'refund:sub_dup',
    });
    expect(refund).toEqual({
      id: 're_123',
      amount: 1000,
      currency: 'eur',
      status: 'succeeded',
      payment_intent: 'pi_123',
      charge: 'ch_123',
    });

    await expect(client.createRefund({ reason: 'duplicate' })).rejects.toThrow(/paymentIntent or charge/);
  });
});
