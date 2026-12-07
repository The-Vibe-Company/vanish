import { describe, expect, it, vi } from 'vitest';
import { STRIPE_WEBHOOK_EVENTS } from '../src/lib/stripe.js';
import { ensureStripeWebhookEvents } from '../../../scripts/ensure-stripe-webhook-events.mjs';

describe('Stripe webhook endpoint event sync script', () => {
  it('adds missing STRIPE_WEBHOOK_EVENTS to the matching /webhooks/stripe endpoint without removing existing events', async () => {
    const updates: Array<{ path: string; events: string[] }> = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = (init?.method || 'GET').toUpperCase();

      if (method === 'GET' && url.pathname === '/v1/webhook_endpoints') {
        if (!url.searchParams.get('starting_after')) {
          return Response.json({
            data: [
              {
                id: 'we_other_host',
                url: 'https://staging.vanish.sh/webhooks/stripe',
                enabled_events: ['checkout.session.completed'],
              },
            ],
            has_more: true,
          });
        }
        return Response.json({
          data: [
            {
              id: 'we_prod',
              url: 'https://vanish.sh/webhooks/stripe',
              enabled_events: [
                'checkout.session.completed',
                'customer.subscription.created',
                'customer.subscription.updated',
                'customer.subscription.deleted',
                'customer.created', // extra custom event that MUST be preserved
              ],
            },
          ],
          has_more: false,
        });
      }

      if (method === 'POST' && url.pathname === '/v1/webhook_endpoints/we_prod') {
        const params = new URLSearchParams(String(init?.body || ''));
        updates.push({ path: url.pathname, events: params.getAll('enabled_events[]') });
        return Response.json({ id: 'we_prod', enabled_events: params.getAll('enabled_events[]') });
      }

      throw new Error(`Unexpected Stripe call: ${method} ${url.pathname}`);
    });

    const result = await ensureStripeWebhookEvents({
      secretKey: 'sk_test_key',
      baseUrl: 'https://vanish.sh',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(result).toEqual({
      status: 'updated',
      updated: [{ id: 'we_prod', added: ['invoice.paid', 'payment_intent.succeeded'] }],
    });
    expect(updates).toHaveLength(1);
    expect(updates[0].events).toContain('customer.created');
    for (const ev of STRIPE_WEBHOOK_EVENTS) {
      expect(updates[0].events).toContain(ev);
    }
  });

  it('skips silently when the endpoint uses wildcard [*] or is already synced', async () => {
    for (const enabledEvents of [['*'], [...STRIPE_WEBHOOK_EVENTS]]) {
      const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        if ((init?.method || 'GET').toUpperCase() === 'GET' && url.pathname === '/v1/webhook_endpoints') {
          return Response.json({
            data: [{ id: 'we_prod', url: 'https://vanish.sh/webhooks/stripe', enabled_events: enabledEvents }],
            has_more: false,
          });
        }
        throw new Error(`Unexpected write: ${init?.method} ${url.pathname}`);
      });

      const result = await ensureStripeWebhookEvents({
        secretKey: 'sk_test_key',
        baseUrl: 'https://vanish.sh',
        fetchImpl: fetchImpl as unknown as typeof fetch,
      });

      expect(result).toEqual({ status: 'already_synced', updated: [] });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }
  });

  it('skips silently when no matching endpoint exists on BASE_URL host', async () => {
    const fetchImpl = vi.fn(async () => Response.json({
      data: [{ id: 'we_other', url: 'https://example.com/webhooks/stripe', enabled_events: ['checkout.session.completed'] }],
      has_more: false,
    }));

    const result = await ensureStripeWebhookEvents({
      secretKey: 'sk_test_key',
      baseUrl: 'https://vanish.sh',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(result).toEqual({ status: 'skipped_no_endpoint', updated: [] });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
