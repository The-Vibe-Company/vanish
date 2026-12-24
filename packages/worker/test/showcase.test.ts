import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clearSiteCache } from '../src/lib/site-cache.js';
import worker from '../src/index.js';
import { hashApiKey } from '../src/lib/api-key.js';
import { FRAME_BUST_PATTERN, isDocumentNavigation, pickLocale } from '../src/lib/showcase.js';
import type { Env, Tier } from '../src/types.js';
import { createSqliteD1 } from './helpers/sqlite-d1.js';

const FREE_KEY = 'vnsh_free_showcase_test_key';

const DESKTOP_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
const IPAD_UA = 'Mozilla/5.0 (iPad; CPU OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';

const navigation = (extra: Record<string, string> = {}) => ({
  'Sec-Fetch-Dest': 'document',
  'Sec-Fetch-Mode': 'navigate',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'User-Agent': DESKTOP_UA,
  ...extra,
});
const iframeLoad = (extra: Record<string, string> = {}) => navigation({ 'Sec-Fetch-Dest': 'iframe', ...extra });

const INDEX_HTML = '<!doctype html><title>Écran d’accueil</title><h1>accueil</h1>';
const ABOUT_HTML = '<!doctype html><title>About</title><h1>about</h1>';
const APP_JS = 'window.demo = true;';

describe('presentation showcase', () => {
  let env: Env;
  let sqlite: DatabaseSync;

  beforeEach(async () => {
    // Fixtures reuse identifiers across tests; start each one with an empty site cache.
    clearSiteCache();
    const db = createSqliteD1();
    sqlite = db.sqlite;
    env = {
      DB: db.d1,
      BUCKET: new MemoryBucket() as unknown as R2Bucket,
      BASE_URL: 'http://localhost:8787',
      SELF_HOSTED: 'false',
      DEFAULT_TIER: 'free',
      ACCESS_SESSION_SECRET: 'test-access-secret-with-enough-entropy',
    };
    sqlite.prepare('INSERT INTO users (id, github_username, tier) VALUES (?, ?, ?)').run('free-user', 'free-user', 'free' satisfies Tier);
    sqlite.prepare('INSERT INTO api_keys (key_hash, user_id) VALUES (?, ?)').run(await hashApiKey(FREE_KEY), 'free-user');
  });

  afterEach(() => {
    sqlite.close();
  });

  describe('route behaviour', () => {
    it('serves the shell for top-level navigations and the real page to the iframe', async () => {
      const site = await publishDemo({ presentation: 'mobile' });

      const shell = await request(`/s/${site.id}/`, { headers: navigation() });
      expect(shell.status).toBe(200);
      expect(shell.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
      expect(shell.headers.get('X-Robots-Tag')).toBe('noindex, nofollow, noarchive');
      expect(shell.headers.get('Referrer-Policy')).toBe('no-referrer');
      expect(shell.headers.get('X-Frame-Options')).toBeNull();
      expect(shell.headers.get('Cache-Control')).toBe('private, no-store');
      expect(shell.headers.get('Vary')).toContain('Sec-Fetch-Dest');
      expect(shell.headers.get('X-Vanish-Presentation')).toBe('mobile');
      const csp = shell.headers.get('Content-Security-Policy') || '';
      expect(csp).toContain("script-src 'nonce-");
      expect(csp).not.toContain('frame-ancestors');
      const html = await shell.text();
      expect(html).toContain('data-mode="mobile"');
      expect(html).toMatch(/<iframe id="vs-frame" title="Page preview"/);
      expect(html).toContain('name="robots" content="noindex, nofollow, noarchive"');
      // No product branding or "demo" wording on the buyer-facing page.
      expect(html).not.toMatch(/Vanish/);
      expect(html).not.toMatch(/\bdemo\b/i);
      expect(html).not.toMatch(/<script[^>]+src=|<link[^>]+href="https?:/i);
      // Only the device and the page: no toolbar, switcher, QR code or full-screen control.
      expectNoControls(html);
      expect(configOf(html)).toMatchObject({ mode: 'mobile', linkMode: null });

      const page = await request(`/s/${site.id}/`, { headers: iframeLoad() });
      expect(page.status).toBe(200);
      expect(await page.text()).toBe(INDEX_HTML);
      expect(page.headers.get('Vary')).toBe('Sec-Fetch-Dest');
      expect(page.headers.get('Cache-Control')).toBe('public, max-age=300');
    });

    it('sandboxes the frame against scripted top navigation and ships the reload-loop guard', async () => {
      const site = await publishDemo({ presentation: 'mobile' });
      const html = await (await request(`/s/${site.id}/`, { headers: navigation() })).text();
      const sandbox = html.match(/<iframe id="vs-frame"[^>]* sandbox="([^"]+)"/)?.[1].split(' ') ?? [];
      expect(sandbox.sort()).toEqual([
        'allow-downloads', 'allow-forms', 'allow-modals', 'allow-popups', 'allow-popups-to-escape-sandbox',
        'allow-same-origin', 'allow-scripts', 'allow-top-navigation-by-user-activation',
      ]);
      expect(sandbox).not.toContain('allow-top-navigation');
      // Loop guard runs in <head>, before the frame exists, and falls back to ?frame=0.
      const head = html.slice(0, html.indexOf('</head>'));
      expect(head).toContain('sessionStorage');
      expect(head).toContain('now-t<3000');
      // Two shell loads in a tab are legitimate (arrive, then a target=_top link): the third one trips it.
      expect(head).toContain('loads.length>=3');
      expect(head).not.toContain('loads.length>=2');
      expect(head).toContain('var P="frame"');
      expect(head).toContain('add(strip(new URL(location.href)),"0")');
      // Loads that follow a click or Enter in the framed page (target=_top links) are not counted.
      expect(head).toContain('vs-user-nav');
      expect(html).toContain('"userNavKey":"vs-user-nav"');
      // A framed page that hides itself falls back for that page view only: at once with an
      // inline frame-busting script, else after 4 s still hidden. Nothing is remembered for the tab.
      expect(html).toContain('"hiddenMs":4000');
      expect(html).toContain("s.display==='none'||s.visibility==='hidden'");
      expect(html).not.toContain('vs-unframeable');
      // Both inline scripts are valid JavaScript.
      const scripts = [...html.matchAll(/<script nonce="[^"]+">([\s\S]*?)<\/script>/g)].map(m => m[1]);
      expect(scripts).toHaveLength(2);
      for (const script of scripts) expect(() => new Function(script)).not.toThrow();
    });

    it('resolves the stored page before wrapping it: a missing object is a 404, never a shell', async () => {
      const site = await publishDemo({ presentation: 'mobile' });
      const { r2_key: key } = sqlite.prepare("SELECT r2_key FROM site_files WHERE site_id = ? AND path = 'about.html'").get(site.id) as { r2_key: string };
      await env.BUCKET.delete(key);

      const missing = await request(`/s/${site.id}/about.html`, { headers: navigation() });
      expect(missing.status).toBe(404);
      expect(await missing.text()).not.toContain('data-vanish-showcase');
      expect(sqlite.prepare('SELECT COUNT(*) AS n FROM site_visits WHERE site_id = ?').get(site.id)).toEqual({ n: 0 });

      const present = await request(`/s/${site.id}/`, { headers: navigation() });
      expect(present.status).toBe(200);
      expect(await present.text()).toContain('data-vanish-showcase');
    });

    it('never reads site settings separately while serving HTML', async () => {
      const plain = await publishDemo({});
      const presented = await publishDemo({ presentation: 'tablet' });
      const statements: string[] = [];
      const db = env.DB;
      const tracing = new Proxy(db, {
        get(target, prop, receiver) {
          if (prop === 'prepare') return (sql: string) => { statements.push(sql); return target.prepare(sql); };
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      env = { ...env, DB: tracing as D1Database };
      expect(await (await request(`/s/${plain.id}/`, { headers: navigation() })).text()).toBe(INDEX_HTML);
      expect(await (await request(`/s/${presented.id}/`, { headers: navigation() })).text()).toContain('data-mode="tablet"');
      const standalone = statements.filter(sql => /FROM\s+site_settings/.test(sql) && !/FROM\s+sites\b/.test(sql));
      expect(standalone).toEqual([]);
      env = { ...env, DB: db };
    });

    it('frames deep links and keeps every non-HTML resource untouched', async () => {
      const site = await publishDemo({ presentation: 'tablet' });

      const deep = await request(`/s/${site.id}/about.html?step=2`, { headers: navigation() });
      const deepHtml = await deep.text();
      expect(deepHtml).toContain('data-mode="tablet"');
      // Desktop address field reads like a browser's: host + path, on the platform host too.
      expect(deepHtml).toContain(`<span id="vs-address">localhost:8787/s/${site.id}/about.html?step=2</span>`);

      const script = await request(`/s/${site.id}/app.js`, { headers: navigation() });
      expect(script.headers.get('Content-Type')).toContain('application/javascript');
      expect(script.headers.get('Vary')).toBeNull();
      expect(await script.text()).toBe(APP_JS);

      const image = await request(`/s/${site.id}/logo.svg`, { headers: navigation() });
      expect(image.headers.get('Content-Type')).toContain('image/svg+xml');
      expect(await image.text()).toBe('<svg xmlns="http://www.w3.org/2000/svg"/>');

      const missing = await request(`/s/${site.id}/nope.html`, { headers: navigation() });
      expect(missing.status).toBe(404);
      expect(await missing.text()).not.toContain('data-vanish-showcase');
    });

    it('frames SPA fallback routes and never frames custom 404 pages', async () => {
      const spa = await publishDemo({ presentation: 'mobile', spaFallback: true });
      const route = await request(`/s/${spa.id}/app/ecran`, { headers: navigation() });
      expect(route.status).toBe(200);
      expect(await route.text()).toContain('data-vanish-showcase');
      const framed = await request(`/s/${spa.id}/app/ecran`, { headers: iframeLoad() });
      expect(await framed.text()).toBe(INDEX_HTML);

      const custom404 = await publishDemo({ presentation: 'mobile', notFoundPath: 'about.html' });
      const missing = await request(`/s/${custom404.id}/missing`, { headers: navigation() });
      expect(missing.status).toBe(404);
      expect(await missing.text()).toBe(ABOUT_HTML);
    });

    it('always returns the real page for ?frame=0 (and legacy ?vanish-raw=1), fetch() and script requests', async () => {
      const site = await publishDemo({ presentation: 'desktop' });

      const raw = await request(`/s/${site.id}/?frame=0`, { headers: navigation() });
      expect(await raw.text()).toBe(INDEX_HTML);
      const legacy = await request(`/s/${site.id}/?vanish-raw=1`, { headers: navigation() });
      expect(await legacy.text()).toBe(INDEX_HTML);
      // Only frame=0 is a switch: a demo's own ?frame=3 is framed as usual.
      expect(await (await request(`/s/${site.id}/?frame=3`, { headers: navigation() })).text()).toContain('data-vanish-showcase');

      const fetchRequest = await request(`/s/${site.id}/`, { headers: { 'Sec-Fetch-Dest': 'empty', Accept: 'text/html' } });
      expect(await fetchRequest.text()).toBe(INDEX_HTML);

      const plain = await request(`/s/${site.id}/`);
      expect(await plain.text()).toBe(INDEX_HTML);
    });

    it('treats a browser without Sec-Fetch headers that accepts HTML as a navigation', async () => {
      const site = await publishDemo({ presentation: 'desktop' });
      const response = await request(`/s/${site.id}/`, { headers: { Accept: 'text/html', 'User-Agent': DESKTOP_UA } });
      expect(await response.text()).toContain('data-mode="desktop"');
    });

    it('serves the page directly to real phones, and only the phone frame to tablets', async () => {
      const mobile = await publishDemo({ presentation: 'mobile' });
      const desktop = await publishDemo({ presentation: 'desktop' });

      expect(await (await request(`/s/${mobile.id}/`, { headers: navigation({ 'User-Agent': IPHONE_UA }) })).text()).toBe(INDEX_HTML);
      expect(await (await request(`/s/${desktop.id}/`, { headers: navigation({ 'Sec-CH-UA-Mobile': '?1' }) })).text()).toBe(INDEX_HTML);
      expect(await (await request(`/s/${mobile.id}/`, { headers: navigation({ 'User-Agent': IPAD_UA }) })).text()).toContain('data-mode="mobile"');
      expect(await (await request(`/s/${desktop.id}/`, { headers: navigation({ 'User-Agent': IPAD_UA }) })).text()).toBe(INDEX_HTML);
    });

    it('does nothing for sites without a presentation, and follows settings changes without republishing', async () => {
      const site = await publishDemo({});
      const plain = await request(`/s/${site.id}/`, { headers: navigation() });
      expect(await plain.text()).toBe(INDEX_HTML);
      expect(plain.headers.get('Vary')).toBeNull();

      const patched = await api(`/sites/${site.id}/settings`, { method: 'PATCH', body: { presentation: 'desktop' } });
      expect(patched.status).toBe(200);
      expect(await (await request(`/s/${site.id}/`, { headers: navigation() })).text()).toContain('data-mode="desktop"');

      await api(`/sites/${site.id}/settings`, { method: 'PATCH', body: { presentation: 'none' } });
      expect(await (await request(`/s/${site.id}/`, { headers: navigation() })).text()).toBe(INDEX_HTML);
    });

    it('localises the frame title from Accept-Language', async () => {
      const site = await publishDemo({ presentation: 'mobile' });
      const fr = await (await request(`/s/${site.id}/`, { headers: navigation({ 'Accept-Language': 'fr-FR,fr;q=0.9,en;q=0.8' }) })).text();
      expect(fr).toContain('<html lang="fr"');
      expect(fr).toContain('title="Aperçu de la page"');
      expect(fr).toContain('Ouvrir la page');
      expectNoControls(fr);

      const en = await (await request(`/s/${site.id}/`, { headers: navigation({ 'Accept-Language': 'de-DE,en;q=0.5' }) })).text();
      expect(en).toContain('<html lang="en"');
      expect(en).toContain('title="Page preview"');
      expectNoControls(en);
    });

    it('serves the page itself to link-preview bots', async () => {
      const site = await publishDemo({ presentation: 'mobile' });
      for (const ua of [
        'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)',
        'facebookexternalhit/1.1',
        'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)',
        'Mozilla/5.0 (Windows NT 10.0; Microsoft Outlook 16.0.17928; ms-office; MSOffice 16)',
        'Mozilla/5.0 (Windows NT 6.1; WOW64) SkypeUriPreview Preview/0.5 skype-url-preview@microsoft.com',
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0 MicrosoftPreview/2.0 +https://aka.ms/MicrosoftPreview',
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.0.0 Safari/537.36',
        '',
      ]) {
        const response = await request(`/s/${site.id}/`, { headers: navigation({ 'User-Agent': ua }) });
        expect(await response.text()).toBe(INDEX_HTML);
      }
    });

    it('shows the access gate first, then the shell, and authorises the iframe with the same cookie', async () => {
      const site = await publishDemo({ presentation: 'mobile' }, { mode: 'password', password: 'jury-password' });

      const gate = await request(`/s/${site.id}/`, { headers: navigation() });
      expect(gate.status).toBe(401);
      expect(gate.headers.get('X-Vanish-Access')).toBe('required');
      expect(await gate.text()).not.toContain('data-vanish-showcase');

      const unlocked = await request('/.vanish/access', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ site: site.id, password: 'jury-password', return: `/s/${site.id}/` }).toString(),
      });
      expect(unlocked.status).toBe(303);
      const cookie = unlocked.headers.get('Set-Cookie')!.split(';')[0];

      const shell = await request(`/s/${site.id}/`, { headers: navigation({ Cookie: cookie }) });
      expect(shell.status).toBe(200);
      expect(await shell.text()).toContain('data-vanish-showcase');
      expect(shell.headers.get('Cache-Control')).toBe('private, no-store');

      const page = await request(`/s/${site.id}/`, { headers: iframeLoad({ Cookie: cookie }) });
      expect(await page.text()).toBe(INDEX_HTML);
      expect(page.headers.get('Cache-Control')).toBe('private, no-store');

      const anonymousFrame = await request(`/s/${site.id}/`, { headers: iframeLoad() });
      expect(anonymousFrame.status).toBe(401);
      expect(anonymousFrame.headers.get('X-Vanish-Access')).toBe('required');
      expect(await anonymousFrame.text()).not.toBe(INDEX_HTML);
    });

    it('counts one visit for the shell and none for the framed page load', async () => {
      const site = await publishDemo({ presentation: 'mobile' });
      await request(`/s/${site.id}/`, { headers: navigation() });
      await request(`/s/${site.id}/`, { headers: iframeLoad() });
      await request(`/s/${site.id}/about.html`, { headers: iframeLoad() });
      const rows = sqlite.prepare('SELECT device, visits FROM site_visits WHERE site_id = ?').all(site.id);
      expect(rows).toEqual([{ device: 'desktop', visits: 1 }]);
    });

    it('works on site subdomains and custom domains', async () => {
      const site = await publishDemo({ presentation: 'mobile' }, undefined, 'tender');
      sqlite.prepare(`INSERT INTO custom_domains (hostname, user_id, channel, status) VALUES (?, ?, ?, 'active')`)
        .run('demo.client.example', 'free-user', 'tender');

      const hosted = { ...env, BASE_URL: 'https://vanish.sh', CUSTOM_DOMAIN_FALLBACK_HOST: 'domains.vanish.sh' } as Env;
      const sub = await fetchWith(hosted, `https://${site.slug}.vanish.sh/?step=2&frame=0x`, navigation({ Host: `${site.slug}.vanish.sh` }));
      const subHtml = await sub.text();
      expect(subHtml).toContain('data-vanish-showcase');
      // No brand in the shell: the only product word left is the marker attribute and the site's own hostname.
      expect(subHtml.replace(/data-vanish-showcase/g, '').replace(new RegExp(`${site.slug}\\.vanish\\.sh`, 'g'), '')).not.toMatch(/vanish/i);
      expect(subHtml).toContain(`<span id="vs-address">${site.slug}.vanish.sh/?step=2&amp;frame=0x</span>`);
      expect(subHtml).toContain('<a href="/?step=2&amp;frame=0x&amp;frame=0">');

      const custom = await fetchWith(hosted, 'https://demo.client.example/about.html', navigation({ Host: 'demo.client.example' }));
      const html = await custom.text();
      expect(html).toContain('data-vanish-showcase');
      expect(html).toContain('<span id="vs-address">demo.client.example/about.html</span>');

      const customFrame = await fetchWith(hosted, 'https://demo.client.example/about.html', iframeLoad({ Host: 'demo.client.example' }));
      expect(await customFrame.text()).toBe(ABOUT_HTML);
    });
  });

  describe('opt-in frames', () => {
    it('serves a site published without --present as the plain page, with or without a query string', async () => {
      const site = await publishDemo({});
      const settings = await (await api(`/sites/${site.id}`)).json() as { settings: { presentation: string } };
      expect(settings.settings.presentation).toBe('none');

      for (const path of ['/', '/?tab=2', '/about.html?step=2&utm_source=mail', '/?frame=3']) {
        const page = await request(`/s/${site.id}${path}`, { headers: navigation() });
        expect(page.status).toBe(200);
        expect(page.headers.get('Vary')).toBeNull();
        expect(page.headers.get('X-Vanish-Presentation')).toBeNull();
        expect(await page.text()).not.toContain('data-vanish-showcase');
      }
    });

    it('frames any site for a ?frame=mobile|tablet|desktop link, with no controls', async () => {
      const site = await publishDemo({});
      for (const device of ['mobile', 'tablet', 'desktop'] as const) {
        const shell = await request(`/s/${site.id}/?tab=2&frame=${device}`, { headers: navigation() });
        expect(shell.status).toBe(200);
        expect(shell.headers.get('X-Vanish-Presentation')).toBe(device);
        expect(shell.headers.get('Cache-Control')).toBe('private, no-store');
        const html = await shell.text();
        expect(html).toContain(`data-mode="${device}"`);
        expectNoControls(html);
        // The address bar keeps ?frame=<device> while browsing; the framed page never sees it.
        expect(configOf(html)).toMatchObject({ mode: device, linkMode: device, rawParam: 'frame', rawValue: '0' });
        expect(html).toContain(`<span id="vs-address">localhost:8787/s/${site.id}/?tab=2</span>`);
        expect(html).toContain(`<a href="/s/${site.id}/?tab=2&amp;frame=0">`);
      }

      // The address keeps the page's own encoding.
      const encoded = await (await request(`/s/${site.id}/?q=a%20b&frame=desktop&r=c+d`, { headers: navigation() })).text();
      expect(encoded).toContain(`<span id="vs-address">localhost:8787/s/${site.id}/?q=a%20b&amp;r=c+d</span>`);

      // The framed page keeps the demo's own query string, without our switch.
      const framed = await request(`/s/${site.id}/?tab=2`, { headers: iframeLoad() });
      expect(await framed.text()).toBe(INDEX_HTML);
    });

    it('never frames a site published without an account, whatever the link says', async () => {
      const site = await publishDemo({});
      sqlite.prepare('UPDATE sites SET user_id = NULL WHERE id = ?').run(site.id);
      for (const path of ['/?frame=mobile', '/?frame=tablet', '/?tab=2&frame=desktop', '/?frame=0']) {
        const page = await request(`/s/${site.id}${path}`, { headers: navigation() });
        expect(page.status).toBe(200);
        expect(page.headers.get('X-Vanish-Presentation')).toBeNull();
        expect(page.headers.get('Vary')).toBeNull();
        expect(await page.text()).toBe(INDEX_HTML);
      }
    });

    it('serves the page for ?frame=0, legacy ?vanish-raw=1 and unknown frame values', async () => {
      const site = await publishDemo({});
      for (const path of ['/?frame=0', '/?frame=mobile&frame=0', '/?vanish-raw=1&frame=desktop', '/?frame=x', '/?frame=Mobile']) {
        const page = await request(`/s/${site.id}${path}`, { headers: navigation() });
        expect(await page.text()).toBe(INDEX_HTML);
      }
      // Scripts, fetch() and the framed page itself are never wrapped, whatever the link says.
      expect(await (await request(`/s/${site.id}/app.js?frame=mobile`, { headers: navigation() })).text()).toBe(APP_JS);
      expect(await (await request(`/s/${site.id}/?frame=mobile`, { headers: { 'Sec-Fetch-Dest': 'empty', Accept: 'text/html' } })).text()).toBe(INDEX_HTML);
      const iframe = await request(`/s/${site.id}/?frame=mobile`, { headers: iframeLoad() });
      expect(await iframe.text()).toBe(INDEX_HTML);
      expect(iframe.headers.get('Vary')).toBe('Sec-Fetch-Dest');
    });

    it('never frames on a phone, and only the phone frame on a tablet, whatever the link says', async () => {
      const site = await publishDemo({});
      for (const device of ['mobile', 'tablet', 'desktop']) {
        expect(await (await request(`/s/${site.id}/?frame=${device}`, { headers: navigation({ 'User-Agent': IPHONE_UA }) })).text()).toBe(INDEX_HTML);
        expect(await (await request(`/s/${site.id}/?frame=${device}`, { headers: navigation({ 'Sec-CH-UA-Mobile': '?1' }) })).text()).toBe(INDEX_HTML);
      }
      expect(await (await request(`/s/${site.id}/?frame=tablet`, { headers: navigation({ 'User-Agent': IPAD_UA }) })).text()).toBe(INDEX_HTML);
      expect(await (await request(`/s/${site.id}/?frame=desktop`, { headers: navigation({ 'User-Agent': IPAD_UA }) })).text()).toBe(INDEX_HTML);
      expect(await (await request(`/s/${site.id}/?frame=mobile`, { headers: navigation({ 'User-Agent': IPAD_UA }) })).text()).toContain('data-mode="mobile"');
      // Link previews and bots get the page too.
      expect(await (await request(`/s/${site.id}/?frame=mobile`, { headers: navigation({ 'User-Agent': 'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)' }) })).text()).toBe(INDEX_HTML);
    });

    it('lets the link win over the stored presentation', async () => {
      const site = await publishDemo({ presentation: 'mobile' });
      const stored = await (await request(`/s/${site.id}/`, { headers: navigation() })).text();
      expect(stored).toContain('data-mode="mobile"');
      expectNoControls(stored);

      const desktop = await (await request(`/s/${site.id}/about.html?frame=desktop`, { headers: navigation() })).text();
      expect(desktop).toContain('data-mode="desktop"');
      expect(configOf(desktop)).toMatchObject({ mode: 'desktop', linkMode: 'desktop' });
      expect(desktop).toContain(`<span id="vs-address">localhost:8787/s/${site.id}/about.html</span>`);

      expect(await (await request(`/s/${site.id}/?frame=0`, { headers: navigation() })).text()).toBe(INDEX_HTML);
      // An unknown value is the page's own: the stored setting applies.
      expect(await (await request(`/s/${site.id}/?frame=x`, { headers: navigation() })).text()).toContain('data-mode="mobile"');
      // On a phone the stored setting and the link both give way to the page.
      expect(await (await request(`/s/${site.id}/?frame=desktop`, { headers: navigation({ 'User-Agent': IPHONE_UA }) })).text()).toBe(INDEX_HTML);
    });

    it('keeps the access gate first for framed links, then returns to the framed link', async () => {
      const site = await publishDemo({}, { mode: 'password', password: 'jury-password' });
      const gate = await request(`/s/${site.id}/?tab=2&frame=mobile`, { headers: navigation() });
      expect(gate.status).toBe(401);
      const gateHtml = await gate.text();
      expect(gateHtml).not.toContain('data-vanish-showcase');
      expect(gateHtml).toContain(`name="return" value="/s/${site.id}/?tab=2&amp;frame=mobile"`);

      const unlocked = await request('/.vanish/access', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ site: site.id, password: 'jury-password', return: `/s/${site.id}/?tab=2&frame=mobile` }).toString(),
      });
      expect(unlocked.status).toBe(303);
      expect(unlocked.headers.get('Location')).toBe(`/s/${site.id}/?tab=2&frame=mobile`);
      const cookie = unlocked.headers.get('Set-Cookie')!.split(';')[0];
      const shell = await request(`/s/${site.id}/?tab=2&frame=mobile`, { headers: navigation({ Cookie: cookie }) });
      expect(await shell.text()).toContain('data-mode="mobile"');
    });

    it('carries a link frame across user-clicked target=_top links in the shell script', async () => {
      const site = await publishDemo({});
      const html = await (await request(`/s/${site.id}/?frame=tablet`, { headers: navigation() })).text();
      expect(html).toContain("closest('a[href]')");
      expect(html).toContain('/^_(top|parent)$/i');
      const scripts = [...html.matchAll(/<script nonce="[^"]+">([\s\S]*?)<\/script>/g)].map(m => m[1]);
      expect(scripts).toHaveLength(2);
      for (const script of scripts) {
        expect(() => new Function(script)).not.toThrow();
        // Both scripts strip our switches with the same function.
        expect(script).toContain('function strip(u){');
      }
      const source = html.match(/var P=[\s\S]*?function add\(u,v\)\{.*?return u;\}/)![0];
      const { strip, add } = new Function(`${source};return {strip:strip,add:add};`)() as { strip: (u: URL) => URL; add: (u: URL, v: string) => URL };
      expect(strip(new URL('http://x.test/a?tab=2&frame=mobile&frame=3#e=1')).href).toBe('http://x.test/a?tab=2&frame=3#e=1');
      expect(strip(new URL('http://x.test/a?frame=0&frame=desktop')).href).toBe('http://x.test/a');
      // The page's own query string is kept byte for byte.
      expect(strip(new URL('http://x.test/a?q=a%20b&frame=mobile&r=c+d&x')).href).toBe('http://x.test/a?q=a%20b&r=c+d&x');
      expect(strip(new URL('http://x.test/a?q=%E0%A4%A&frame')).href).toBe('http://x.test/a?q=%E0%A4%A&frame');
      expect(add(strip(new URL('http://x.test/a?q=a%20b&frame=tablet')), 'tablet').href).toBe('http://x.test/a?q=a%20b&frame=tablet');
      expect(add(new URL('http://x.test/a'), '0').href).toBe('http://x.test/a?frame=0');
    });

    it('counts one visit per human visit in every mode', async () => {
      const site = await publishDemo({});
      const visits = () => (sqlite.prepare('SELECT COALESCE(SUM(visits), 0) AS n FROM site_visits WHERE site_id = ?').get(site.id) as { n: number }).n;

      // Plain page.
      await request(`/s/${site.id}/`, { headers: navigation() });
      expect(visits()).toBe(1);

      // Framed by the link: the shell is the visit, the framed page loads are not.
      for (const device of ['mobile', 'tablet', 'desktop']) {
        await request(`/s/${site.id}/?tab=2&frame=${device}`, { headers: navigation() });
        await request(`/s/${site.id}/?tab=2`, { headers: iframeLoad({ 'Sec-Fetch-Site': 'same-origin' }) });
        await request(`/s/${site.id}/about.html`, { headers: iframeLoad({ 'Sec-Fetch-Site': 'same-origin' }) });
      }
      expect(visits()).toBe(4);

      // The shell's own switch to the page (hidden page, loop guard) is not a second visit.
      expect(await (await request(`/s/${site.id}/?tab=2&frame=0`, { headers: navigation({ 'Sec-Fetch-Site': 'same-origin' }) })).text()).toBe(INDEX_HTML);
      expect(visits()).toBe(4);
      // A ?frame=0 link opened from elsewhere is a real visit.
      await request(`/s/${site.id}/?frame=0`, { headers: navigation({ 'Sec-Fetch-Site': 'cross-site' }) });
      expect(visits()).toBe(5);

      // Stored presentation: same rule.
      const presented = await publishDemo({ presentation: 'tablet' });
      await request(`/s/${presented.id}/`, { headers: navigation() });
      await request(`/s/${presented.id}/`, { headers: iframeLoad({ 'Sec-Fetch-Site': 'same-origin' }) });
      await request(`/s/${presented.id}/?frame=desktop`, { headers: navigation() });
      await request(`/s/${presented.id}/`, { headers: iframeLoad({ 'Sec-Fetch-Site': 'same-origin' }) });
      const presentedVisits = sqlite.prepare('SELECT COALESCE(SUM(visits), 0) AS n FROM site_visits WHERE site_id = ?').get(presented.id);
      expect(presentedVisits).toEqual({ n: 2 });
    });

    it('never sets a presentation implicitly: replacement publishes keep the stored value', async () => {
      // First publish to a channel without --present: plain page.
      const plain = await publishDemo({}, undefined, 'plain-channel');
      expect(await settingsOf(plain.id)).toMatchObject({ presentation: 'none' });
      expect(await (await request(`/s/${plain.id}/`, { headers: navigation() })).text()).toBe(INDEX_HTML);
      // Republishing the channel (a replacement) without --present, even with routing settings, keeps none.
      await replaceDemo(plain.id, {});
      await replaceDemo(plain.id, { settings: { cleanUrls: true } });
      expect(await settingsOf(plain.id)).toMatchObject({ presentation: 'none' });
      expect(await (await request(`/s/${plain.id}/`, { headers: navigation() })).text()).toBe(INDEX_HTML);

      // A stored presentation survives an update without --present, and is never reset or invented.
      const shown = await publishDemo({ presentation: 'tablet' }, undefined, 'shown-channel');
      await replaceDemo(shown.id, {});
      await replaceDemo(shown.id, { settings: { spaFallback: false } });
      expect(await settingsOf(shown.id)).toMatchObject({ presentation: 'tablet' });
      expect(await (await request(`/s/${shown.id}/`, { headers: navigation() })).text()).toContain('data-mode="tablet"');
      // Only an explicit value changes it.
      await replaceDemo(shown.id, { settings: { presentation: 'none' } });
      expect(await settingsOf(shown.id)).toMatchObject({ presentation: 'none' });
      expect(await (await request(`/s/${shown.id}/`, { headers: navigation() })).text()).toBe(INDEX_HTML);
    });
  });

  describe('organizations', () => {
    const ALICE = 'vnsh_alice_org_showcase_key';
    const BOB = 'vnsh_bob_org_showcase_key';
    const CAROL = 'vnsh_carol_outsider_showcase_key';
    const UNLIMITED = 'vnsh_unlimited_org_showcase_key';

    beforeEach(async () => {
      for (const id of ['alice', 'bob', 'carol', 'dana']) {
        sqlite.prepare('INSERT INTO users (id, github_username, tier) VALUES (?, ?, ?)').run(id, id, 'free');
      }
      sqlite.prepare("INSERT INTO orgs (id, slug, name, plan) VALUES ('org_acme', 'acme', 'Acme', 'pro')").run();
      sqlite.prepare("INSERT INTO org_members (org_id, user_id, role) VALUES ('org_acme', 'alice', 'owner'), ('org_acme', 'bob', 'member')").run();
      sqlite.prepare("INSERT INTO orgs (id, slug, name, plan) VALUES ('org_big', 'big', 'Big', 'unlimited')").run();
      sqlite.prepare("INSERT INTO org_members (org_id, user_id, role) VALUES ('org_big', 'dana', 'owner')").run();
      const seedKey = async (key: string, userId: string, orgId: string | null) => {
        sqlite.prepare('INSERT INTO api_keys (key_hash, user_id, org_id, key_prefix) VALUES (?, ?, ?, ?)')
          .run(await hashApiKey(key), userId, orgId, key.slice(0, 12));
      };
      await seedKey(ALICE, 'alice', 'org_acme');
      await seedKey(BOB, 'bob', 'org_acme');
      await seedKey(CAROL, 'carol', null);
      await seedKey(UNLIMITED, 'dana', 'org_big');
    });

    it('lets any member of the owning org change the presentation, and nobody else', async () => {
      const site = await publishDemo({ presentation: 'mobile' }, undefined, undefined, ALICE);
      expect(await (await request(`/s/${site.id}/`, { headers: navigation() })).text()).toContain('data-mode="mobile"');

      const byMember = await api(`/sites/${site.id}/settings`, { method: 'PATCH', key: BOB, body: { presentation: 'desktop' } });
      expect(byMember.status).toBe(200);
      expect(await byMember.json()).toMatchObject({ siteId: site.id, settings: { presentation: 'desktop' } });
      expect(await (await request(`/s/${site.id}/`, { headers: navigation() })).text()).toContain('data-mode="desktop"');
      expect(await (await api(`/sites/${site.id}`, { key: BOB })).json()).toMatchObject({ settings: { presentation: 'desktop' } });

      const byOutsider = await api(`/sites/${site.id}/settings`, { method: 'PATCH', key: CAROL, body: { presentation: 'none' } });
      expect(byOutsider.status).toBe(404);
      expect(await byOutsider.json()).toMatchObject({ code: 'site_not_found' });
      expect(await (await request(`/s/${site.id}/`, { headers: navigation() })).text()).toContain('data-mode="desktop"');
    });

    it('allows presentation on the unlimited plan', async () => {
      const site = await publishDemo({ presentation: 'tablet' }, undefined, undefined, UNLIMITED);
      expect(await (await request(`/s/${site.id}/`, { headers: navigation() })).text()).toContain('data-mode="tablet"');
      const patched = await api(`/sites/${site.id}/settings`, { method: 'PATCH', key: UNLIMITED, body: { presentation: 'mobile' } });
      expect(patched.status).toBe(200);
    });
  });

  describe('helpers', () => {
    it('recognises navigations from Sec-Fetch-Dest, falling back to Accept', () => {
      expect(isDocumentNavigation(new Headers({ 'Sec-Fetch-Dest': 'document' }))).toBe(true);
      expect(isDocumentNavigation(new Headers({ 'Sec-Fetch-Dest': 'iframe', Accept: 'text/html' }))).toBe(false);
      expect(isDocumentNavigation(new Headers({ 'Sec-Fetch-Dest': 'empty' }))).toBe(false);
      expect(isDocumentNavigation(new Headers({ Accept: 'text/html,*/*' }))).toBe(true);
      expect(isDocumentNavigation(new Headers({ Accept: '*/*' }))).toBe(false);
      expect(isDocumentNavigation(new Headers())).toBe(false);
    });

    it('recognises inline frame-busting scripts and ignores ordinary uses of top', () => {
      for (const script of [
        'if (self === top) { a.parentNode.removeChild(a); } else { top.location = self.location; }',
        'if(top!=self)top.location.href=self.location.href',
        'if (window.top !== window.self) document.body.innerHTML = ""',
        'if (window !== window.top) {}',
        'parent.location = location',
      ]) expect(FRAME_BUST_PATTERN.test(script)).toBe(true);
      for (const script of ['const top = 3; let x = top + 1', 'document.body.scrollTop = 0', 'el.style.top = "0px"', 'if (a === b) {}']) {
        expect(FRAME_BUST_PATTERN.test(script)).toBe(false);
      }
    });

    it('picks French or English by preference order', () => {
      expect(pickLocale(null)).toBe('en');
      expect(pickLocale('fr-CA')).toBe('fr');
      expect(pickLocale('en-GB,fr;q=0.9')).toBe('en');
      expect(pickLocale('de,fr;q=0.4,en;q=0.3')).toBe('fr');
      expect(pickLocale('fr;q=0,en')).toBe('en');
      expect(pickLocale('es')).toBe('en');
    });

  });

  async function publishDemo(
    settings: Record<string, unknown>,
    access?: Record<string, unknown>,
    channel?: string,
    key: string = FREE_KEY,
  ): Promise<{ id: string; slug: string }> {
    const files: Array<[string, string]> = [
      ['index.html', INDEX_HTML],
      ['about.html', ABOUT_HTML],
      ['app.js', APP_JS],
      ['logo.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>'],
    ];
    const created = await api('/sites', {
      method: 'POST',
      key,
      body: {
        rootPath: 'index.html',
        fileCount: files.length,
        totalBytes: files.reduce((sum, [, body]) => sum + Buffer.byteLength(body), 0),
        ...(channel ? { channel } : {}),
      },
    });
    expect(created.status).toBe(201);
    const draft = await created.json() as { id: string; token: string; slug: string };
    for (const [path, body] of files) {
      const uploaded = await request(`/sites/${draft.id}/files?path=${encodeURIComponent(path)}`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${key}`,
          'X-Site-Token': draft.token,
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(Buffer.byteLength(body)),
        },
        body,
      });
      expect(uploaded.status).toBe(200);
    }
    const published = await api(`/sites/${draft.id}/publish`, {
      method: 'POST',
      key,
      headers: { 'X-Site-Token': draft.token },
      body: { settings, ...(access ? { access } : {}) },
    });
    expect(published.status).toBe(200);
    return { id: draft.id, slug: draft.slug };
  }

  async function settingsOf(id: string) {
    return ((await (await api(`/sites/${id}`)).json()) as { settings: Record<string, unknown> }).settings;
  }

  async function replaceDemo(id: string, body: Record<string, unknown>, key: string = FREE_KEY) {
    const created = await api(`/sites/${id}/replacements`, {
      method: 'POST',
      key,
      body: { rootPath: 'index.html', fileCount: 1, totalBytes: Buffer.byteLength(INDEX_HTML) },
    });
    expect(created.status).toBe(201);
    const draft = await created.json() as { id: string; token: string };
    const uploaded = await request(`/sites/${draft.id}/files?path=index.html`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${key}`,
        'X-Site-Token': draft.token,
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(Buffer.byteLength(INDEX_HTML)),
      },
      body: INDEX_HTML,
    });
    expect(uploaded.status).toBe(200);
    const published = await api(`/sites/${id}/replacements/${draft.id}/publish`, {
      method: 'POST',
      key,
      headers: { 'X-Site-Token': draft.token },
      body,
    });
    expect(published.status).toBe(200);
  }

  async function api(
    path: string,
    options: { method?: string; headers?: Record<string, string>; body?: unknown; key?: string | null } = {},
  ) {
    const key = options.key === undefined ? FREE_KEY : options.key;
    const headers: Record<string, string> = { ...(options.headers || {}) };
    if (key) headers.Authorization = `Bearer ${key}`;
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    return request(path, {
      method: options.method || 'GET',
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
  }

  function request(path: string, init?: RequestInit) {
    return fetchWith(env, `http://localhost:8787${path}`, undefined, init);
  }

  async function fetchWith(target: Env, url: string, headers?: Record<string, string>, init: RequestInit = {}) {
    const waits: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: (promise: Promise<unknown>) => waits.push(Promise.resolve(promise).catch(() => undefined)),
      passThroughOnException: () => {},
    } as unknown as ExecutionContext;
    const response = await worker.fetch(new Request(url, headers ? { ...init, headers } : init), target, ctx);
    await Promise.all(waits);
    return response;
  }

});

const CONTROL_MARKUP = ['vs-bar', 'data-vs-mode', 'vs-qr', 'vs-exit', 'vs-rotate', 'seg-btn', 'requestFullscreen',
  'Open on my phone', 'Ouvrir sur mon téléphone', 'Full screen', 'Plein écran', 'Tablette', 'Ordinateur'];

function expectNoControls(html: string): void {
  for (const marker of CONTROL_MARKUP) expect(html).not.toContain(marker);
  expect(html).not.toMatch(/<button\b/);
  expect(html).not.toMatch(/<dialog\b/);
}

function configOf(html: string): Record<string, unknown> {
  return JSON.parse(html.match(/<script type="application\/json" id="vs-config">([\s\S]*?)<\/script>/)![1]);
}

class MemoryBucket {
  private objects = new Map<string, Uint8Array>();

  async put(key: string, value: ReadableStream | ArrayBuffer | Uint8Array | string) {
    this.objects.set(key, new Uint8Array(await new Response(value as BodyInit).arrayBuffer()));
    return {};
  }

  async get(key: string) {
    const bytes = this.objects.get(key);
    return bytes ? { body: new Response(bytes).body } : null;
  }

  async head(key: string) {
    return this.objects.has(key) ? {} : null;
  }

  async delete(keys: string | string[]) {
    for (const key of Array.isArray(keys) ? keys : [keys]) this.objects.delete(key);
  }
}
