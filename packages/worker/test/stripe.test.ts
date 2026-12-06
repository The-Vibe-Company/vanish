import { afterEach, describe, it, expect, vi } from 'vitest';
import { StripeClient, verifyWebhookSignature } from '../src/lib/stripe.js';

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

  it('lists customer subscriptions, open checkout sessions, and cancels subscriptions', async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target === 'https://api.stripe.com/v1/subscriptions?customer=cus_1&status=all&limit=10') {
        expect(init?.method).toBe('GET');
        return Response.json({ data: [{ id: 'sub_1', status: 'active', customer: 'cus_1' }] });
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
});
