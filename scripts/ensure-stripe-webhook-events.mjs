import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { STRIPE_WEBHOOK_EVENTS } from '../packages/worker/src/lib/stripe.ts';

const STRIPE_API = 'https://api.stripe.com/v1';
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_PAGES = 20;

export async function ensureStripeWebhookEvents({
  secretKey = process.env.STRIPE_SECRET_KEY,
  baseUrl = process.env.BASE_URL || readDefaultBaseUrl(),
  requiredEvents = STRIPE_WEBHOOK_EVENTS,
  fetchImpl = fetch,
} = {}) {
  if (!secretKey) {
    throw new Error('STRIPE_SECRET_KEY is required');
  }

  const targetHost = new URL(baseUrl).hostname.toLowerCase();
  const endpoints = await listWebhookEndpoints(secretKey, fetchImpl);
  const matching = endpoints.filter((endpoint) => isMatchingWebhookEndpoint(endpoint?.url, targetHost));

  if (matching.length === 0) {
    return { status: 'skipped_no_endpoint', updated: [] };
  }

  const updated = [];
  for (const endpoint of matching) {
    const current = Array.isArray(endpoint.enabled_events)
      ? endpoint.enabled_events.filter((ev) => typeof ev === 'string')
      : [];

    if (current.includes('*')) {
      continue;
    }

    const missing = requiredEvents.filter((ev) => !current.includes(ev));
    if (missing.length === 0) {
      continue;
    }

    // Preserve every existing event (never remove events) and append missing ones.
    const nextEvents = [...current, ...missing];
    const body = new URLSearchParams();
    for (const ev of nextEvents) {
      body.append('enabled_events[]', ev);
    }

    await stripeRequest(
      secretKey,
      `/webhook_endpoints/${encodeURIComponent(endpoint.id)}`,
      { method: 'POST', body },
      fetchImpl,
    );
    updated.push({ id: endpoint.id, added: missing });
  }

  return {
    status: updated.length > 0 ? 'updated' : 'already_synced',
    updated,
  };
}

function isMatchingWebhookEndpoint(urlValue, targetHost) {
  if (typeof urlValue !== 'string' || !urlValue.trim()) {
    return false;
  }
  try {
    const parsed = new URL(urlValue);
    return (
      parsed.hostname.toLowerCase() === targetHost &&
      parsed.pathname.replace(/\/+$/, '').endsWith('/webhooks/stripe')
    );
  } catch {
    return false;
  }
}

async function listWebhookEndpoints(secretKey, fetchImpl) {
  const endpoints = [];
  let startingAfter = '';

  for (let page = 0; page < MAX_PAGES; page++) {
    const params = new URLSearchParams({ limit: '100' });
    if (startingAfter) {
      params.set('starting_after', startingAfter);
    }

    const payload = await stripeRequest(
      secretKey,
      `/webhook_endpoints?${params.toString()}`,
      {},
      fetchImpl,
    );
    const items = Array.isArray(payload?.data) ? payload.data : [];
    endpoints.push(...items);

    const lastId = items.length > 0 && typeof items[items.length - 1]?.id === 'string'
      ? items[items.length - 1].id
      : '';
    if (payload?.has_more !== true || !lastId || lastId === startingAfter) {
      break;
    }
    startingAfter = lastId;
  }

  return endpoints;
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

  const text = await response.text();
  let payload = {};
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      if (response.ok) {
        throw new Error(`Invalid JSON from Stripe (${response.status})`);
      }
    }
  }

  if (!response.ok) {
    const message = payload?.error?.message || `Stripe request failed (${response.status})`;
    throw new Error(message);
  }
  return payload;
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
  if (result.updated.length > 0) {
    const summary = result.updated
      .map((entry) => `${entry.id} (+${entry.added.join(', ')})`)
      .join('; ');
    console.log(`Synced Stripe webhook events: ${summary}`);
  } else {
    console.log(`Stripe webhook events sync: ${result.status}`);
  }
}
