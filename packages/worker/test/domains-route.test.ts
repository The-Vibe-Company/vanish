import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearSiteCache } from '../src/lib/site-cache.js';
import worker from '../src/index.js';
import { hashApiKey } from '../src/lib/api-key.js';
import type { CustomDomain, Env } from '../src/types.js';
import { createSqliteD1 } from './helpers/sqlite-d1.js';

describe('domain routes', () => {
  let d1: D1Database;
  let sqlite: DatabaseSync;
  let env: Env;
  let apiKey: string;

  beforeEach(async () => {
    // Fixtures reuse identifiers across tests; start each one with an empty site cache.
    clearSiteCache();
    ({ d1, sqlite } = createSqliteD1());
    apiKey = 'vnsh_pro-user';
    sqlite.prepare(`
      INSERT INTO users (id, email, github_username, tier) VALUES (?, ?, ?, ?)
    `).run('pro-user', 'pro@example.com', 'pro', 'pro');
    sqlite.prepare('INSERT INTO api_keys (key_hash, user_id) VALUES (?, ?)').run(await hashApiKey(apiKey), 'pro-user');
    seedSite('site-one', 'objects/one');
    seedSite('site-two', 'objects/two');
    setChannel('client-preview', 'site-one');

    env = {
      DB: d1,
      BUCKET: {
        put: async () => ({}),
        get: async (key: string) => {
          const body = key === 'objects/two' ? '<h1>two</h1>' : '<h1>one</h1>';
          return { body: new Response(body).body };
        },
      } as unknown as R2Bucket,
      BASE_URL: 'https://vanish.sh',
      SELF_HOSTED: 'false',
      DEFAULT_TIER: 'free',
      CLOUDFLARE_API_TOKEN: 'cf-token',
      CLOUDFLARE_ZONE_ID: 'zone-1',
      CUSTOM_DOMAIN_FALLBACK_HOST: 'fallback.vanish.sh',
    };

    vi.stubGlobal('fetch', vi.fn().mockImplementation(async (url: string | URL, init?: RequestInit) => {
      if (new URL(url).hostname === 'cloudflare-dns.com') return Response.json({ Status: 0 });
      if (init?.method === 'GET') {
        return new Response(JSON.stringify({
          success: true,
          result: [],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      const body = init?.body ? JSON.parse(String(init.body)) as { hostname?: string } : {};
      return new Response(JSON.stringify({
        success: true,
        result: {
          id: `cf-host-${body.hostname || 'existing'}`,
          hostname: body.hostname || 'preview.example.com',
          status: 'active',
          ssl: { status: 'active' },
        },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    sqlite.close();
  });

  it('provisions one Pro domain and serves whichever site the stable channel targets', async () => {
    const created = await call('https://vanish.sh/domains', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ hostname: 'preview.example.com', channel: 'client-preview' }),
    });
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({
      hostname: 'preview.example.com',
      channel: 'client-preview',
      status: 'active',
      dnsRecords: [{ type: 'CNAME', name: 'preview.example.com', value: 'fallback.vanish.sh' }],
    });

    const first = await call('https://preview.example.com/', { headers: { Host: 'preview.example.com' } });
    expect(first.status).toBe(200);
    expect(await first.text()).toBe('<h1>one</h1>');

    setChannel('client-preview', 'site-two');
    const second = await call('https://preview.example.com/', { headers: { Host: 'preview.example.com' } });
    expect(second.status).toBe(200);
    expect(await second.text()).toBe('<h1>two</h1>');

    const duplicate = await call('https://vanish.sh/domains', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ hostname: 'other.example.com', channel: 'client-preview' }),
    });
    expect(duplicate.status).toBe(409);
    expect(await duplicate.json()).toMatchObject({ code: 'domain_limit_exceeded' });
  });

  it('rejects custom domains for non-Pro users', async () => {
    sqlite.prepare(`UPDATE orgs SET plan = 'free' WHERE id = 'porg_pro-user'`).run();
    const response = await call('https://vanish.sh/domains', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ hostname: 'preview.example.com', channel: 'client-preview' }),
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'pro_required', upgradeRequired: true });
  });

  it('enforces the one-domain entitlement across concurrent create requests', async () => {
    const [first, second] = await Promise.all([
      call('https://vanish.sh/domains', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ hostname: 'one.example.com', channel: 'client-preview' }),
      }),
      call('https://vanish.sh/domains', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ hostname: 'two.example.com', channel: 'client-preview' }),
      }),
    ]);

    expect([first.status, second.status].sort()).toEqual([201, 409]);
    const conflict = first.status === 409 ? first : second;
    expect(await conflict.json()).toMatchObject({ code: 'domain_limit_exceeded' });
    expect(countDomains()).toBe(1);
  });

  it('reserves a vanish.sh namespace and serves a site on its child hostname', async () => {
    const reserved = await call('https://vanish.sh/domains/reservation', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ slug: 'studio' }),
    });
    expect(reserved.status).toBe(201);
    expect(await reserved.json()).toMatchObject({
      slug: 'studio',
      hostname: 'studio.vanish.sh',
    });

    const created = await call('https://vanish.sh/domains', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        hostname: 'portfolio.studio.vanish.sh',
        channel: 'client-preview',
      }),
    });
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({
      hostname: 'portfolio.studio.vanish.sh',
      parentHostname: 'studio.vanish.sh',
      managedDns: true,
      kind: 'domain_route',
      dnsRecords: [],
    });

    const response = await call('https://portfolio.studio.vanish.sh/', {
      headers: { Host: 'portfolio.studio.vanish.sh' },
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('<h1>one</h1>');

    const rootCustomDomain = await call('https://vanish.sh/domains', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ hostname: 'preview.example.com', channel: 'client-preview' }),
    });
    expect(rootCustomDomain.status).toBe(201);
  });

  it('allows direct child routes below an owned custom domain', async () => {
    const root = await call('https://vanish.sh/domains', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ hostname: 'studio.example.com', channel: 'client-preview' }),
    });
    expect(root.status).toBe(201);

    const child = await call('https://vanish.sh/domains', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ hostname: 'portfolio.studio.example.com', channel: 'client-preview' }),
    });
    expect(child.status).toBe(201);
    expect(await child.json()).toMatchObject({
      parentHostname: 'studio.example.com',
      managedDns: false,
      kind: 'domain_route',
    });
  });

  it('creates a wildcard child using HTTP DCV and serves it after TLS becomes active', async () => {
    seedCustomerParent();
    const dns = fakeProvider({ cname: 'alias.example.com.' });
    const created = await addDomain('x.demo.thevibecompany.co');
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({
      parentHostname: 'demo.thevibecompany.co',
      managedDns: false,
      status: 'pending_tls',
      dnsRecords: [],
    });
    expect(dns.methods).toEqual(['POST http']);

    dns.tlsActive = true;
    expect(await (await verifyDomain('x.demo.thevibecompany.co')).json()).toMatchObject({ status: 'active', dnsRecords: [] });
    const site = await call('https://x.demo.thevibecompany.co/');
    expect(site.status).toBe(200);
    expect(await site.text()).toBe('<h1>one</h1>');
  });

  it.each([
    ['empty answer', undefined],
    ['wrong CNAME', 'other.example.com.'],
    ['unavailable resolver', 'error'],
  ])('keeps TXT onboarding for a child with %s', async (_label, cname) => {
    seedCustomerParent();
    const dns = fakeProvider({ cname });
    const created = await addDomain('x.demo.thevibecompany.co');
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({
      status: 'pending_dns',
      dnsRecords: [
        { type: 'CNAME', name: 'x.demo.thevibecompany.co', value: 'fallback.vanish.sh' },
        { type: 'TXT', name: '_cf-custom-hostname.x.demo.thevibecompany.co', value: 'ownership' },
        { type: 'TXT', name: '_acme-challenge.x.demo.thevibecompany.co', value: 'certificate' },
      ],
    });
    expect(dns.methods).toEqual(['POST txt']);
  });

  it('preserves TXT onboarding for a root custom domain added before DNS', async () => {
    const dns = fakeProvider({});
    const created = await addDomain('demo.thevibecompany.co');
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({ parentHostname: null, status: 'pending_dns' });
    expect(dns.methods).toEqual(['POST txt']);
  });

  it('keeps a standalone hostname with a resolving CNAME on TXT during creation, verify, and cron', async () => {
    const dns = fakeProvider({ cname: 'fallback.vanish.sh.' });
    const hostname = 'x.demo.thevibecompany.co';
    const created = await addDomain(hostname);
    expect(created.status).toBe(201);
    const expected = {
      status: 'pending_tls',
      parentHostname: null,
      dnsRecords: [{ type: 'TXT', name: `_acme-challenge.${hostname}`, value: 'certificate' }],
    };
    expect(await created.json()).toMatchObject(expected);
    expect(await (await verifyDomain(hostname)).json()).toMatchObject(expected);
    await runCron();
    expect(dns.methods).toEqual(['POST txt']);
  });

  it('keeps a child on TXT until its same-org parent is verified', async () => {
    seedCustomerParent();
    sqlite.prepare("UPDATE custom_domains SET status = 'pending_tls', verified_at = NULL").run();
    const dns = fakeProvider({ cname: 'fallback.vanish.sh.' });
    const hostname = 'x.demo.thevibecompany.co';
    expect((await addDomain(hostname)).status).toBe(201);
    expect((await verifyDomain(hostname)).status).toBe(200);
    await runCron();
    expect(dns.methods).toEqual(['POST txt']);
  });

  it('allows standalone enrollment below an unverified foreign ancestor', async () => {
    sqlite.prepare("INSERT INTO users (id, tier) VALUES ('other-user', 'pro')").run();
    sqlite.prepare(`
      INSERT INTO custom_domains (hostname, user_id, channel, status)
      VALUES ('demo.thevibecompany.co', 'other-user', 'other-channel', 'pending_dns')
    `).run();
    const dns = fakeProvider({ cname: 'fallback.vanish.sh.' });
    const created = await addDomain('x.demo.thevibecompany.co');
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({
      parentHostname: null,
      dnsRecords: [{ type: 'TXT', name: '_acme-challenge.x.demo.thevibecompany.co', value: 'certificate' }],
    });
    expect(dns.methods).toEqual(['POST txt']);
  });

  it.each(['verify', 'cron'] as const)('switches a stuck TXT child once via %s, then polls until active', async (entry) => {
    const hostname = 'x.demo.thevibecompany.co';
    seedCustomerParent();
    const dns = fakeProvider({});
    expect((await addDomain(hostname)).status).toBe(201);
    sqlite.prepare("UPDATE custom_domains SET status = 'pending_tls' WHERE hostname = ?").run(hostname);
    dns.cname = 'fallback.vanish.sh.';

    if (entry === 'verify') {
      const results = await Promise.all([verifyDomain(hostname), verifyDomain(hostname)]);
      expect(results.map(result => result.status)).toEqual([200, 200]);
    } else {
      await runCron();
    }
    expect(getDomain(hostname)).toMatchObject({ status: 'pending_tls', dns_records: '[]' });
    expect(dns.methods).toEqual(['POST txt', 'PATCH http']);

    // A stale provider read still reporting TXT must never trigger another PATCH.
    dns.method = 'txt';
    await runCron();
    expect(dns.methods).toEqual(['POST txt', 'PATCH http']);
    dns.method = 'http';
    dns.tlsActive = true;
    await runCron();
    expect(getDomain(hostname)).toMatchObject({ status: 'active', dns_records: '[]' });
    expect(dns.methods).toEqual(['POST txt', 'PATCH http']);
  });

  it('reports a rejected switch and keeps polling without retrying the PATCH', async () => {
    const hostname = 'x.demo.thevibecompany.co';
    seedCustomerParent();
    const dns = fakeProvider({ patchError: true });
    expect((await addDomain(hostname)).status).toBe(201);
    dns.cname = 'fallback.vanish.sh.';

    expect(await (await verifyDomain(hostname)).json()).toMatchObject({
      status: 'error',
      lastError: 'DCV switch rejected',
    });
    expect(await (await verifyDomain(hostname)).json()).toMatchObject({ status: 'pending_tls' });
    expect(dns.methods).toEqual(['POST txt', 'PATCH http']);
  });

  it('refuses a child of another organization before DNS or provider calls', async () => {
    seedCustomerParent();
    fakeProvider({ cname: 'fallback.vanish.sh.' });
    sqlite.prepare("INSERT INTO users (id, tier) VALUES ('other-user', 'pro')").run();
    const otherKey = 'vnsh_other-user';
    sqlite.prepare("INSERT INTO api_keys (key_hash, user_id) VALUES (?, 'other-user')").run(await hashApiKey(otherKey));

    const response = await addDomain('x.demo.thevibecompany.co', otherKey);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'invalid_hostname' });
    expect(getDomain('x.demo.thevibecompany.co')).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });

  function seedCustomerParent() {
    sqlite.prepare(`
      INSERT INTO custom_domains (hostname, user_id, channel, status, verified_at)
      VALUES ('demo.thevibecompany.co', 'pro-user', 'client-preview', 'active', datetime('now'))
    `).run();
  }

  function addDomain(hostname: string, key = apiKey) {
    return call('https://vanish.sh/domains', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ hostname, channel: 'client-preview' }),
    });
  }

  function verifyDomain(hostname: string) {
    return call(`https://vanish.sh/domains/${hostname}/verify`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}` },
    });
  }

  async function runCron() {
    const pending: Promise<unknown>[] = [];
    await worker.scheduled({ scheduledTime: Date.now() } as ScheduledEvent, env, {
      waitUntil: (promise: Promise<unknown>) => pending.push(promise),
    } as unknown as ExecutionContext);
    await Promise.all(pending);
  }

  function fakeProvider({ cname, patchError }: { cname?: string; patchError?: boolean }) {
    const state = { cname, method: 'txt', tlsActive: false, methods: [] as string[] };
    let hostname = '';
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init?: RequestInit) => {
      const endpoint = new URL(url);
      if (endpoint.hostname === 'cloudflare-dns.com') {
        expect(init?.headers).toEqual({ Accept: 'application/dns-json' });
        expect(init?.signal).toBeInstanceOf(AbortSignal);
        expect(init?.redirect).toBe('manual');
        if (state.cname === 'error') return new Response(null, { status: 503 });
        const name = endpoint.searchParams.get('name');
        const target = name === 'alias.example.com' ? 'FALLBACK.VANISH.SH.' : state.cname;
        return Response.json({ Status: 0, Answer: target ? [{ name, type: 5, data: target }] : [] });
      }
      expect(endpoint.hostname).toBe('api.cloudflare.com');
      if (endpoint.searchParams.has('hostname.exact')) return Response.json({ success: true, result: [] });
      if (init?.body) {
        const body = JSON.parse(String(init.body));
        expect(body.ssl.type).toBe('dv');
        state.methods.push(`${init.method} ${body.ssl.method}`);
        if (patchError && init.method === 'PATCH') {
          return Response.json({ success: false, errors: [{ message: 'DCV switch rejected' }] }, { status: 400 });
        }
        state.method = body.ssl.method;
        hostname = body.hostname ?? hostname;
      }
      return Response.json({
        success: true,
        result: {
          id: 'cf-test-host',
          hostname,
          status: state.cname && state.cname !== 'error' && state.cname !== 'other.example.com.' ? 'active' : 'pending',
          ownership_verification: { name: `_cf-custom-hostname.${hostname}`, value: 'ownership' },
          ssl: {
            method: state.method,
            type: 'dv',
            status: state.tlsActive ? 'active' : 'pending_validation',
            validation_records: [{ txt_name: `_acme-challenge.${hostname}`, txt_record: 'certificate' }],
          },
        },
      });
    }));
    return state;
  }

  it('rejects nested vanish.sh routes outside the owned namespace', async () => {
    const response = await call('https://vanish.sh/domains', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        hostname: 'portfolio.someone-else.vanish.sh',
        channel: 'client-preview',
      }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'invalid_hostname' });
  });

  it('rejects namespace claims that collide with an active site id', async () => {
    const response = await call('https://vanish.sh/domains/reservation', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ slug: 'site-one' }),
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'namespace_already_exists' });
  });

  it('maps an atomic parent-ownership failure to a stable conflict', async () => {
    seedReservation('studio');
    // The namespace is released after the route resolved its parent but before
    // the INSERT commits; trg_custom_domains_parent_ownership_insert rejects it.
    beforeStatementOnce('INSERT INTO custom_domains', () => {
      sqlite.prepare(`DELETE FROM domain_reservations WHERE hostname = 'studio.vanish.sh'`).run();
    });

    const response = await call('https://vanish.sh/domains', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        hostname: 'portfolio.studio.vanish.sh',
        channel: 'client-preview',
      }),
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'domain_parent_changed' });
  });

  it('maps a child inserted during namespace release to namespace_not_empty', async () => {
    seedReservation('studio');
    // A child route commits after the empty-namespace check but before the
    // DELETE; trg_domain_reservations_children_delete rejects the release.
    beforeStatementOnce('DELETE FROM domain_reservations', () => {
      seedChildRoute('portfolio.studio.vanish.sh', 'studio.vanish.sh', true);
    });

    const response = await call('https://vanish.sh/domains/reservation', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${apiKey}` },
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'namespace_not_empty' });
  });

  it('queues provider cleanup when deletion wins the provisioning race', async () => {
    // A concurrent DELETE marks the row as deleting right before the
    // provisioning result is committed.
    beforeStatementOnce('SET provider_hostname_id = ?, status = ?', () => {
      sqlite.prepare(`
        UPDATE custom_domains SET status = 'deleting' WHERE hostname = 'race.example.com'
      `).run();
    });

    const response = await call('https://vanish.sh/domains', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ hostname: 'race.example.com', channel: 'client-preview' }),
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'domain_creation_cancelled' });
    expect(getDomain('race.example.com')).toMatchObject({
      status: 'deleting',
      provider_hostname_id: 'cf-host-race.example.com',
    });
  });

  it('maps a child inserted during custom-domain removal to domain_not_empty', async () => {
    const created = await call('https://vanish.sh/domains', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        hostname: 'studio.example.com',
        channel: 'client-preview',
      }),
    });
    expect(created.status).toBe(201);
    // A child route commits after the empty-domain check but before the
    // deleting mark; trg_custom_domains_children_deleting rejects it.
    beforeStatementOnce("SET status = 'deleting'", () => {
      seedChildRoute('portfolio.studio.example.com', 'studio.example.com', false);
    });

    const response = await call('https://vanish.sh/domains/studio.example.com', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${apiKey}` },
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'domain_not_empty' });
  });

  it('allows common child labels (docs, app, blog, demo) under an owned custom domain and vanish namespace', async () => {
    const reserveRes = await call('https://vanish.sh/domains/reservation', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ slug: 'studio' }),
    });
    expect(reserveRes.status).toBe(201);

    const rootCustom = await call('https://vanish.sh/domains', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ hostname: 'studio.example.com', channel: 'client-preview' }),
    });
    expect(rootCustom.status).toBe(201);

    for (const label of ['docs', 'app', 'blog', 'demo']) {
      setChannel(`custom-${label}`, 'site-one');
      const customChild = await call('https://vanish.sh/domains', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          hostname: `${label}.studio.example.com`,
          channel: `custom-${label}`,
        }),
      });
      expect(customChild.status).toBe(201);
      expect(await customChild.json()).toMatchObject({
        hostname: `${label}.studio.example.com`,
        parentHostname: 'studio.example.com',
      });

      setChannel(`vanish-${label}`, 'site-two');
      const vanishChild = await call('https://vanish.sh/domains', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          hostname: `${label}.studio.vanish.sh`,
          channel: `vanish-${label}`,
        }),
      });
      expect(vanishChild.status).toBe(201);
      expect(await vanishChild.json()).toMatchObject({
        hostname: `${label}.studio.vanish.sh`,
        parentHostname: 'studio.vanish.sh',
      });
    }

    // Small reserved child set (e.g. api, www) is still rejected
    setChannel('blocked-child', 'site-one');
    const blockedVanish = await call('https://vanish.sh/domains', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ hostname: 'api.studio.vanish.sh', channel: 'blocked-child' }),
    });
    expect(blockedVanish.status).toBe(400);
    expect(await blockedVanish.json()).toMatchObject({ code: 'invalid_hostname' });

    const blockedCustom = await call('https://vanish.sh/domains', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ hostname: 'www.studio.example.com', channel: 'blocked-child' }),
    });
    expect(blockedCustom.status).toBe(400);
    expect(await blockedCustom.json()).toMatchObject({ code: 'invalid_hostname' });
  });

  async function call(url: string, init?: RequestInit): Promise<Response> {
    const pending: Promise<unknown>[] = [];
    const response = await worker.fetch(new Request(url, init), env, {
      waitUntil: (promise: Promise<unknown>) => pending.push(Promise.resolve(promise)),
      passThroughOnException: () => undefined,
    } as unknown as ExecutionContext);
    await Promise.all(pending);
    return response;
  }

  function seedSite(id: string, r2Key: string) {
    const now = new Date().toISOString();
    sqlite.prepare(`
      INSERT INTO sites (
        id, user_id, name, root_path, size_bytes, file_count, expected_file_count,
        expires_at, published_at, created_at
      ) VALUES (?, 'pro-user', ?, 'index.html', 12, 1, 1, ?, ?, ?)
    `).run(id, id, new Date(Date.now() + 3_600_000).toISOString(), now, now);
    sqlite.prepare(`
      INSERT INTO site_files (site_id, path, content_type, size_bytes, r2_key)
      VALUES (?, 'index.html', 'text/html', 12, ?)
    `).run(id, r2Key);
  }

  function setChannel(channel: string, siteId: string) {
    sqlite.prepare(`
      INSERT INTO site_channels (user_id, channel, site_id) VALUES ('pro-user', ?, ?)
      ON CONFLICT (user_id, channel) DO UPDATE SET site_id = excluded.site_id
    `).run(channel, siteId);
    // A direct database edit skips the app's cache invalidation.
    clearSiteCache();
  }

  function seedReservation(slug: string) {
    sqlite.prepare(`
      INSERT INTO domain_reservations (hostname, slug, user_id) VALUES (?, ?, 'pro-user')
    `).run(`${slug}.vanish.sh`, slug);
  }

  function seedChildRoute(hostname: string, parentHostname: string, managedDns: boolean) {
    sqlite.prepare(`
      INSERT INTO custom_domains (hostname, user_id, channel, parent_hostname, managed_dns, status)
      VALUES (?, 'pro-user', 'client-preview', ?, ?, 'active')
    `).run(hostname, parentHostname, managedDns ? 1 : 0);
  }

  function getDomain(hostname: string): CustomDomain | undefined {
    const row = sqlite.prepare('SELECT * FROM custom_domains WHERE hostname = ?').get(hostname);
    return row ? { ...row } as unknown as CustomDomain : undefined;
  }

  function countDomains(): number {
    const row = sqlite.prepare('SELECT COUNT(*) AS count FROM custom_domains').get() as { count: number };
    return Number(row.count);
  }

  /**
   * Runs `concurrentWrite` right before the first D1 statement whose SQL
   * contains `pattern` executes, simulating another request committing between
   * the route's preflight reads and its guarded write. The real schema
   * constraints and triggers decide the outcome.
   */
  function beforeStatementOnce(pattern: string, concurrentWrite: () => void) {
    const prepare = d1.prepare.bind(d1);
    let fired = false;
    d1.prepare = (sql: string) => {
      const statement = prepare(sql);
      if (fired || !sql.replace(/\s+/g, ' ').includes(pattern)) return statement;
      const run = statement.run.bind(statement);
      statement.run = (async () => {
        if (!fired) {
          fired = true;
          concurrentWrite();
        }
        return run();
      }) as typeof statement.run;
      return statement;
    };
  }
});
