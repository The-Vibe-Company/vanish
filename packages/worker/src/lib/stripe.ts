/**
 * Minimal Stripe API client using fetch.
 * No SDK needed — Cloudflare Workers can call the Stripe REST API directly.
 */

const DEFAULT_STRIPE_TIMEOUT_MS = 10_000;
const STRIPE_LIST_PAGE_LIMIT = 100;
const MAX_SUBSCRIPTION_LIST_PAGES = 20;

export interface StripePaidInvoice {
  id: string;
  status: string;
  amount_paid: number;
  currency: string;
  payment_intent: string | null;
  charge: string | null;
}

export interface StripeRefund {
  id: string;
  amount: number;
  currency: string;
  status: string;
  payment_intent: string | null;
  charge: string | null;
}

export class StripeApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly type?: string;

  constructor(
    message: string,
    status: number,
    options?: { code?: string; type?: string },
  ) {
    super(message);
    this.name = 'StripeApiError';
    this.status = status;
    this.code = options?.code;
    this.type = options?.type;
  }
}

export function isStripeNotFoundError(err: unknown): boolean {
  return err instanceof StripeApiError && err.status === 404;
}

export class StripeClient {
  private secretKey: string;
  private baseUrl = 'https://api.stripe.com/v1';
  private timeoutMs: number;

  constructor(secretKey: string, options?: { timeoutMs?: number }) {
    this.secretKey = secretKey;
    this.timeoutMs = options?.timeoutMs ?? DEFAULT_STRIPE_TIMEOUT_MS;
  }

  private async request(
    method: string,
    path: string,
    body?: Record<string, string>,
    options?: { idempotencyKey?: string },
  ): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = {
      'Authorization': `Bearer ${this.secretKey}`,
    };
    if (body) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
    }
    if (options?.idempotencyKey) {
      headers['Idempotency-Key'] = options.idempotencyKey;
    }

    const response = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: body ? new URLSearchParams(body).toString() : undefined,
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    const text = await response.text();
    let data: Record<string, unknown> = {};
    if (text) {
      try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === 'object') {
          data = parsed as Record<string, unknown>;
        }
      } catch {
        if (response.ok) {
          throw new StripeApiError(
            `Invalid JSON response from Stripe (${response.status})`,
            response.status,
          );
        }
      }
    }

    if (!response.ok) {
      const error = data.error as { message?: string; code?: string; type?: string } | undefined;
      throw new StripeApiError(
        error?.message || `Stripe API error: ${response.status}`,
        response.status,
        { code: error?.code, type: error?.type },
      );
    }
    return data;
  }

  /**
   * Create a Stripe Customer for an organization.
   */
  async createCustomer(params: {
    email?: string;
    name?: string;
    metadata: Record<string, string>;
  }): Promise<{ id: string }> {
    const body: Record<string, string> = {};
    if (params.email) {
      body['email'] = params.email;
    }
    if (params.name) {
      body['name'] = params.name;
    }
    for (const [key, value] of Object.entries(params.metadata)) {
      body[`metadata[${key}]`] = value;
    }

    const data = await this.request('POST', '/customers', body);
    return { id: data.id as string };
  }

  /**
   * Create a Stripe Checkout session for a subscription.
   */
  async createCheckoutSession(params: {
    priceId: string;
    customerId?: string;
    customerEmail?: string;
    metadata: Record<string, string>;
    successUrl: string;
    cancelUrl: string;
  }): Promise<{ id: string; url: string }> {
    const body: Record<string, string> = {
      'mode': 'subscription',
      'line_items[0][price]': params.priceId,
      'line_items[0][quantity]': '1',
      'success_url': params.successUrl,
      'cancel_url': params.cancelUrl,
    };

    if (params.customerId) {
      body['customer'] = params.customerId;
    } else if (params.customerEmail) {
      body['customer_email'] = params.customerEmail;
    }

    for (const [key, value] of Object.entries(params.metadata)) {
      body[`metadata[${key}]`] = value;
      body[`subscription_data[metadata][${key}]`] = value;
    }

    const data = await this.request('POST', '/checkout/sessions', body);
    return { id: data.id as string, url: data.url as string };
  }

  /**
   * Create a billing portal session for managing subscriptions.
   */
  async createPortalSession(params: {
    customerId: string;
    returnUrl: string;
  }): Promise<{ url: string }> {
    const data = await this.request('POST', '/billing_portal/sessions', {
      'customer': params.customerId,
      'return_url': params.returnUrl,
    });
    return { url: data.url as string };
  }

  /**
   * Retrieve a subscription.
   */
  async getSubscription(subscriptionId: string): Promise<{
    id: string;
    status: string;
    customer: string;
  }> {
    const data = await this.request('GET', `/subscriptions/${encodeURIComponent(subscriptionId)}`);
    return {
      id: data.id as string,
      status: data.status as string,
      customer: data.customer as string,
    };
  }

  /**
   * List subscriptions for a Stripe customer (paginated up to MAX_SUBSCRIPTION_LIST_PAGES pages of 100).
   */
  async listCustomerSubscriptions(customerId: string): Promise<Array<{
    id: string;
    status: string;
    customer: string;
  }>> {
    const subscriptions: Array<{ id: string; status: string; customer: string }> = [];
    let startingAfter: string | undefined;

    for (let page = 0; page < MAX_SUBSCRIPTION_LIST_PAGES; page++) {
      const params = new URLSearchParams({
        customer: customerId,
        status: 'all',
        limit: String(STRIPE_LIST_PAGE_LIMIT),
      });
      if (startingAfter) {
        params.set('starting_after', startingAfter);
      }

      const data = await this.request('GET', `/subscriptions?${params.toString()}`);
      const items = Array.isArray(data.data) ? data.data as Array<Record<string, unknown>> : [];
      for (const item of items) {
        subscriptions.push({
          id: String(item.id || ''),
          status: String(item.status || ''),
          customer: String(item.customer || ''),
        });
      }

      const hasMore = data.has_more === true;
      const lastId = items.length > 0 ? String(items[items.length - 1].id || '') : '';
      if (!hasMore || !lastId || lastId === startingAfter) {
        break;
      }
      startingAfter = lastId;
    }

    return subscriptions;
  }

  /**
   * List open checkout sessions for a Stripe customer.
   */
  async listOpenCheckoutSessions(customerId: string): Promise<Array<{
    id: string;
    url: string | null;
    status: string;
    expires_at: number;
  }>> {
    const data = await this.request(
      'GET',
      `/checkout/sessions?customer=${encodeURIComponent(customerId)}&status=open&limit=10`,
    );
    const items = Array.isArray(data.data) ? data.data as Array<Record<string, unknown>> : [];
    return items.map(item => ({
      id: String(item.id || ''),
      url: typeof item.url === 'string' ? item.url : null,
      status: String(item.status || ''),
      expires_at: typeof item.expires_at === 'number' ? item.expires_at : 0,
    }));
  }

  /**
   * Cancel a Stripe subscription immediately.
   */
  async cancelSubscription(subscriptionId: string): Promise<{
    id: string;
    status: string;
  }> {
    const data = await this.request('DELETE', `/subscriptions/${encodeURIComponent(subscriptionId)}`);
    return {
      id: String(data.id || subscriptionId),
      status: String(data.status || 'canceled'),
    };
  }

  /**
   * Retrieve the latest paid invoice with a refundable charge or payment intent for a subscription.
   */
  async getLatestPaidInvoice(subscriptionId: string): Promise<StripePaidInvoice | null> {
    const params = new URLSearchParams({
      subscription: subscriptionId,
      status: 'paid',
      limit: '10',
    });

    let data: Record<string, unknown>;
    try {
      data = await this.request('GET', `/invoices?${params.toString()}`);
    } catch (err) {
      if (isStripeNotFoundError(err)) {
        return null;
      }
      throw err;
    }

    const items = Array.isArray(data.data) ? data.data as Array<Record<string, unknown>> : [];
    for (const item of items) {
      if (String(item.status || '') !== 'paid') {
        continue;
      }
      const amountPaid = typeof item.amount_paid === 'number' ? item.amount_paid : 0;
      const { paymentIntent, charge } = extractInvoicePaymentTarget(item);
      if (amountPaid > 0 && (paymentIntent || charge)) {
        return {
          id: String(item.id || ''),
          status: 'paid',
          amount_paid: amountPaid,
          currency: String(item.currency || 'eur').toLowerCase(),
          payment_intent: paymentIntent,
          charge,
        };
      }
    }
    return null;
  }

  /**
   * Create a full refund for a Stripe payment intent or charge.
   */
  async createRefund(params: {
    paymentIntent?: string | null;
    charge?: string | null;
    reason?: 'duplicate' | 'fraudulent' | 'requested_by_customer';
    idempotencyKey?: string;
    metadata?: Record<string, string>;
  }): Promise<StripeRefund> {
    const body: Record<string, string> = {};
    if (params.paymentIntent) {
      body['payment_intent'] = params.paymentIntent;
    } else if (params.charge) {
      body['charge'] = params.charge;
    } else {
      throw new Error('Refund requires a paymentIntent or charge');
    }

    if (params.reason) {
      body['reason'] = params.reason;
    }
    if (params.metadata) {
      for (const [key, value] of Object.entries(params.metadata)) {
        body[`metadata[${key}]`] = value;
      }
    }

    const data = await this.request('POST', '/refunds', body, {
      idempotencyKey: params.idempotencyKey,
    });

    return {
      id: String(data.id || ''),
      amount: typeof data.amount === 'number' ? data.amount : 0,
      currency: String(data.currency || 'eur').toLowerCase(),
      status: String(data.status || ''),
      payment_intent: extractStripeObjectId(data.payment_intent),
      charge: extractStripeObjectId(data.charge),
    };
  }
}

function extractStripeObjectId(value: unknown): string | null {
  if (typeof value === 'string' && value.trim()) {
    return value.trim();
  }
  if (value && typeof value === 'object') {
    const id = (value as Record<string, unknown>).id;
    if (typeof id === 'string' && id.trim()) {
      return id.trim();
    }
  }
  return null;
}

function extractInvoicePaymentTarget(invoice: Record<string, unknown>): {
  paymentIntent: string | null;
  charge: string | null;
} {
  let paymentIntent = extractStripeObjectId(invoice.payment_intent);
  let charge = extractStripeObjectId(invoice.charge);

  if (!paymentIntent && !charge && invoice.payments && typeof invoice.payments === 'object') {
    const paymentsData = (invoice.payments as Record<string, unknown>).data;
    if (Array.isArray(paymentsData)) {
      for (const entry of paymentsData) {
        if (!entry || typeof entry !== 'object') {
          continue;
        }
        const payment = (entry as Record<string, unknown>).payment;
        if (!payment || typeof payment !== 'object') {
          continue;
        }
        const paymentObj = payment as Record<string, unknown>;
        paymentIntent = extractStripeObjectId(paymentObj.payment_intent);
        charge = extractStripeObjectId(paymentObj.charge);
        if (paymentIntent || charge) {
          break;
        }
      }
    }
  }

  return { paymentIntent, charge };
}

/**
 * Verify Stripe webhook signature.
 * Implements the same logic as stripe.webhooks.constructEvent()
 * but without the Node.js SDK.
 */
export async function verifyWebhookSignature(
  payload: string,
  sigHeader: string,
  secret: string,
  toleranceSeconds = 300
): Promise<boolean> {
  const parts = sigHeader.split(',');
  const timestamp = parts.find(p => p.startsWith('t='))?.slice(2);
  const signatures = parts
    .filter(p => p.startsWith('v1='))
    .map(p => p.slice(3));

  if (!timestamp || signatures.length === 0) {
    return false;
  }

  // Check timestamp tolerance
  const ts = parseInt(timestamp, 10);
  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - ts) > toleranceSeconds) {
    return false;
  }

  // Compute expected signature
  const signedPayload = `${timestamp}.${payload}`;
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
  const expectedSignature = Array.from(new Uint8Array(signatureBuffer))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');

  // Constant-time comparison
  return signatures.some(sig => timingSafeEqual(sig, expectedSignature));
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let result = 0;
  for (let i = 0; i < a.length; i++) {
    result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return result === 0;
}
