import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { getDomain } from 'tldts';
import { STRIPE_WEBHOOK_EVENTS } from '../packages/worker/src/lib/stripe.ts';

const STRIPE_API = 'https://api.stripe.com/v1';
const REQUEST_TIMEOUT_MS = 10_000;
const ROUTE_SEGMENTS = new Set([
  '', 'api', 'billing', 'events', 'hooks', 'legacy', 'payments', 'stripe', 'v1', 'v2', 'webhook', 'webhooks',
]);

export async function ensureStripeWebhookEvents({
  secretKey = process.env.STRIPE_SECRET_KEY,
  baseUrl = process.env.BASE_URL || readDefaultBaseUrl(),
  requiredEvents = STRIPE_WEBHOOK_EVENTS,
  fetchImpl = fetch,
} = {}) {
  const keyMode = /^(?:sk|rk)_(live|test)_/.exec(secretKey)?.[1];
  if (!keyMode) {
    throw new Error('STRIPE_SECRET_KEY must be a Stripe secret or restricted API key');
  }

  const target = parseEndpointUrl(baseUrl);
  if (!target) {
    throw new Error('BASE_URL must be a valid HTTP or HTTPS URL');
  }
  const targetDomain = getDomain(target.hostname, { allowPrivateDomains: true });
  let endpoints;
  try {
    endpoints = await listWebhookEndpoints(secretKey, fetchImpl);
  } catch (error) {
    if (error instanceof StripeRequestError && error.status === 403) {
      return { status: 'skipped_list_permission_denied', updated: [] };
    }
    throw error;
  }

  if (endpoints.length === 0) {
    return { status: 'skipped_no_endpoints', updated: [] };
  }

  const listed = endpoints.map((endpoint) => ({ endpoint, url: parseEndpointUrl(endpoint.url) }));
  const matching = listed.filter(({ endpoint, url }) => (
    endpoint.status === 'enabled' &&
    endpoint.livemode === (keyMode === 'live') &&
    url?.pathname.replace(/\/+$/, '') === '/webhooks/stripe' &&
    (url.hostname === target.hostname ||
      (targetDomain && getDomain(url.hostname, { allowPrivateDomains: true }) === targetDomain))
  ));

  if (matching.length === 0) {
    return {
      status: 'skipped_no_matching_endpoint',
      updated: [],
      inspected: listed.map(({ endpoint, url }) => {
        const location = url ? describeEndpointLocation(url) : '(invalid URL)';
        const status = ['enabled', 'disabled'].includes(endpoint.status) ? endpoint.status : 'unknown status';
        const mode = endpoint.livemode === true ? 'live' : endpoint.livemode === false ? 'test' : 'unknown mode';
        return `${location} (${status}, ${mode})`;
      }),
    };
  }

  const updated = [];
  for (const { endpoint } of matching) {
    const current = endpoint.enabled_events;
    if (!Array.isArray(current) || current.some((event) => typeof event !== 'string')) {
      throw new Error('Invalid enabled_events in Stripe webhook endpoint');
    }
    if (current.includes('*')) {
      continue;
    }

    const missing = requiredEvents.filter((event) => !current.includes(event));
    if (missing.length === 0) {
      continue;
    }

    const body = new URLSearchParams();
    for (const event of [...current, ...missing]) {
      body.append('enabled_events[]', event);
    }

    await stripeRequest(
      secretKey,
      `/webhook_endpoints/${encodeURIComponent(endpoint.id)}`,
      { method: 'POST', body },
      fetchImpl,
    );
    updated.push({ id: endpoint.id, added: missing });
  }

  return { status: updated.length > 0 ? 'updated' : 'already_synced', updated };
}

function parseEndpointUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' || url.protocol === 'http:') {
      return url;
    }
  } catch {
    // Malformed URLs cannot be matched or safely displayed.
  }
  return null;
}

function describeEndpointLocation(url) {
  const hostname = url.hostname.replace(/(?:(?:sk|rk|pk)_(?:live|test)_|whsec_)[a-z\d_-]+/gi, '[redacted]');
  // Webhook providers can put opaque credentials in the path itself.
  const path = url.pathname.split('/')
    .map((segment) => ROUTE_SEGMENTS.has(segment.toLowerCase()) ? segment : '[redacted]')
    .join('/');
  return hostname + path;
}

async function listWebhookEndpoints(secretKey, fetchImpl) {
  const endpoints = [];
  const params = new URLSearchParams({ limit: '100' });
  const cursors = new Set();

  while (true) {
    const payload = await stripeRequest(secretKey, `/webhook_endpoints?${params}`, {}, fetchImpl);
    if (!Array.isArray(payload?.data) || typeof payload.has_more !== 'boolean' ||
        payload.data.some((endpoint) => typeof endpoint?.id !== 'string' || !endpoint.id)) {
      throw new Error('Invalid Stripe webhook endpoint list');
    }
    endpoints.push(...payload.data);
    if (!payload.has_more) {
      return endpoints;
    }

    const lastId = payload.data.at(-1)?.id;
    if (!lastId || cursors.has(lastId)) {
      throw new Error('Stripe webhook endpoint pagination did not advance');
    }
    cursors.add(lastId);
    params.set('starting_after', lastId);
  }
}

class StripeRequestError extends Error {
  constructor(method, status) {
    super(`Stripe webhook endpoint ${method === 'POST' ? 'update' : 'list'} failed (HTTP ${status})`);
    this.status = status;
  }
}

async function stripeRequest(secretKey, path, init, fetchImpl) {
  const response = await fetchImpl(`${STRIPE_API}${path}`, {
    ...init,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: {
      Authorization: `Bearer ${secretKey}`,
      ...(init.body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
    },
  });

  if (!response.ok) {
    // Stripe error bodies can include details supplied by the caller.
    throw new StripeRequestError(init.method, response.status);
  }
  try {
    return await response.json();
  } catch {
    throw new Error(`Invalid JSON from Stripe (HTTP ${response.status})`);
  }
}

function readDefaultBaseUrl() {
  try {
    const toml = readFileSync(new URL('../packages/worker/wrangler.toml', import.meta.url), 'utf8');
    const match = toml.match(/^BASE_URL\s*=\s*"([^"]+)"/m);
    if (match?.[1]) {
      return match[1];
    }
  } catch {
    // Fallback below
  }
  return 'https://vanish.sh';
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await ensureStripeWebhookEvents();
  const prefix = 'Stripe webhook events sync:';
  switch (result.status) {
    case 'skipped_list_permission_denied':
      console.log(`::warning::${prefix} permission denied listing webhook endpoints (HTTP 403). Check the API key's webhook endpoint permissions.`);
      break;
    case 'skipped_no_endpoints':
      console.log(`::warning::${prefix} Stripe returned zero webhook endpoints for this key.`);
      break;
    case 'skipped_no_matching_endpoint':
      console.log(`::warning::${prefix} no enabled /webhooks/stripe endpoint matched the BASE_URL domain and key mode. Inspected: ${result.inspected.join(', ')}`);
      break;
    case 'updated': {
      const summary = result.updated.map(({ added }) => `+${added.join(', ')}`).join('; ');
      console.log(`${prefix} updated ${result.updated.length} endpoint(s): ${summary}`);
      break;
    }
    case 'already_synced':
      console.log(`${prefix} already complete.`);
      break;
  }
}
