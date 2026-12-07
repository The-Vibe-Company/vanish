import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { STRIPE_WEBHOOK_EVENTS } from '../src/lib/stripe.js';

const script = fileURLToPath(new URL('../../../scripts/ensure-stripe-webhook-events.mjs', import.meta.url));
const listPath = '/v1/webhook_endpoints?limit=100';
const updatePath = '/v1/webhook_endpoints/we_prod';
const testKey = 'rk_live_mock';
const endpoint = {
  id: 'we_prod',
  url: 'https://vanish.sh/webhooks/stripe',
  status: 'enabled',
  livemode: true,
  enabled_events: ['checkout.session.completed'],
};

interface StripeCall {
  path: string;
  response: object;
  status?: number;
  events?: readonly string[];
}

function list(data: object[], hasMore = false) {
  return { data, has_more: hasMore };
}

function runSync(calls: StripeCall[], baseUrl = 'https://vanish.sh', key = testKey) {
  const preload = `
    import assert from 'node:assert/strict';

    const calls = ${JSON.stringify(calls)};
    globalThis.fetch = async (input, init) => {
      const expected = calls.shift();
      assert.ok(expected, 'unexpected Stripe request');
      assert.equal(input, 'https://api.stripe.com' + expected.path);
      assert.ok(init.headers.Authorization === 'Bearer ' + process.env.STRIPE_SECRET_KEY);
      if (expected.events) {
        assert.equal(init.method, 'POST');
        assert.equal(init.headers['Content-Type'], 'application/x-www-form-urlencoded');
        assert.deepEqual(init.body.getAll('enabled_events[]'), expected.events);
      } else {
        assert.equal(init.method, undefined);
      }
      return Response.json(expected.response, { status: expected.status ?? 200 });
    };
    process.on('exit', () => assert.equal(calls.length, 0, 'expected Stripe requests were missing'));
  `;
  const result = spawnSync(
    process.execPath,
    ['--import', `data:text/javascript,${encodeURIComponent(preload)}`, script],
    {
      env: { ...process.env, BASE_URL: baseUrl, STRIPE_SECRET_KEY: key },
      encoding: 'utf8',
      timeout: 5_000,
    },
  );
  expect(result.error).toBeUndefined();
  expect(result.stdout + result.stderr).not.toContain(key);
  return result;
}

describe('Stripe webhook endpoint event sync CLI', () => {
  it('paginates to the API subdomain and preserves existing events when adding missing events', () => {
    const existing = [...STRIPE_WEBHOOK_EVENTS.slice(0, -2), 'customer.created'];
    const { status, stdout, stderr } = runSync([
      {
        path: listPath,
        response: list([{ ...endpoint, id: 'we_disabled', status: 'disabled' }], true),
      },
      {
        path: listPath + '&starting_after=we_disabled',
        response: list([{
          ...endpoint,
          url: 'https://api.vanish.sh/webhooks/stripe/?source=stripe',
          enabled_events: existing,
        }]),
      },
      {
        path: updatePath,
        events: [...existing, 'invoice.paid', 'payment_intent.succeeded'],
        response: { id: 'we_prod' },
      },
    ]);
    expect(status, stderr).toBe(0);
    expect(stdout.trim()).toBe(
      'Stripe webhook events sync: updated 1 endpoint(s): +invoice.paid, payment_intent.succeeded',
    );
  });

  it.each([
    { baseUrl: 'https://vanish.sh', url: endpoint.url, events: STRIPE_WEBHOOK_EVENTS },
    { baseUrl: 'https://www.example.co.uk', url: 'https://api.example.co.uk/webhooks/stripe', events: ['*'] },
    { baseUrl: 'https://www.vanish.sh', url: endpoint.url, events: ['*'] },
  ])('reports an already complete endpoint on $url', ({ baseUrl, url, events }) => {
    const { status, stdout, stderr } = runSync([
      { path: listPath, response: list([{ ...endpoint, url, enabled_events: events }]) },
    ], baseUrl);
    expect(status, stderr).toBe(0);
    expect(stdout.trim()).toBe('Stripe webhook events sync: already complete.');
  });

  it('matches test endpoints with a test key', () => {
    const { status, stdout, stderr } = runSync([
      { path: listPath, response: list([{ ...endpoint, livemode: false, enabled_events: ['*'] }]) },
    ], 'https://vanish.sh', 'sk_test_mock');
    expect(status, stderr).toBe(0);
    expect(stdout).toContain('already complete');
  });

  it('reports a non-fatal warning when listing is denied', () => {
    const { status, stdout, stderr } = runSync([
      { path: listPath, response: { error: { message: 'whsec_private' } }, status: 403 },
    ]);
    expect(status, stderr).toBe(0);
    expect(stdout).toContain('::warning::Stripe webhook events sync: permission denied listing webhook endpoints (HTTP 403)');
    expect(stdout + stderr).not.toContain('whsec_private');
  });

  it('reports a non-fatal warning when Stripe lists zero endpoints', () => {
    const { status, stdout, stderr } = runSync([{ path: listPath, response: list([]) }]);
    expect(status, stderr).toBe(0);
    expect(stdout).toContain('::warning::Stripe webhook events sync: Stripe returned zero webhook endpoints');
  });

  it('reports the hosts and paths of ineligible endpoints without leaking URL credentials', () => {
    const { status, stdout, stderr } = runSync([{
      path: listPath,
      response: list([
        { ...endpoint, id: 'we_disabled', status: 'disabled' },
        { ...endpoint, id: 'we_test', livemode: false },
        { ...endpoint, id: 'we_other_domain', url: 'https://notvanish.sh/webhooks/stripe' },
        {
          ...endpoint,
          id: 'we_other_path',
          url: 'https://private-user:private-password@api.vanish.sh/legacy/webhooks/stripe?token=private-query#private-fragment',
        },
        { ...endpoint, id: 'we_secret_path', url: 'https://vanish.sh/hooks/%77hsec_private' },
        { ...endpoint, id: 'we_opaque_path', url: 'https://example.com/hooks/123456/catch-token' },
      ]),
    }]);
    expect(status, stderr).toBe(0);
    expect(stdout).toContain('::warning::Stripe webhook events sync: no enabled /webhooks/stripe endpoint matched');
    expect(stdout).toContain('vanish.sh/webhooks/stripe (disabled, live)');
    expect(stdout).toContain('vanish.sh/webhooks/stripe (enabled, test)');
    expect(stdout).toContain('notvanish.sh/webhooks/stripe (enabled, live)');
    expect(stdout).toContain('api.vanish.sh/legacy/webhooks/stripe (enabled, live)');
    expect(stdout).toContain('vanish.sh/hooks/[redacted]');
    expect(stdout).toContain('example.com/hooks/[redacted]/[redacted]');
    expect(stdout + stderr).not.toMatch(/private|%77hsec|123456|catch-token/i);
  });

  it('does not match a different tenant under a private public suffix', () => {
    const { status, stdout, stderr } = runSync([
      { path: listPath, response: list([{ ...endpoint, url: 'https://other.github.io/webhooks/stripe' }]) },
    ], 'https://vanish.github.io');
    expect(status, stderr).toBe(0);
    expect(stdout).toContain('other.github.io/webhooks/stripe (enabled, live)');
  });

  it('fails distinctly when updating an endpoint is denied', () => {
    const { status, stdout, stderr } = runSync([
      { path: listPath, response: list([endpoint]) },
      {
        path: updatePath,
        events: STRIPE_WEBHOOK_EVENTS,
        response: { error: { message: 'whsec_private' } },
        status: 403,
      },
    ]);
    expect(status).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toContain('Stripe webhook endpoint update failed (HTTP 403)');
    expect(stderr).not.toContain('whsec_private');
  });

  it('fails when the list cursor stalls instead of reporting an incomplete result', () => {
    const { status, stdout, stderr } = runSync([
      { path: listPath, response: list([endpoint], true) },
      { path: listPath + '&starting_after=we_prod', response: list([endpoint], true) },
    ]);
    expect(status).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toContain('Stripe webhook endpoint pagination did not advance');
  });
});
