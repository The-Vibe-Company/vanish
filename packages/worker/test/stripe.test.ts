import { afterEach, describe, it, expect, vi } from 'vitest';
import { StripeApiError, StripeClient, isStripeNotFoundError, verifyWebhookSignature } from '../src/lib/stripe.js';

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
    expect(await client.cancelSubscription('sub_dup')).toEqual({ id: 'sub_dup', status: 'canceled' });
    expect(fetchMock).toHaveBeenCalledTimes(3);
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

  it('retrieves latest paid invoice and creates idempotent full refunds', async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target === 'https://api.stripe.com/v1/invoices?subscription=sub_dup&status=paid&limit=10') {
        expect(init?.method).toBe('GET');
        return Response.json({
          data: [
            { id: 'in_zero', status: 'paid', amount_paid: 0, currency: 'eur', payment_intent: null, charge: null },
            { id: 'in_paid', status: 'paid', amount_paid: 1000, currency: 'eur', payment_intent: 'pi_123', charge: 'ch_123' },
          ],
        });
      }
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
    const invoice = await client.getLatestPaidInvoice('sub_dup');
    expect(invoice).toEqual({
      id: 'in_paid',
      status: 'paid',
      amount_paid: 1000,
      currency: 'eur',
      payment_intent: 'pi_123',
      charge: 'ch_123',
    });

    const refund = await client.createRefund({
      paymentIntent: invoice!.payment_intent,
      charge: invoice!.charge,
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
