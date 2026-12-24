import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearSiteCache } from '../src/lib/site-cache.js';
import worker from '../src/index.js';
import { hashApiKey } from '../src/lib/api-key.js';
import type { Env } from '../src/types.js';
import { createSqliteD1 } from './helpers/sqlite-d1.js';

const DAY = 86_400_000;
const API = 'https://vanish.sh';
const PRO = 'vnsh_durable_pro';
const OTHER = 'vnsh_durable_other';
const FREE = 'vnsh_durable_free';
const DEMO = { name: 'Demo', rootPath: 'index.html', fileCount: 1, totalBytes: 11 };

describe('durable demo public seams', () => {
  let env: Env;
  let sqlite: ReturnType<typeof createSqliteD1>['sqlite'];
  let now: number;

  beforeEach(async () => {
    // Fixtures reuse identifiers across tests; start each one with an empty site cache.
    clearSiteCache();
    const db = createSqliteD1();
    sqlite = db.sqlite;
    now = Date.parse(new Date().toISOString().slice(0, 10) + 'T12:00:00.000Z');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
    env = {
      DB: db.d1,
      BUCKET: new MemoryBucket() as unknown as R2Bucket,
      BASE_URL: API,
      SELF_HOSTED: 'false',
      DEFAULT_TIER: 'free',
      PRODUCT_EVENTS: 'true',
      CUSTOM_DOMAIN_FALLBACK_HOST: 'fallback.vanish.sh',
      ACCESS_SESSION_SECRET: 'durable-demo-test-secret-at-least-32-characters',
    };
    for (const [id, tier, key] of [['owner', 'pro', PRO], ['other', 'pro', OTHER], ['free', 'free', FREE]]) {
      sqlite.prepare('INSERT INTO users (id, github_username, tier, email) VALUES (?, ?, ?, ?)').run(id, id, tier, `${id}@example.test`);
      sqlite.prepare('INSERT INTO api_keys (key_hash, user_id) VALUES (?, ?)').run(await hashApiKey(key), id);
    }
  });

  afterEach(() => {
    sqlite.close();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('validates UTC date and retention bounds, then extends the same published URL', async () => {
    const outlet = await call('/sites', { method: 'POST', key: PRO, body: { ...DEMO, until: dateAfter(365) } });
    expect(outlet.status).toBe(403);
    expect(await outlet.json()).toMatchObject({ code: 'keep_until_exceeds_retention', error: expect.stringContaining(dateAfter(364)) });

    for (const until of ['2026-02-30', dateAfter(-1), 'never']) {
      const invalid = await call('/sites', { method: 'POST', key: PRO, body: { ...DEMO, until } });
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toMatchObject({ code: 'invalid_keep_until' });
    }

    const conflict = await call('/sites', { method: 'POST', key: PRO, body: { ...DEMO, until: dateAfter(10), days: 10 } });
    expect(conflict.status).toBe(400);
    expect(await conflict.json()).toMatchObject({ code: 'conflicting_retention' });

    const free = await call('/sites', { method: 'POST', key: FREE, body: { ...DEMO, until: dateAfter(3) } });
    expect(free.status).toBe(403);
    expect(await free.json()).toMatchObject({ code: 'keep_until_exceeds_retention', error: expect.stringContaining(dateAfter(1)) });

    const draft = await create({ until: dateAfter(20), slug: 'tender-demo' });
    expect(draft).toMatchObject({ expires: `${dateAfter(20)}T23:59:59.999Z`, settings: { keepUntil: dateAfter(20) } });
    await publish(draft);
    const extended = await call(`/sites/${draft.id}`, { method: 'PATCH', key: PRO, body: { until: dateAfter(364) } });
    expect(extended.status).toBe(200);
    expect(await extended.json()).toMatchObject({
      id: draft.id, url: draft.url,
      expires_at: `${dateAfter(364)}T23:59:59.999Z`, settings: { keepUntil: dateAfter(364) },
    });
    const rejected = await call(`/sites/${draft.id}`, { method: 'PATCH', key: PRO, body: { until: dateAfter(365) } });
    expect(rejected.status).toBe(403);
    expect(await (await call(draft.url)).text()).toBe('<h1>ok</h1>');

    const relative = await call(`/sites/${draft.id}`, { method: 'PATCH', key: PRO, body: { days: 90 } });
    expect(relative.status).toBe(200);
    const relativeResult = await relative.json() as { expires_at: string; settings: { keepUntil: string } };
    expect(relativeResult.settings.keepUntil).toBe(relativeResult.expires_at);
    const throwaway = await create();
    const unchanged = await call(`/sites/${throwaway.id}`, { method: 'PATCH', key: PRO, body: { days: 90 } });
    expect(await unchanged.json()).toMatchObject({ settings: { keepUntil: null } });
  });

  it('allows unlimited organizations to set a distant date and later remove expiry', async () => {
    sqlite.prepare("UPDATE orgs SET plan = 'unlimited' WHERE id = 'porg_owner'").run();
    const draft = await create({ until: dateAfter(1000) });
    expect(draft.expires).toBe(`${dateAfter(1000)}T23:59:59.999Z`);
    await publish(draft);
    const extended = await call(`/sites/${draft.id}`, { method: 'PATCH', key: PRO, body: { until: 'never' } });
    expect(extended.status).toBe(200);
    expect(await extended.json()).toMatchObject({ expires_at: null, url: draft.url, settings: { keepUntil: 'never' } });
    expect(await (await call(`/sites/${draft.id}/health`)).json()).toMatchObject({ expiresAt: null, daysLeft: null });

    const withoutExpiry = await create({ until: 'never' });
    expect(withoutExpiry).toMatchObject({ expires: null, settings: { keepUntil: 'never' } });
  });

  it('keeps the site live at 23:59:59 UTC on the deadline and expires it at the next midnight', async () => {
    const draft = await create({ until: dateAfter(1) });
    await publish(draft);
    vi.setSystemTime(Date.parse(draft.expires) - 999);
    expect((await call(draft.url)).status).toBe(200);
    vi.setSystemTime(Date.parse(draft.expires) + 1);
    const health = await call(`/sites/${draft.id}/health`);
    expect(health.status).toBe(410);
    expect(await health.json()).toMatchObject({ status: 'expired' });
    expect((await call(draft.url)).status).toBe(410);
  });

  it('applies a replacement date atomically and filters the expiring list before pagination', async () => {
    expect(await (await call('/sites?expiring=30', { key: PRO })).json()).toMatchObject({ sites: [] });
    const soon = await create({ until: dateAfter(3) });
    await publish(soon);
    const later = await create({ until: dateAfter(90) });
    await publish(later);
    const expired = await create();
    await publish(expired);
    sqlite.prepare("UPDATE sites SET expires_at = datetime('now','-1 day') WHERE id = ?").run(expired.id);
    await create({ until: dateAfter(2) }); // Drafts aren't public yet.
    const list = await call('/sites?expiring=30&active=false&limit=1', { key: PRO });
    expect(await list.json()).toMatchObject({ sites: [{ id: soon.id }] });
    expect((await call('/sites?expiring=1.5', { key: PRO })).status).toBe(400);

    const replacement = await call(`/sites/${soon.id}/replacements`, {
      method: 'POST', key: PRO, body: { ...DEMO, until: dateAfter(100) },
    });
    expect(replacement.status).toBe(201);
    const draft = await replacement.json() as Draft;
    await upload(draft, PRO);
    const publishReplacement = await call(`/sites/${soon.id}/replacements/${draft.id}/publish`, {
      method: 'POST', key: PRO, headers: { 'X-Site-Token': draft.token }, body: { until: dateAfter(100) },
    });
    expect(publishReplacement.status).toBe(200);
    expect(await publishReplacement.json()).toMatchObject({
      url: soon.url, expires: `${dateAfter(100)}T23:59:59.999Z`, settings: { keepUntil: dateAfter(100) },
    });
    expect(await (await call('/sites?expiring=30', { key: PRO })).json()).toMatchObject({ sites: [] });
  });

  it('keeps the enforced expiry and settings date together across API writes', async () => {
    const site = await create({ until: dateAfter(10) });
    await upload(site, PRO);
    const published = await call(`/sites/${site.id}/publish`, {
      method: 'POST', key: PRO, headers: { 'X-Site-Token': site.token },
      body: { settings: { keepUntil: dateAfter(30) } },
    });
    expect(await published.json()).toMatchObject({
      expires: `${dateAfter(30)}T23:59:59.999Z`, settings: { keepUntil: dateAfter(30) },
    });

    const patched = await call(`/sites/${site.id}/settings`, {
      method: 'PATCH', key: PRO, body: { keepUntil: `${dateAfter(60)}T12:00:00Z` },
    });
    expect(patched.status).toBe(200);
    const info = await call(`/sites/${site.id}`, { key: PRO });
    expect(await info.json()).toMatchObject({
      expires_at: `${dateAfter(60)}T12:00:00.000Z`, settings: { keepUntil: `${dateAfter(60)}T12:00:00Z` },
    });
  });

  it('preserves an acknowledged extension when a content-only replacement writes afterward', async () => {
    const site = await create({ until: dateAfter(10) });
    await publish(site);
    const replacement = await call(`/sites/${site.id}/replacements`, { method: 'POST', key: PRO, body: DEMO });
    const draft = await replacement.json() as Draft;
    await upload(draft, PRO);

    const batch = env.DB.batch.bind(env.DB);
    const spy = vi.spyOn(env.DB, 'batch').mockImplementationOnce(async statements => {
      const extended = await call(`/sites/${site.id}`, { method: 'PATCH', key: PRO, body: { until: dateAfter(50) } });
      expect(extended.status).toBe(200);
      return batch(statements);
    });
    try {
      const published = await call(`/sites/${site.id}/replacements/${draft.id}/publish`, {
        method: 'POST', key: PRO, headers: { 'X-Site-Token': draft.token }, body: {},
      });
      expect(published.status).toBe(200);
      expect(await published.json()).toMatchObject({
        expires: `${dateAfter(50)}T23:59:59.999Z`, settings: { keepUntil: dateAfter(50) },
      });
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('reports each health state on Vanish, custom hosts, and the public API without recording a visit', async () => {
    const draft = await create({ until: dateAfter(10), slug: 'state-demo', channel: 'tender' });
    const customUrl = 'https://demos.example.com/';
    sqlite.prepare(`
      INSERT INTO custom_domains (hostname, user_id, channel, status) VALUES ('demos.example.com','owner','tender','active')
    `).run(); // Represents an already provisioned hostname.
    const probes = [
      [`/sites/${draft.id}/health`, draft.url],
      [new URL('.vanish/health', draft.url).href, draft.url],
      [new URL('.vanish/health', customUrl).href, customUrl],
    ];

    async function check(status: string, http: number, expiresAt = draft.expires, daysLeft = 11) {
      for (const [path, url] of probes) {
        const response = await call(path, { headers: { Origin: 'https://checker.example.com' } });
        expect(response.status, path).toBe(http);
        expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
        expect(response.headers.get('Cache-Control')).toBe('public, max-age=60');
        expect(await response.json()).toEqual({ ok: http === 200, status, url, expiresAt, daysLeft });
      }
    }

    const unknown = await call('/sites/unknown/health');
    expect(unknown.status).toBe(404);
    const unknownBody = await unknown.json();
    for (const [path] of probes) {
      const unpublished = await call(path);
      expect(unpublished.status).toBe(404);
      expect(unpublished.headers.get('Cache-Control')).toBe('no-store');
      expect(await unpublished.json()).toEqual(unknownBody);
    }
    await publish(draft);
    await check('live', 200);
    const access = await call(`/sites/${draft.id}/access`, {
      method: 'PATCH', key: PRO, body: { mode: 'password', password: 'client-secret' },
    });
    expect(access.status).toBe(200);
    await check('protected', 200);
    for (const url of [draft.url, customUrl]) {
      const gate = await call(url);
      expect(gate.status).toBe(401);
      expect(gate.headers.get('X-Vanish-Access')).toBe('required');
    }
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM events WHERE name = 'site_first_served'").get()).toEqual({ n: 0 });
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM site_visits').get()).toEqual({ n: 0 });

    const expired = new Date(now - DAY).toISOString();
    sqlite.prepare('UPDATE sites SET expires_at = ? WHERE id = ?').run(expired, draft.id);
    await check('expired', 410, expired, 0);
    expect((await call(`/sites/${draft.id}`, { method: 'DELETE', key: PRO })).status).toBe(200);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM site_channels WHERE site_id = ?').get(draft.id)).toEqual({ n: 0 });
    await check('deleted', 410, expired, 0);
    expect((await call('/sites/unknown/health')).status).toBe(404);

    const keyHash = await hashApiKey(OTHER);
    const keyBefore = sqlite.prepare('SELECT last_used_at FROM api_keys WHERE key_hash = ?').get(keyHash);
    expect((await call(probes[0][0], { key: OTHER })).status).toBe(410);
    expect(sqlite.prepare('SELECT last_used_at FROM api_keys WHERE key_hash = ?').get(keyHash)).toEqual(keyBefore);

    const headers = { 'CF-Connecting-IP': '203.0.113.9' };
    for (let i = 0; i < 120; i++) expect((await call(probes[0][0], { headers })).status).toBe(410);
    const limited = await call(probes[0][0], { headers });
    expect(limited.status).toBe(429);
    expect(await limited.json()).toMatchObject({ code: 'rate_limit_exceeded' });
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM rate_limits WHERE action = 'site-health'").get()).toEqual({ n: 0 });
  });

  it('groups both thresholds for durable sites and warns again after extension', async () => {
    const paid = await create({ until: dateAfter(13) });
    await publish(paid);
    const vanity = await create({ slug: 'calm-canyon-a1' });
    const channel = await create({ channel: 'tender' });
    const throwaway = await create();
    for (const draft of [vanity, channel, throwaway]) await publish(draft);
    const soon = new Date(Date.parse(paid.expires) - 12 * DAY).toISOString();
    sqlite.prepare('UPDATE sites SET expires_at = ? WHERE id IN (?, ?)').run(paid.expires, vanity.id, throwaway.id);
    sqlite.prepare('UPDATE sites SET expires_at = ? WHERE id = ?').run(soon, channel.id);
    sqlite.prepare(`
      INSERT INTO custom_domains (hostname, user_id, channel, status) VALUES ('demos.example.com','owner','tender','active')
    `).run();

    for (const key of [null, FREE, OTHER]) {
      const draft = await create({ channel: key ? 'separate' : undefined }, key);
      await publish(draft, key);
      sqlite.prepare('UPDATE sites SET expires_at = ? WHERE id = ?').run(paid.expires, draft.id);
    }
    sqlite.prepare("UPDATE users SET email = NULL WHERE id = 'other'").run();

    const warningAt = Date.parse(paid.expires) - 14 * DAY;
    const send = vi.fn(async (_url: string, _init: RequestInit) => new Response('{"id":"warning"}'));
    vi.stubGlobal('fetch', send);
    await scheduled(warningAt);
    expect(send).not.toHaveBeenCalled();

    configureResend();
    await scheduled(warningAt);
    expect(send).toHaveBeenCalledTimes(1);
    const [url, firstRequest] = send.mock.calls[0];
    expect(url).toBe('https://api.resend.com/emails');
    const first = JSON.parse(String(firstRequest.body));
    expect(first.to).toEqual(['owner@example.test']);
    expect(first.text).toContain('URL | Expiry (UTC) | Days left | Extend command');
    expect(first.text).toContain(`${paid.url} | ${paid.expires} | 14 | vanish sites extend ${paid.id} --until `);
    expect(first.text).toContain(vanity.url);
    expect(first.text).toContain(`https://demos.example.com/ | ${soon}`);
    expect(first.text).not.toContain(throwaway.url);

    const extended = await call(`/sites/${paid.id}`, { method: 'PATCH', key: PRO, body: { until: dateAfter(113) } });
    expect(extended.status).toBe(200);
    const nextExpiry = `${dateAfter(113)}T23:59:59.999Z`;
    const nextWarning = Date.parse(nextExpiry) - 14 * DAY;
    vi.setSystemTime(nextWarning);
    await scheduled(nextWarning);
    await scheduled(nextWarning);
    expect(send).toHaveBeenCalledTimes(2);
    const newRequest = send.mock.calls[1][1];
    expect(String(newRequest.body)).toContain(nextExpiry);
    const key = new Headers(newRequest.headers).get('Idempotency-Key');
    expect(key).toContain(nextExpiry);
    expect(key).not.toBe(new Headers(firstRequest.headers).get('Idempotency-Key'));
    expect(sqlite.prepare("SELECT id FROM events WHERE site_id = ? AND name = 'site_expiry_warning_sent' ORDER BY id").all(paid.id))
      .toEqual([paid.expires, nextExpiry].sort().map(expiry => ({ id: `site_expiry_warning_14d:${paid.id}:${expiry}` })));
  });

  it('groups mail per paid org for its distinct owners and admins and enforces member access', async () => {
    sqlite.exec(`
      INSERT INTO users (id, github_username, tier, email) VALUES
        ('duplicate-admin', 'duplicate-admin', 'free', ' Other@Example.Test '),
        ('outsider', 'outsider', 'pro', 'outsider@example.test');
      INSERT INTO orgs (id, slug, name, plan) VALUES
        ('team', 'demo-team', 'Demo team', 'pro'),
        ('second-team', 'second-demo-team', 'Second team', 'pro');
      INSERT INTO org_members (org_id, user_id, role) VALUES
        ('team', 'other', 'owner'), ('team', 'owner', 'admin'),
        ('team', 'duplicate-admin', 'admin'), ('team', 'free', 'member'),
        ('second-team', 'other', 'owner'), ('second-team', 'owner', 'admin');
    `);
    const memberKey = 'vnsh_durable_team_member';
    const adminKey = 'vnsh_durable_team_admin';
    const secondTeamKey = 'vnsh_durable_second_team';
    const outsiderKey = 'vnsh_durable_outsider';
    for (const [key, user, org] of [
      [memberKey, 'free', 'team'], [adminKey, 'owner', 'team'],
      [secondTeamKey, 'other', 'second-team'], [outsiderKey, 'outsider', 'porg_outsider'],
    ]) {
      sqlite.prepare('INSERT INTO api_keys (key_hash, user_id, org_id) VALUES (?, ?, ?)').run(await hashApiKey(key), user, org);
    }

    const teamSite = await create({ slug: 'team-demo', until: dateAfter(13) }, memberKey);
    const anotherDemo = await create({ slug: 'another-team-demo', until: dateAfter(13) }, adminKey);
    const secondTeamSite = await create({ slug: 'separate-org-demo', until: dateAfter(13) }, secondTeamKey);
    await publish(teamSite, memberKey);
    await publish(anotherDemo, adminKey);
    await publish(secondTeamSite, secondTeamKey);

    const extend = (key: string) => call(`/sites/${teamSite.id}`, { method: 'PATCH', key, body: { until: dateAfter(13) } });
    expect((await extend(adminKey)).status).toBe(200);
    expect((await extend(outsiderKey)).status).toBe(404);
    for (const key of [memberKey, adminKey]) {
      const result = await (await call('/sites?expiring=30', { key })).json() as { sites: Draft[] };
      expect(result.sites.map(site => site.id).sort()).toEqual([teamSite.id, anotherDemo.id].sort());
    }
    expect(await (await call('/sites?expiring=30', { key: outsiderKey })).json()).toMatchObject({ sites: [] });

    configureResend();
    const send = vi.fn(async (_url: string, _init: RequestInit) => new Response('{"id":"warning"}'))
      .mockImplementationOnce(async (_url, request) => {
        const first = JSON.parse(String(request.body)) as { text: string };
        const waitingOrg = first.text.includes(teamSite.url) ? 'second-team' : 'team';
        sqlite.prepare("UPDATE org_members SET role = 'member' WHERE org_id = ? AND user_id = 'owner'").run(waitingOrg);
        return new Response('{"id":"warning"}');
      });
    vi.stubGlobal('fetch', send);
    const warningAt = Date.parse(teamSite.expires) - 14 * DAY;
    await scheduled(warningAt);
    await scheduled(warningAt);
    expect(send).toHaveBeenCalledTimes(2);
    const messages = send.mock.calls.map(([, request]) => JSON.parse(String(request.body)));
    expect(messages.map(message => message.to)).toEqual([
      ['other@example.test', 'owner@example.test'],
      ['other@example.test'],
    ]);
    const teamMessage = messages.find(message => message.text.includes(teamSite.url));
    expect(teamMessage?.text).toContain(anotherDemo.url);
    expect(teamMessage?.text).not.toContain(secondTeamSite.url);
    expect(messages.find(message => message !== teamMessage)?.text).toContain(secondTeamSite.url);

    expect((await call(`/sites/${teamSite.id}`, { method: 'DELETE', key: outsiderKey })).status).toBe(404);
    expect((await call(`/sites/${teamSite.id}`, { method: 'DELETE', key: adminKey })).status).toBe(200);
    const unrelated = await call('/sites', { method: 'POST', key: outsiderKey, body: { ...DEMO, slug: 'team-demo' } });
    expect(unrelated.status).toBe(409);
    expect(await unrelated.json()).toMatchObject({ code: 'slug_tombstoned' });
    expect((await create({ slug: 'team-demo' }, adminKey)).url).toBe(teamSite.url);
  });

  it('catches missed thresholds and includes already-warned sites in the next daily digest', async () => {
    const first = await create({ until: dateAfter(11) });
    const later = await create({ until: dateAfter(13) });
    await publish(first);
    await publish(later);
    configureResend();
    const send = vi.fn(async (_url: string, _init: RequestInit) => new Response('{"id":"warning"}'));
    vi.stubGlobal('fetch', send);
    const firstRun = Date.parse(dateAfter(0) + 'T04:00:00Z');

    await scheduled(firstRun);
    expect(send).toHaveBeenCalledTimes(1);
    expect(String(send.mock.calls[0][1].body)).toContain(first.url);
    expect(String(send.mock.calls[0][1].body)).toContain(later.url);
    await scheduled(firstRun + 3_600_000);
    expect(send).toHaveBeenCalledTimes(1);

    await scheduled(Date.parse(first.expires) - DAY);
    expect(send).toHaveBeenCalledTimes(2);
    const second = String(send.mock.calls[1][1].body);
    expect(second).toContain(`${first.url} | ${first.expires} | 1`);
    expect(second).toContain(`${later.url} | ${later.expires} | 3`);
  });

  it('keeps an explicit-date demo eligible for its next digest after a relative extension', async () => {
    const site = await create({ until: dateAfter(13) });
    await publish(site);
    configureResend();
    const send = vi.fn(async (_url: string, _init: RequestInit) => new Response('{"id":"warning"}'));
    vi.stubGlobal('fetch', send);

    await scheduled(Date.parse(site.expires) - 14 * DAY);
    expect(send).toHaveBeenCalledTimes(1);
    const response = await call(`/sites/${site.id}`, { method: 'PATCH', key: PRO, body: { days: 100 } });
    expect(response.status).toBe(200);
    const extended = await response.json() as { expires_at: string; settings: { keepUntil: string } };
    expect(extended.settings.keepUntil).toBe(extended.expires_at);
    await scheduled(Date.parse(extended.expires_at) - 14 * DAY);
    expect(send).toHaveBeenCalledTimes(2);
    expect(String(send.mock.calls[1][1].body)).toContain(`vanish sites extend ${site.id} --until `);
  });

  it('sends 30 daily digests in a 30-day simulation of 40 staggered demos at one organization', async () => {
    const start = Date.parse(dateAfter(0) + 'T00:00:00Z');
    const insert = sqlite.prepare(`
      INSERT INTO sites (id, user_id, name, root_path, slug, published_at, expires_at)
      VALUES (?, 'owner', 'Demo', 'index.html', ?, datetime('now'), ?)
    `);
    for (let i = 1; i <= 40; i++) {
      const id = `staggered-${i}`;
      insert.run(id, id, new Date(start + (i + 0.5) * DAY).toISOString());
    }
    configureResend();
    const send = vi.fn(async (_url: string, _init: RequestInit) => new Response('{"id":"warning"}'));
    vi.stubGlobal('fetch', send);
    for (let day = 0; day < 30; day++) {
      const midnight = start + day * DAY;
      for (let hour = 0; hour < 24; hour++) await scheduled(midnight + hour * 3_600_000);
      expect(send).toHaveBeenCalledTimes(day + 1);
    }
    console.log(`Daily digest simulation: ${send.mock.calls.length} emails over 30 UTC days for 40 staggered demos in one organization`);
  });

  it('delivers to more than 50 distinct org administrators across runs without duplicating recipients', async () => {
    const site = await create({ slug: 'large-team', until: dateAfter(13) });
    await publish(site);
    for (let i = 0; i < 51; i++) {
      const id = `admin-${String(i).padStart(2, '0')}`;
      sqlite.prepare('INSERT INTO users (id, email) VALUES (?, ?)').run(id, `${id}@example.test`);
      sqlite.prepare("INSERT INTO org_members (org_id, user_id, role) VALUES ('porg_owner', ?, 'admin')").run(id);
    }
    configureResend();
    const send = vi.fn(async (_url: string, _init: RequestInit) => new Response('{"id":"warning"}'));
    vi.stubGlobal('fetch', send);

    const warningAt = Date.parse(site.expires) - 14 * DAY;
    await scheduled(warningAt);
    expect(send).toHaveBeenCalledTimes(1);
    sqlite.prepare("UPDATE org_members SET role = 'member' WHERE org_id = 'porg_owner' AND user_id = 'admin-50'").run();
    await scheduled(warningAt + 3_600_000);
    expect(send).toHaveBeenCalledTimes(2);
    await scheduled(warningAt + 7_200_000);
    expect(send).toHaveBeenCalledTimes(2);
    const recipientGroups = send.mock.calls.map(([, request]) => JSON.parse(String(request.body)).to as string[]);
    expect(recipientGroups.map(group => group.length)).toEqual([50, 1]);
    expect(recipientGroups[1]).toEqual(['owner@example.test']);
    expect(new Set(recipientGroups.flat()).size).toBe(51);
  });

  it('caps organization emails at 50 and drains queued warnings outside the original window', async () => {
    const expiry = new Date(now + 14 * DAY).toISOString();
    for (let i = 0; i < 52; i++) {
      const id = `bulk-${String(i).padStart(2, '0')}`;
      sqlite.prepare('INSERT INTO users (id, github_username, tier, email) VALUES (?, ?, ?, ?)').run(id, id, 'pro', `${id}@example.test`);
      sqlite.prepare(`
        INSERT INTO sites (id, user_id, name, root_path, slug, published_at, expires_at)
        VALUES (?, ?, 'Demo', 'index.html', ?, datetime('now'), ?)
      `).run(id, id, i === 51 ? 'amber-atlas-z9' : id, expiry);
    }
    sqlite.prepare("INSERT INTO site_settings (site_id, keep_until) VALUES ('bulk-51', ?)").run(expiry);
    configureResend();
    const send = vi.fn(async (_url: string, _init: RequestInit) => new Response('{"id":"warning"}'));
    vi.stubGlobal('fetch', send);
    let elapsed = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => elapsed += 600);
    try {
      await scheduled(now + 23.5 * 3_600_000);
      expect(send).toHaveBeenCalledTimes(50);
      sqlite.prepare("UPDATE site_settings SET keep_until = NULL WHERE site_id = 'bulk-51'").run();
      await scheduled(now + 24.5 * 3_600_000);
      expect(send).toHaveBeenCalledTimes(51);
      const recipients = new Set(send.mock.calls.map(([, request]) => JSON.parse(String(request.body)).to[0]));
      expect(recipients.size).toBe(51);
      expect(recipients.has('bulk-51@example.test')).toBe(false);
    } finally {
      clock.mockRestore();
    }
  });

  it('finishes cleanup before blocked Resend and retries after abort with the same key', async () => {
    const site = await create({ until: dateAfter(13) });
    const old = await create();
    await publish(site);
    await publish(old);
    sqlite.prepare("UPDATE sites SET expires_at = datetime('now','-1 day') WHERE id = ?").run(old.id);
    configureResend();
    const oldObject = sqlite.prepare('SELECT r2_key FROM site_files WHERE site_id = ?').get(old.id) as { r2_key: string };
    const controller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    let fetchStarted!: () => void;
    const started = new Promise<void>(resolve => { fetchStarted = resolve; });
    const send = vi.fn(async (_url: string, _init: RequestInit) => new Response('{"id":"success"}'))
      .mockImplementationOnce(async (_url, init) => new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
        fetchStarted();
      }));
    vi.stubGlobal('fetch', send);
    const warningAt = Date.parse(site.expires) - 14 * DAY;
    const run = scheduled(warningAt);
    try {
      await started;
      expect(timeout).toHaveBeenCalledWith(10_000);
      expect(sqlite.prepare('SELECT deleted_at FROM sites WHERE id = ?').get(old.id)).toEqual({ deleted_at: expect.any(String) });
      expect(sqlite.prepare('SELECT COUNT(*) AS n FROM site_files WHERE site_id = ?').get(old.id)).toEqual({ n: 0 });
      expect(await env.BUCKET.get(oldObject.r2_key)).toBeNull();
    } finally {
      controller.abort();
      timeout.mockRestore();
      await run;
    }
    await scheduled(warningAt);
    expect(send).toHaveBeenCalledTimes(1);
    expect(sqlite.prepare(`
      SELECT json_extract(properties, '$.retryAfter') AS retry_after
      FROM events WHERE site_id = ? AND name = 'site_expiry_warning_queued'
    `).get(site.id)).toEqual({
      retry_after: new Date(warningAt + 10 * 60_000).toISOString().slice(0, 19).replace('T', ' '),
    });
    await scheduled(warningAt + 9 * 60_000);
    expect(send).toHaveBeenCalledTimes(1);
    const renamed = await call(`/sites/${site.id}`, { method: 'PATCH', key: PRO, body: { slug: 'renamed-after-warning' } });
    expect(renamed.status).toBe(200);
    env.ACCESS_EMAIL_FROM = 'Vanish <another-sender@vanish.sh>';
    await scheduled(warningAt + 11 * 60_000);
    await scheduled(warningAt + 12 * 60_000);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][1].body).toBe(send.mock.calls[0][1].body);
    const [original, retry] = send.mock.calls.map(([, request]) => new Headers(request.headers).get('Idempotency-Key'));
    expect(original).toContain(site.expires);
    expect(retry).toBe(original);
  });

  function configureResend() {
    env.RESEND_API_KEY = 'test-resend-key';
    env.ACCESS_EMAIL_FROM = 'Vanish <access@vanish.sh>';
  }

  it.each(['/sites', '/collections', '/domains/reservation'])(
    'rejects an out-of-org slug claim on %s if the site is retired after preflight',
    async path => {
      const batch = env.DB.batch.bind(env.DB);
      const spy = vi.spyOn(env.DB, 'batch').mockImplementationOnce(async statements => {
        sqlite.prepare(`
          INSERT INTO sites (id, user_id, slug, name, root_path, published_at, deleted_at)
          VALUES ('late-tombstone', 'owner', 'concurrent-retirement', 'Retired', 'index.html', datetime('now'), datetime('now'))
        `).run();
        return batch(statements);
      });
      try {
        const attempt = await call(path, {
          method: 'POST', key: OTHER,
          body: path === '/sites' ? { ...DEMO, slug: 'concurrent-retirement', channel: 'takeover' }
            : path === '/collections' ? { slug: 'concurrent-retirement', title: 'Takeover' }
              : { slug: 'concurrent-retirement' },
        });
        expect(attempt.status).toBe(409);
        expect(await attempt.json()).toMatchObject({ code: path === '/collections' ? 'slug_already_taken' : 'slug_tombstoned' });
        expect(sqlite.prepare("SELECT COUNT(*) AS n FROM site_channels WHERE channel = 'takeover'").get()).toEqual({ n: 0 });
        expect(sqlite.prepare("SELECT COUNT(*) AS n FROM collections WHERE slug = 'concurrent-retirement'").get()).toEqual({ n: 0 });
        expect(sqlite.prepare("SELECT COUNT(*) AS n FROM domain_reservations WHERE slug = 'concurrent-retirement'").get()).toEqual({ n: 0 });
      } finally {
        spy.mockRestore();
      }
    },
  );

  it.each(['site', 'collection'])('reserves retired %s slugs across all claim paths for their owning org', async resource => {
    const slug = `retired-${resource}-shared`;
    if (resource === 'site') {
      const original = await create({ slug });
      await publish(original);
      expect((await call(`/sites/${original.id}`, { method: 'DELETE', key: PRO })).status).toBe(200);
    } else {
      const original = await call('/collections', { method: 'POST', key: PRO, body: { slug, title: 'Original' } });
      expect(original.status).toBe(201);
      const { id } = await original.json() as { id: string };
      expect((await call(`/collections/${id}`, { method: 'DELETE', key: PRO })).status).toBe(200);
    }

    for (const path of ['/sites', '/collections', '/domains/reservation']) {
      const body = path === '/sites' ? { ...DEMO, slug }
        : path === '/collections' ? { slug, title: 'Other org' } : { slug };
      const denied = await call(path, { method: 'POST', key: OTHER, body });
      expect(denied.status, path).toBe(409);
    }

    const ownReservation = await call('/domains/reservation', { method: 'POST', key: PRO, body: { slug } });
    expect(ownReservation.status).toBe(201);
    expect((await call('/domains/reservation', { method: 'DELETE', key: PRO })).status).toBe(200);
    const reclaimPath = resource === 'site' ? '/collections' : '/sites';
    const reclaimed = await call(reclaimPath, {
      method: 'POST', key: PRO, body: resource === 'site' ? { slug, title: 'Reclaimed' } : { ...DEMO, slug },
    });
    expect(reclaimed.status).toBe(201);
  });

  it('allows another org to claim a collection tombstone after 30 days', async () => {
    sqlite.prepare(`
      INSERT INTO collections (id, user_id, org_id, slug, title, deleted_at)
      VALUES ('aged-collection', 'owner', 'porg_owner', 'aged-collection', 'Retired', datetime('now', '-30 days'))
    `).run();
    expect((await create({ slug: 'aged-collection' }, OTHER)).slug).toBe('aged-collection');
  });

  it.each(['explicit deletion', 'expiry cleanup'])('preserves retired health across a draft after %s', async mode => {
    const published = await create({ slug: 'retired-health', channel: 'retired-health' });
    await publish(published);
    sqlite.prepare(`
      INSERT INTO custom_domains (hostname, user_id, channel, status)
      VALUES ('retired.example.com', 'owner', 'retired-health', 'active')
    `).run();
    if (mode === 'expiry cleanup') {
      sqlite.prepare("UPDATE sites SET expires_at = datetime('now', '-1 day') WHERE id = ?").run(published.id);
      await scheduled(now);
    } else {
      expect((await call(`/sites/${published.id}`, { method: 'DELETE', key: PRO })).status).toBe(200);
    }
    const probes = [
      new URL('.vanish/health', published.url).href,
      'https://retired.example.com/.vanish/health',
      '/sites/retired-health/health',
    ];
    const previous = await Promise.all(probes.map(async probe => {
      const response = await call(probe);
      expect(response.status).toBe(410);
      return response.json();
    }));

    const unpublished = await create({ slug: 'retired-health', channel: 'retired-health' });
    for (const [index, probe] of probes.entries()) {
      const after = await call(probe);
      expect(after.status).toBe(410);
      expect(await after.json()).toEqual(previous[index]);
    }
    const byDraftId = await call(`/sites/${unpublished.id}/health`);
    expect(byDraftId.status).toBe(404);
    expect(await byDraftId.json()).toEqual(await (await call('/sites/unknown/health')).json());
  });

  it.each(['active', 'retired', 'reservation'])('rolls back the replacement batch when a competing %s slug claim appears', async claim => {
    const target = await create({ slug: 'replacement-target' });
    await publish(target);
    const response = await call(`/sites/${target.id}/replacements`, { method: 'POST', key: PRO, body: DEMO });
    const draft = await response.json() as Draft;
    await upload(draft, PRO, '<h1>new</h1>');

    const versions = () => sqlite.prepare('SELECT * FROM site_versions WHERE site_id IN (?, ?)').all(target.id, draft.id);
    const files = () => sqlite.prepare('SELECT * FROM site_files WHERE site_id IN (?, ?) ORDER BY site_id, path')
      .all(target.id, draft.id);
    const beforeVersions = versions();
    const beforeFiles = files();
    expect(beforeVersions).toHaveLength(1);

    const batch = env.DB.batch.bind(env.DB);
    const spy = vi.spyOn(env.DB, 'batch').mockImplementationOnce(async statements => {
      if (claim === 'reservation') {
        sqlite.prepare(`
          INSERT INTO domain_reservations (hostname, slug, user_id, org_id)
          VALUES ('replacement-contested.vanish.sh', 'replacement-contested', 'other', 'porg_other')
        `).run();
      } else {
        sqlite.prepare(`
          INSERT INTO sites (id, user_id, slug, name, root_path, published_at, deleted_at)
          VALUES ('concurrent-claim', 'other', 'replacement-contested', 'Competing site', 'index.html', datetime('now'), ?)
        `).run(claim === 'retired' ? new Date().toISOString() : null);
      }
      return batch(statements);
    });
    try {
      const rejected = await call(`/sites/${target.id}/replacements/${draft.id}/publish`, {
        method: 'POST', key: PRO, headers: { 'X-Site-Token': draft.token },
        body: {
          slug: 'replacement-contested', access: { mode: 'password', password: 'fixture-password' },
          until: dateAfter(14),
        },
      });
      expect(rejected.status).toBe(409);
      expect(await rejected.json()).toMatchObject({ code: claim === 'retired' ? 'slug_tombstoned' : 'slug_already_taken' });
      expect(await (await call(target.url)).text()).toBe('<h1>ok</h1>');
      expect(versions()).toEqual(beforeVersions);
      expect(files()).toEqual(beforeFiles);
      expect(sqlite.prepare('SELECT deleted_at, upload_token FROM sites WHERE id = ?').get(draft.id))
        .toEqual({ deleted_at: null, upload_token: draft.token });
    } finally {
      spy.mockRestore();
    }
  });

  it('lets the same user move a retired personal slug to their team', async () => {
    const original = await create({ slug: 'personal-move' });
    await publish(original);
    expect((await call(`/sites/${original.id}`, { method: 'DELETE', key: PRO })).status).toBe(200);
    sqlite.exec(`
      INSERT INTO orgs (id, slug, name, plan) VALUES ('move-org', 'move-org', 'Move team', 'pro');
      INSERT INTO org_members (org_id, user_id, role) VALUES ('move-org','owner','owner'), ('move-org','other','admin');
    `);
    const myTeamKey = 'vnsh_move_owner';
    const otherTeamKey = 'vnsh_move_other';
    const serviceKey = 'vnsh_move_service';
    sqlite.prepare(`
      INSERT INTO api_keys (key_hash, user_id, org_id, kind) VALUES
        (?, 'owner', 'move-org', 'personal'), (?, 'other', 'move-org', 'personal'), (?, 'owner', 'move-org', 'service')
    `).run(await hashApiKey(myTeamKey), await hashApiKey(otherTeamKey), await hashApiKey(serviceKey));
    for (const key of [otherTeamKey, serviceKey]) {
      const denied = await call('/sites', { method: 'POST', key, body: { ...DEMO, slug: 'personal-move' } });
      expect(denied.status).toBe(409);
      expect(await denied.json()).toMatchObject({ code: 'slug_tombstoned' });
    }
    expect((await create({ slug: 'personal-move' }, myTeamKey)).url).toBe(original.url);
  });

  it('provisions a team child hostname after the owner reclaims their personal slug as its namespace', async () => {
    const original = await create({ slug: 'move-namespace' });
    await publish(original);
    expect((await call(`/sites/${original.id}`, { method: 'DELETE', key: PRO })).status).toBe(200);
    sqlite.exec(`
      INSERT INTO orgs (id, slug, name, plan) VALUES ('move-team', 'move-team', 'Move team', 'pro');
      INSERT INTO org_members (org_id, user_id, role) VALUES ('move-team', 'owner', 'owner');
    `);
    const personalKey = 'vnsh_namespace_personal';
    const serviceKey = 'vnsh_namespace_service';
    sqlite.prepare(`
      INSERT INTO api_keys (key_hash, user_id, org_id, kind) VALUES
        (?, 'owner', 'move-team', 'personal'), (?, 'owner', 'move-team', 'service')
    `).run(await hashApiKey(personalKey), await hashApiKey(serviceKey));
    expect((await call('/domains/reservation', {
      method: 'POST', key: personalKey, body: { slug: 'move-namespace' },
    })).status).toBe(201);
    await create({ slug: 'team-child-site', channel: 'team-child' }, serviceKey);

    env.CLOUDFLARE_API_TOKEN = 'fixture';
    env.CLOUDFLARE_ZONE_ID = 'fixture';
    const hostname = 'docs.move-namespace.vanish.sh';
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => Response.json({
      success: true,
      result: init?.method === 'GET' ? [] : {
        id: 'managed-fixture', hostname, status: 'active', ssl: { status: 'active' },
      },
    })));
    const child = await call('/domains', {
      method: 'POST', key: serviceKey, body: { hostname, channel: 'team-child' },
    });
    expect(child.status).toBe(201);
    expect(await child.json()).toMatchObject({ hostname, parentHostname: 'move-namespace.vanish.sh', status: 'active' });
  });

  it('allows the same owner to reclaim deleted or expired slugs and releases tombstones after 400 days', async () => {
    const original = await create({ slug: 'retired-demo', channel: 'tender' });
    await publish(original);
    expect((await call(`/sites/${original.id}`, { method: 'DELETE', key: PRO })).status).toBe(200);
    const blocked = await call('/sites', { method: 'POST', key: OTHER, body: { ...DEMO, slug: 'retired-demo' } });
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ code: 'slug_tombstoned' });

    const sameOwner = await create({ slug: 'retired-demo', channel: 'tender' });
    await publish(sameOwner);
    sqlite.prepare("UPDATE sites SET expires_at = datetime('now','-1 day') WHERE id = ?").run(sameOwner.id);
    const reclaimed = await create({ slug: 'retired-demo', channel: 'tender' });
    expect(reclaimed.url).toBe(original.url);
    await publish(reclaimed);
    expect((await call(`/sites/${reclaimed.id}`, { method: 'DELETE', key: PRO })).status).toBe(200);

    const unrelated = await create({}, OTHER);
    const patch = await call(`/sites/${unrelated.id}`, { method: 'PATCH', key: OTHER, body: { slug: 'retired-demo' } });
    expect(patch.status).toBe(409);
    expect(await patch.json()).toMatchObject({ code: 'slug_tombstoned' });

    const namespace = await call('/domains/reservation', { method: 'POST', key: OTHER, body: { slug: 'retired-demo' } });
    expect(namespace.status).toBe(409);
    expect(await namespace.json()).toMatchObject({ code: 'slug_tombstoned' });

    sqlite.prepare("UPDATE sites SET deleted_at = datetime('now','-400 days') WHERE slug = ?").run('retired-demo');
    const agedOut = await create({ slug: 'retired-demo' }, OTHER);
    expect(agedOut.url).toBe(original.url);
  });

  function dateAfter(days: number) {
    return new Date(now + days * DAY).toISOString().slice(0, 10);
  }

  async function call(path: string, options: {
    method?: string;
    key?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {}) {
    const headers = new Headers(options.headers);
    if (options.key) headers.set('Authorization', `Bearer ${options.key}`);
    const body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
    if (body !== undefined) {
      if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
      headers.set('Content-Length', String(Buffer.byteLength(body)));
    }
    const { ctx, pending } = executionContext();
    const response = await worker.fetch(new Request(new URL(path, API), { ...options, headers, body }), env, ctx);
    await Promise.all(pending);
    return response;
  }

  async function scheduled(scheduledTime: number) {
    const { ctx, pending } = executionContext();
    await worker.scheduled({ scheduledTime } as ScheduledEvent, env, ctx);
    await Promise.all(pending);
  }

  function executionContext() {
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (promise: Promise<unknown>) => pending.push(promise) } as ExecutionContext;
    return { ctx, pending };
  }

  async function create(body: Record<string, unknown> = {}, key: string | null = PRO) {
    const response = await call('/sites', { method: 'POST', key: key ?? undefined, body: { ...DEMO, ...body } });
    expect(response.status, await response.clone().text()).toBe(201);
    return await response.json() as Draft;
  }

  async function upload(draft: Draft, key: string | null, content = '<h1>ok</h1>') {
    const response = await call(`/sites/${draft.id}/files?path=index.html`, {
      method: 'PUT', key: key ?? undefined, body: content,
      headers: { 'Content-Type': 'application/octet-stream', 'X-Site-Token': draft.token },
    });
    expect(response.status).toBe(200);
  }

  async function publish(draft: Draft, key: string | null = PRO) {
    await upload(draft, key);
    const response = await call(`/sites/${draft.id}/publish`, {
      method: 'POST', key: key ?? undefined, headers: { 'X-Site-Token': draft.token },
    });
    expect(response.status).toBe(200);
  }
});

interface Draft {
  id: string;
  token: string;
  url: string;
  expires: string;
}

class MemoryBucket {
  private readonly objects = new Map<string, ArrayBuffer>();

  async put(key: string, body: ReadableStream) {
    this.objects.set(key, await new Response(body).arrayBuffer());
  }

  async get(key: string) {
    const bytes = this.objects.get(key);
    return bytes ? new Response(bytes) : null;
  }

  async delete(keys: string | string[]) {
    for (const key of typeof keys === 'string' ? [keys] : keys) this.objects.delete(key);
  }
}
