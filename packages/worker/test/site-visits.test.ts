import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index.js';
import { hashApiKey } from '../src/lib/api-key.js';
import type { Env } from '../src/types.js';
import { createSqliteD1 } from './helpers/sqlite-d1.js';

const OWNER_KEY = 'vnsh_visits_owner_test_key';
const OTHER_KEY = 'vnsh_visits_other_test_key';
const HTML = '<h1>Demo</h1>';
const DAY_ONE = '2026-12-05T10:00:00.000Z';
const DAY_TWO = '2026-12-06T12:30:00.000Z';
const DESKTOP = 'Mozilla/5.0 (X11; Linux x86_64) Firefox/134.0';
const MOBILE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)';
const TABLET = 'Mozilla/5.0 (Linux; Android 13; Tablet) Chrome/131.0';

function navigation(userAgent = DESKTOP): Headers {
  return new Headers({
    'User-Agent': userAgent,
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    Accept: 'text/html',
  });
}

describe('site visit reporting', () => {
  let sqlite: DatabaseSync;
  let env: Env;

  beforeEach(async () => {
    const db = createSqliteD1();
    sqlite = db.sqlite;
    const objects = new Map([
      ['index.html', HTML],
      ['style.css', 'body {}'],
    ]);
    env = {
      DB: db.d1,
      BUCKET: {
        get: async (key: string) => {
          const value = objects.get(key);
          return value === undefined ? null : { body: new Response(value).body };
        },
        head: async (key: string) => (objects.has(key) ? {} : null),
      } as unknown as R2Bucket,
      BASE_URL: 'http://localhost:8787',
      SELF_HOSTED: 'false',
      DEFAULT_TIER: 'free',
    };
    const user = sqlite.prepare('INSERT INTO users (id, tier) VALUES (?, ?)');
    user.run('owner', 'free');
    user.run('other', 'pro');
    const apiKey = sqlite.prepare('INSERT INTO api_keys (key_hash, user_id) VALUES (?, ?)');
    apiKey.run(await hashApiKey(OWNER_KEY), 'owner');
    apiKey.run(await hashApiKey(OTHER_KEY), 'other');
    seedSite('demo', 'owner');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(DAY_TWO));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    sqlite.close();
  });

  function seedSite(id: string, owner: string | null) {
    sqlite.prepare(`
      INSERT INTO sites (id, user_id, name, root_path, slug, published_at)
      VALUES (?, ?, ?, 'index.html', ?, ?)
    `).run(id, owner, id, id + '-slug', DAY_ONE);
    const file = sqlite.prepare(`
      INSERT INTO site_files (site_id, path, content_type, size_bytes, r2_key)
      VALUES (?, ?, ?, ?, ?)
    `);
    file.run(id, 'index.html', 'text/html; charset=utf-8', HTML.length, 'index.html');
    file.run(id, 'style.css', 'text/css', 7, 'style.css');
  }

  async function request(path: string, init?: RequestInit): Promise<Response> {
    const pending: Promise<unknown>[] = [];
    const response = await worker.fetch(new Request(env.BASE_URL + path, init), env, executionContext(pending));
    await Promise.all(pending);
    return response;
  }

  function report(query = '', key = OWNER_KEY) {
    return request('/sites/demo/visits' + query, { headers: { Authorization: `Bearer ${key}` } });
  }

  it('counts three HTML navigations across two UTC days and ignores excluded requests', async () => {
    vi.setSystemTime(new Date(DAY_ONE));
    await request('/s/demo/', { headers: navigation(MOBILE) });
    await request('/s/demo/', { headers: navigation(MOBILE) });

    vi.setSystemTime(new Date(DAY_TWO));
    const desktop = await request('/s/demo/index.html', { headers: navigation() });
    expect(desktop.status).toBe(200);
    expect(await desktop.text()).toBe(HTML);

    const excluded: Array<[string, RequestInit, number]> = [
      ['/s/demo/', { headers: navigation('Mozilla/5.0 HeadlessChrome') }, 200],
      ['/s/demo/', { headers: navigation('Googlebot') }, 200],
      ['/s/demo/', { headers: navigation('curl/8.7.0') }, 200],
      ['/s/demo/', { method: 'HEAD', headers: navigation() }, 200],
      ['/s/demo/style.css', { headers: navigation() }, 200],
      ['/s/demo/missing.html', { headers: navigation() }, 404],
      ['/s/demo/', { headers: { ...Object.fromEntries(navigation()), 'X-Vanish-Probe': '1' } }, 200],
      ['/s/demo/', { headers: { ...Object.fromEntries(navigation()), Authorization: `Bearer ${OWNER_KEY}` } }, 200],
      ['/s/demo/', { headers: { 'User-Agent': DESKTOP, 'Sec-Fetch-Dest': 'iframe' } }, 200],
      ['/s/demo/', { headers: { ...Object.fromEntries(navigation()), 'sec-fetch-mode': 'cors' } }, 200],
      ['/s/demo/', { headers: { 'User-Agent': DESKTOP, Accept: 'application/json' } }, 200],
      ['/s/demo/', { headers: { 'User-Agent': DESKTOP, Accept: 'text/html', 'Sec-Fetch-Mode': 'navigate' } }, 200],
      ['/s/demo/', { headers: { 'User-Agent': DESKTOP } }, 200],
    ];
    for (const [path, init, status] of excluded) {
      expect((await request(path, init)).status).toBe(status);
    }

    const result = await report();
    expect(result.status).toBe(200);
    expect(result.headers.get('Cache-Control')).toBe('private, no-store');
    expect(await result.json()).toEqual({
      total: 3,
      daysRequested: 30,
      daysApplied: 7,
      firstVisitAt: DAY_ONE,
      lastVisitAt: DAY_TWO,
      byDay: [
        { day: '2026-12-05', mobile: 2, tablet: 0, desktop: 0, other: 0 },
        { day: '2026-12-06', mobile: 0, tablet: 0, desktop: 1, other: 0 },
      ],
    });
    const list = await request('/sites', { headers: { Authorization: `Bearer ${OWNER_KEY}` } });
    expect(await list.json()).toMatchObject({
      sites: [{ id: 'demo', visits: { total: 3, lastVisitAt: DAY_TWO } }],
    });
  });

  it('treats ?frame=0 as the raw switch on every site, and skips only the shell\'s own fallback', async () => {
    const withFetch = (extra: Record<string, string>) => {
      const headers = navigation();
      for (const [name, value] of Object.entries(extra)) headers.set(name, value);
      return { headers };
    };
    const typed = { 'Sec-Fetch-Site': 'none', 'Sec-Fetch-User': '?1' };
    const scripted = { 'Sec-Fetch-Site': 'same-origin' };

    // No stored presentation: a ?frame=mobile link frames it, so the shell's own switch to
    // ?frame=0 is skipped here too; a typed or shared ?frame=0 link still counts.
    expect(await (await request('/s/demo/?frame=0', withFetch(typed))).text()).toBe(HTML);
    expect(await (await request('/s/demo/?frame=mobile', withFetch(typed))).text()).toContain('data-vanish-showcase');
    expect(await (await request('/s/demo/', withFetch({ 'Sec-Fetch-Dest': 'iframe', 'Sec-Fetch-Site': 'same-origin' }))).text()).toBe(HTML);
    expect(await (await request('/s/demo/?frame=0', withFetch(scripted))).text()).toBe(HTML);
    expect(await (await request('/s/demo/?vanish-raw=1', withFetch(scripted))).text()).toBe(HTML);
    expect(await (await report()).json()).toMatchObject({ total: 2 });

    seedSite('shown', 'owner');
    sqlite.prepare("INSERT INTO site_settings (site_id, presentation) VALUES ('shown', 'mobile')").run();
    const shownVisits = () => (sqlite.prepare('SELECT COALESCE(SUM(visits), 0) AS n FROM site_visits WHERE site_id = ?').get('shown') as { n: number }).n;

    // The shell is the visit; its framed page load is not counted again.
    expect(await (await request('/s/shown/', withFetch(typed))).text()).toContain('data-vanish-showcase');
    expect(await (await request('/s/shown/', withFetch({ 'Sec-Fetch-Dest': 'iframe', 'Sec-Fetch-Site': 'same-origin' }))).text()).toBe(HTML);
    expect(shownVisits()).toBe(1);

    // The shell's own switch to ?frame=0 (loop guard, page hidden when framed) is not a second visit,
    // even when the browser flags the scripted navigation as user-initiated.
    expect(await (await request('/s/shown/?frame=0', withFetch(scripted))).text()).toBe(HTML);
    expect(await (await request('/s/shown/?frame=0', withFetch({ ...scripted, 'Sec-Fetch-User': '?1' }))).text()).toBe(HTML);
    expect(await (await request('/s/shown/?vanish-raw=1', withFetch(scripted))).text()).toBe(HTML);
    expect(shownVisits()).toBe(1);

    // A raw link opened from elsewhere (typed, bookmarked, from mail or chat) is a real visit.
    await request('/s/shown/?frame=0', withFetch(typed));
    await request('/s/shown/?frame=0', withFetch({ 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-User': '?1' }));
    expect(shownVisits()).toBe(3);
    // A demo's own ?frame=3 gets the shell, counted once.
    expect(await (await request('/s/shown/?frame=3', withFetch(scripted))).text()).toContain('data-vanish-showcase');
    expect(shownVisits()).toBe(4);
  });

  it.each([
    'facebookexternalhit/1.1', 'Facebot', 'WhatsApp/2.24',
    'Slackbot-LinkExpanding 1.0', 'Slack-ImgProxy', 'TelegramBot',
    'Twitterbot/1.0', 'LinkedInBot/1.0', 'Discordbot/2.0',
    'SkypeUriPreview Preview/0.5', 'Microsoft Office/16.0', 'ms-office', 'MSOffice',
    'Microsoft Outlook/16.0', 'SkypeSpaces/1.0', 'BingPreview/1.0b',
    'Google-InspectionTool/1.0', 'GoogleImageProxy', 'Googlebot/2.1', 'Applebot/0.1',
    'facebookexternalhit/1.1 Twitterbot/1.0',
    'Mimecast', 'Proofpoint', 'Barracuda', 'urlscan.io', 'SafeLinks',
    'HeadlessChrome/133.0', 'Chrome-Lighthouse', 'PhantomJS/2.1',
    'node-fetch/3.0', 'axios/1.8', 'Go-http-client/1.1', 'okhttp/4.12',
    'Java/21', 'libwww-perl/6.0', '', '   ',
  ])('serves HTML without counting automated or empty user agent %j', async (agent) => {
    const response = await request('/s/demo/', { headers: navigation(agent) });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(HTML);
    expect(await (await report()).json()).toMatchObject({
      total: 0, firstVisitAt: null, lastVisitAt: null, byDay: [],
    });
  });

  it('skips navigation requests without a user agent header', async () => {
    const headers = navigation();
    headers.delete('User-Agent');
    expect((await request('/s/demo/', { headers })).status).toBe(200);
    expect(await (await report()).json()).toMatchObject({ total: 0, firstVisitAt: null });
  });

  it.each([
    ['Purpose', 'prefetch'],
    ['Purpose', 'prerender'],
    ['Sec-Purpose', 'prefetch'],
    ['Sec-Purpose', 'prerender'],
    ['Sec-Purpose', 'Prefetch;prerender'],
    ['Sec-Purpose', 'preview, prefetch;anonymous-client-ip'],
  ])('skips speculative navigation with %s: %s', async (name, value) => {
    const headers = navigation();
    headers.set(name, value);
    expect((await request('/s/demo/', { headers })).status).toBe(200);
    expect(await (await report()).json()).toMatchObject({ total: 0, firstVisitAt: null });
  });

  it('records tablets, the mobile client hint, and other devices while skipping anonymous sites', async () => {
    seedSite('anonymous-demo', null);
    const hinted = navigation('Generic browser');
    hinted.set('Sec-CH-UA-Mobile', '?1');
    await request('/s/demo/', { headers: hinted });
    await request('/s/demo/', { headers: navigation(TABLET) });
    await request('/s/demo/', { headers: navigation('Generic browser') });
    await request('/s/anonymous-demo/', { headers: navigation() });
    expect(await (await report()).json()).toMatchObject({
      total: 3,
      byDay: [{ day: '2026-12-06', mobile: 1, tablet: 1, desktop: 0, other: 1 }],
    });
    expect(sqlite.prepare('SELECT DISTINCT site_id FROM site_visits').all()).toEqual([{ site_id: 'demo' }]);
  });

  it('keeps the response intact when the visit batch fails and rolls back the partial count', async () => {
    const prepare = env.DB.prepare.bind(env.DB);
    const failed = vi.fn().mockRejectedValue(new Error('D1 write failed'));
    vi.spyOn(env.DB, 'prepare').mockImplementation(sql => {
      const statement = prepare(sql);
      if (sql.includes('INSERT INTO site_visit_marks')) {
        vi.spyOn(statement, 'run').mockImplementation(failed);
      }
      return statement;
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const response = await request('/s/demo/', { headers: navigation() });
    expect(failed).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledOnce();
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    expect(await response.text()).toBe(HTML);
    expect(await (await report()).json()).toEqual({
      total: 0, daysRequested: 30, daysApplied: 7, firstVisitAt: null, lastVisitAt: null, byDay: [],
    });
  });

  it('returns 404 for non-owners, 401 without a key, and 400 for invalid days', async () => {
    const unauthorized = await report('', OTHER_KEY);
    const missing = await request('/sites/missing/visits', { headers: { Authorization: `Bearer ${OTHER_KEY}` } });
    expect(unauthorized.status).toBe(404);
    expect(await unauthorized.json()).toEqual(await missing.json());
    expect((await request('/sites/demo/visits')).status).toBe(401);
    for (const days of ['', '0', '-1', '1.5', '1e2', '9007199254740992']) {
      const response = await report(`?days=${days}`);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ code: 'invalid_days' });
    }
  });

  it('enforces the requested window and 7/400-day tier caps while preserving lifetime marks', async () => {
    const dayAt = (offset: number) => new Date(Date.parse(DAY_TWO) - offset * 86_400_000);
    for (const offset of [400, 399, 7, 6, 0]) {
      vi.setSystemTime(dayAt(offset));
      await request('/s/demo/', { headers: navigation() });
    }
    expect(await (await report('?days=401')).json()).toMatchObject({
      total: 2,
      daysRequested: 401,
      daysApplied: 7,
      firstVisitAt: dayAt(400).toISOString(),
      lastVisitAt: DAY_TWO,
      byDay: [{ day: '2026-11-30' }, { day: '2026-12-06' }],
    });
    expect(await (await report('?days=1')).json()).toMatchObject({ total: 1, daysRequested: 1, daysApplied: 1 });
    sqlite.prepare("UPDATE orgs SET plan = 'pro' WHERE id = 'porg_owner'").run();
    expect(await (await report()).json()).toMatchObject({ total: 3, daysRequested: 30, daysApplied: 30 });
    expect(await (await report('?days=401')).json()).toMatchObject({ total: 4, daysRequested: 401, daysApplied: 400 });
  });

  it('prunes days older than 400 and all visits and marks for soft-deleted sites', async () => {
    seedSite('deleted-demo', 'owner');
    vi.setSystemTime(new Date(Date.parse(DAY_TWO) - 401 * 86_400_000));
    await request('/s/demo/', { headers: navigation() });
    vi.setSystemTime(new Date(DAY_TWO));
    await request('/s/demo/', { headers: navigation() });
    await request('/s/deleted-demo/', { headers: navigation() });
    sqlite.prepare("UPDATE sites SET deleted_at = ? WHERE id = 'deleted-demo'").run(DAY_TWO);

    const pending: Promise<unknown>[] = [];
    await worker.scheduled({} as ScheduledEvent, env, executionContext(pending));
    await Promise.all(pending);

    expect(sqlite.prepare('SELECT site_id, day FROM site_visits').all()).toEqual([
      { site_id: 'demo', day: '2026-12-06' },
    ]);
    expect(sqlite.prepare('SELECT site_id FROM site_visit_marks').all()).toEqual([{ site_id: 'demo' }]);
    expect((await request('/sites/deleted-demo/visits', { headers: { Authorization: `Bearer ${OWNER_KEY}` } })).status).toBe(404);
  });
});

function executionContext(pending: Promise<unknown>[]): ExecutionContext {
  return {
    waitUntil: promise => pending.push(promise),
    passThroughOnException: () => {},
  } as ExecutionContext;
}
