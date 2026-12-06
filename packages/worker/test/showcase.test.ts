import { DatabaseSync } from 'node:sqlite';
import jsQR from 'jsqr';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import worker from '../src/index.js';
import { hashApiKey } from '../src/lib/api-key.js';
import { encodeQr, qrSvg } from '../src/lib/qr.js';
import { isDocumentNavigation, pickLocale } from '../src/lib/showcase.js';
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

      const page = await request(`/s/${site.id}/`, { headers: iframeLoad() });
      expect(page.status).toBe(200);
      expect(await page.text()).toBe(INDEX_HTML);
      expect(page.headers.get('Vary')).toBe('Sec-Fetch-Dest');
      expect(page.headers.get('Cache-Control')).toBe('public, max-age=300');
    });

    it('frames deep links and keeps every non-HTML resource untouched', async () => {
      const site = await publishDemo({ presentation: 'tablet' });

      const deep = await request(`/s/${site.id}/about.html?step=2`, { headers: navigation() });
      const deepHtml = await deep.text();
      expect(deepHtml).toContain('data-mode="tablet"');
      expect(deepHtml).toContain(`localhost:8787/s/${site.id}/about.html?step=2`);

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

    it('always returns the real page for ?vanish-raw=1, fetch() and script requests', async () => {
      const site = await publishDemo({ presentation: 'desktop' });

      const raw = await request(`/s/${site.id}/?vanish-raw=1`, { headers: navigation() });
      expect(await raw.text()).toBe(INDEX_HTML);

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

    it('localises the chrome from Accept-Language', async () => {
      const site = await publishDemo({ presentation: 'mobile' });
      const fr = await (await request(`/s/${site.id}/`, { headers: navigation({ 'Accept-Language': 'fr-FR,fr;q=0.9,en;q=0.8' }) })).text();
      expect(fr).toContain('<html lang="fr"');
      expect(fr).toContain('Ouvrir sur mon téléphone');
      expect(fr).toContain('Plein écran');
      expect(fr).toContain('title="Aperçu de la page"');

      const en = await (await request(`/s/${site.id}/`, { headers: navigation({ 'Accept-Language': 'de-DE,en;q=0.5' }) })).text();
      expect(en).toContain('<html lang="en"');
      expect(en).toContain('Open on my phone');
    });

    it('embeds a server-side QR code that decodes to the raw URL', async () => {
      const site = await publishDemo({ presentation: 'mobile' });
      const html = await (await request(`/s/${site.id}/about.html`, { headers: navigation() })).text();
      const svg = html.match(/<div class="qr-code">(<svg[\s\S]*?<\/svg>)<\/div>/)?.[1];
      expect(svg).toBeDefined();
      expect(decodeSvgQr(svg!)).toBe(`http://localhost:8787/s/${site.id}/about.html?vanish-raw=1`);
    });

    it('keeps the QR scannable for long URLs and never fails the navigation', async () => {
      const site = await publishDemo({ presentation: 'mobile' });
      const longQuery = `?state=${'x'.repeat(3000)}`;
      const response = await request(`/s/${site.id}/about.html${longQuery}`, { headers: navigation() });
      expect(response.status).toBe(200);
      const html = await response.text();
      const svg = html.match(/<div class="qr-code">(<svg[\s\S]*?<\/svg>)<\/div>/)![1];
      expect(decodeSvgQr(svg)).toBe(`http://localhost:8787/s/${site.id}/about.html?vanish-raw=1`);
    });

    it('serves the page itself to link-preview bots', async () => {
      const site = await publishDemo({ presentation: 'mobile' });
      for (const ua of ['Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)', 'facebookexternalhit/1.1', 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)']) {
        const response = await request(`/s/${site.id}/`, { headers: { Accept: 'text/html', 'User-Agent': ua } });
        expect(await response.text()).toBe(INDEX_HTML);
      }
    });

    it('shows the access gate first, then the shell, and authorises the iframe with the same cookie', async () => {
      const site = await publishDemo({ presentation: 'mobile' }, { mode: 'password', password: 'jury-password' });

      const gate = await request(`/s/${site.id}/`, { headers: navigation() });
      expect(gate.headers.get('X-Vanish-Access')).toBe('password-required');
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
      expect(anonymousFrame.headers.get('X-Vanish-Access')).toBe('password-required');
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
      const sub = await fetchWith(hosted, `https://${site.slug}.vanish.sh/`, navigation({ Host: `${site.slug}.vanish.sh` }));
      expect(await sub.text()).toContain('data-vanish-showcase');

      const custom = await fetchWith(hosted, 'https://demo.client.example/about.html', navigation({ Host: 'demo.client.example' }));
      const html = await custom.text();
      expect(html).toContain('data-vanish-showcase');
      const svg = html.match(/<div class="qr-code">(<svg[\s\S]*?<\/svg>)<\/div>/)![1];
      expect(decodeSvgQr(svg)).toBe('https://demo.client.example/about.html?vanish-raw=1');

      const customFrame = await fetchWith(hosted, 'https://demo.client.example/about.html', iframeLoad({ Host: 'demo.client.example' }));
      expect(await customFrame.text()).toBe(ABOUT_HTML);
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

    it('picks French or English by preference order', () => {
      expect(pickLocale(null)).toBe('en');
      expect(pickLocale('fr-CA')).toBe('fr');
      expect(pickLocale('en-GB,fr;q=0.9')).toBe('en');
      expect(pickLocale('de,fr;q=0.4,en;q=0.3')).toBe('fr');
      expect(pickLocale('fr;q=0,en')).toBe('en');
      expect(pickLocale('es')).toBe('en');
    });

    it('encodes QR codes that a real decoder reads back, across versions', () => {
      for (const length of [1, 20, 60, 140, 400, 1200]) {
        const text = `https://x.example/é?vanish-raw=1#${'a'.repeat(length)}`;
        expect(decodeSvgQr(qrSvg(text))).toBe(text);
      }
      expect(encodeQr('https://abc.vanish.sh/?vanish-raw=1').size).toBe(29);
    });
  });

  async function publishDemo(
    settings: Record<string, unknown>,
    access?: Record<string, unknown>,
    channel?: string,
  ): Promise<{ id: string; slug: string }> {
    const files: Array<[string, string]> = [
      ['index.html', INDEX_HTML],
      ['about.html', ABOUT_HTML],
      ['app.js', APP_JS],
      ['logo.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>'],
    ];
    const created = await api('/sites', {
      method: 'POST',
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
          Authorization: `Bearer ${FREE_KEY}`,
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
      headers: { 'X-Site-Token': draft.token },
      body: { settings, ...(access ? { access } : {}) },
    });
    expect(published.status).toBe(200);
    return { id: draft.id, slug: draft.slug };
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

/** Rasterises the module path of an inline QR SVG and decodes it with jsQR. */
function decodeSvgQr(svg: string): string | null {
  const dim = Number(svg.match(/viewBox="0 0 (\d+) \1"/)![1]);
  const d = svg.match(/ d="([^"]+)"/)![1];
  const scale = 4;
  const width = dim * scale;
  const pixels = new Uint8ClampedArray(width * width * 4).fill(255);
  for (const [, x, y, w] of d.matchAll(/M(\d+) (\d+)h(\d+)v1h-\d+z/g)) {
    for (let py = Number(y) * scale; py < (Number(y) + 1) * scale; py++) {
      for (let px = Number(x) * scale; px < (Number(x) + Number(w)) * scale; px++) {
        const i = (py * width + px) * 4;
        pixels[i] = pixels[i + 1] = pixels[i + 2] = 0;
      }
    }
  }
  return jsQR(pixels, width, width)?.data ?? null;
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

  async delete(keys: string | string[]) {
    for (const key of Array.isArray(keys) ? keys : [keys]) this.objects.delete(key);
  }
}
