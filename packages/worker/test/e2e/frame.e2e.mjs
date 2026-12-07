#!/usr/bin/env node
/**
 * End-to-end check of opt-in device frames against a local worker. Not part
 * of `npm test`: it needs a running `wrangler dev` with a migrated local D1,
 * the `playwright` package (not a repo dependency; install it next to this
 * script or globally) and its Chromium.
 *
 *   cd packages/worker
 *   npx wrangler d1 migrations apply vanish-db --local
 *   npx wrangler dev --port 8787 --var BASE_URL:http://localhost:8787 &
 *   node test/e2e/frame.e2e.mjs ./screenshots
 *
 * Publishes a site without --present (and one with --present mobile) through
 * the CLI, then checks in Chromium: the plain page by default, the three
 * `?frame=` frames with no toolbar, `?frame=` kept in the address bar during
 * in-frame navigation, a page reading its own `?tab=` query, phones and small
 * windows getting the page, and one visit per human visit.
 */
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const API = process.env.VANISH_API_URL || 'http://localhost:8787';
const outDir = process.argv[2] || 'screenshots';
mkdirSync(outDir, { recursive: true });
const workerDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const repoDir = resolve(workerDir, '..', '..');
const work = mkdtempSync(join(tmpdir(), 'vanish-frame-'));
const log = (msg) => console.log('✓ ' + msg);

// A regular desktop browser: Playwright's own user agent counts as automated (page, no frame, no visit).
const DESKTOP_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';

const apiKey = 'vnsh_' + randomBytes(32).toString('base64url').slice(0, 43);
const userId = 'u_frame_' + randomBytes(4).toString('hex');
const sqlFile = join(work, 'seed.sql');
writeFileSync(sqlFile, [
  `INSERT INTO users (id, github_username, tier) VALUES ('${userId}', '${userId}', 'pro');`,
  `INSERT INTO api_keys (key_hash, user_id, key_prefix, name, source) VALUES ('${createHash('sha256').update(apiKey).digest('hex')}', '${userId}', '${apiKey.slice(0, 15)}', 'e2e', 'web');`,
].join('\n'));
execFileSync('npx', ['wrangler', 'd1', 'execute', 'vanish-db', '--local', '--file', sqlFile], { cwd: workerDir, stdio: 'pipe' });

const site = join(work, 'site');
mkdirSync(site);
const style = 'body{margin:0;font:18px/1.5 system-ui;background:#0f766e;color:#fff;min-height:100vh;display:grid;place-items:center;text-align:center}a{color:#fff}';
writeFileSync(join(site, 'index.html'), `<!doctype html><html><head><meta name="viewport" content="width=device-width"><title>Orion app</title><style>${style}</style></head>
<body><main><h1 id="tab">Home</h1><p id="query"></p><p><a id="tab3" href="?tab=3">Tab 3</a> · <a id="about" href="about.html">About</a> · <a id="top" href="about.html?from=top" target="_top">Open about</a></p></main>
<script>var q=new URLSearchParams(location.search);document.getElementById('tab').textContent=q.get('tab')?'Tab '+q.get('tab'):'Home';document.getElementById('query').textContent='search: '+(location.search||'(none)');</script></body></html>`);
writeFileSync(join(site, 'about.html'), `<!doctype html><html><head><meta name="viewport" content="width=device-width"><title>About Orion</title><style>${style.replace('#0f766e', '#7c3aed')}</style></head>
<body><main><h1>About</h1><p><a id="home" href="index.html?tab=2">Back to tab 2</a></p></main></body></html>`);

function publish(extra) {
  const out = execFileSync('npx', ['tsx', 'packages/cli/src/index.ts', 'site', site, '--root', 'index.html', '--json', '--no-clipboard', ...extra], {
    cwd: repoDir,
    env: { ...process.env, VANISH_API_URL: API, VANISH_API_KEY: apiKey },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).toString();
  return JSON.parse(out.slice(out.indexOf('{')));
}
async function api(path) {
  const res = await fetch(API + path, { headers: { Authorization: `Bearer ${apiKey}` } });
  return res.json();
}
const visits = async (id) => (await api(`/sites/${id}/visits?days=1`)).total;

const plain = publish([]);
const presented = publish(['--present', 'mobile']);
assert.equal((await api(`/sites/${plain.id}`)).settings.presentation, 'none');
assert.equal((await api(`/sites/${presented.id}`)).settings.presentation, 'mobile');
log(`published ${plain.url} (no --present: presentation none) and ${presented.url} (--present mobile)`);

const browser = await chromium.launch();
async function open(viewport, userAgent = DESKTOP_UA, extra = {}) {
  const context = await browser.newContext({ viewport, userAgent, ...extra });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  return { context, page, errors };
}
const isShell = (page) => page.evaluate(() => document.documentElement.hasAttribute('data-vanish-showcase'));
async function noControls(page) {
  assert.equal(await page.locator('button, dialog, [data-vs-mode], #vs-bar').count(), 0, 'shell has no controls');
}
const shot = (page, name) => page.screenshot({ path: join(outDir, `${name}.png`) });
const frameOf = (page) => page.frameLocator('#vs-frame');
const frameUrl = (page) => page.evaluate(() => document.getElementById('vs-frame').contentWindow.location.href);
const settle = () => new Promise((r) => setTimeout(r, 400));

let expectedPlain = 0;
let expectedPresented = 0;

// 1. Default: the plain page, no frame, no toolbar.
{
  const { context, page, errors } = await open({ width: 1440, height: 900 });
  await page.goto(plain.url);
  assert.equal(await isShell(page), false);
  assert.equal(await page.textContent('#tab'), 'Home');
  await page.goto(`${plain.url}?tab=2`);
  assert.equal(await isShell(page), false);
  assert.equal(await page.textContent('#tab'), 'Tab 2');
  expectedPlain += 2;
  await shot(page, 'default-plain-1440');
  assert.deepEqual(errors, []);
  await context.close();
  log('no --present: the page itself, with and without its own query string');
}

// 2. ?frame=mobile|tablet|desktop on a site without a presentation.
for (const device of ['mobile', 'tablet', 'desktop']) {
  const { context, page, errors } = await open({ width: 1440, height: 900 });
  await page.goto(`${plain.url}?frame=${device}`);
  assert.equal(await isShell(page), true);
  assert.equal(await page.getAttribute('html', 'data-mode'), device);
  await noControls(page);
  await frameOf(page).locator('#tab').waitFor();
  assert.equal(await frameOf(page).locator('#tab').textContent(), 'Home');
  assert.equal(new URL(await frameUrl(page)).searchParams.has('frame'), false, 'framed page never sees ?frame');
  await settle();
  assert.equal(new URL(page.url()).searchParams.get('frame'), device);
  expectedPlain += 1;
  await shot(page, `frame-${device}-1440`);
  assert.deepEqual(errors, []);
  await context.close();
  log(`?frame=${device}: ${device} frame, no toolbar or buttons`);
}

// 3. In-frame navigation keeps ?frame= in the address bar; a page reading its own ?tab= works.
{
  const { context, page, errors } = await open({ width: 1440, height: 900 });
  await page.goto(`${plain.url}?tab=2&frame=mobile`);
  const frame = frameOf(page);
  await frame.locator('#tab').waitFor();
  assert.equal(await frame.locator('#tab').textContent(), 'Tab 2');
  assert.equal(await frame.locator('#query').textContent(), 'search: ?tab=2');
  expectedPlain += 1;

  await frame.locator('#tab3').click();
  await page.waitForFunction(() => new URL(location.href).searchParams.get('tab') === '3');
  assert.equal(await frame.locator('#tab').textContent(), 'Tab 3');
  assert.equal(await frame.locator('#query').textContent(), 'search: ?tab=3');
  let top = new URL(page.url());
  assert.equal(top.searchParams.get('frame'), 'mobile');
  assert.equal(top.search, '?tab=3&frame=mobile');

  await frame.locator('#about').click();
  await page.waitForFunction(() => location.pathname.endsWith('/about.html'));
  top = new URL(page.url());
  assert.equal(top.search, '?frame=mobile');
  assert.equal(await page.title(), 'About Orion');
  await shot(page, 'frame-mobile-navigated-1440');

  await frame.locator('#home').click();
  await page.waitForFunction(() => new URL(location.href).searchParams.get('tab') === '2');
  assert.equal(new URL(page.url()).search, '?tab=2&frame=mobile');
  assert.equal(new URL(await frameUrl(page)).search, '?tab=2');

  // The page's own query string reaches the framed page byte for byte.
  await page.goto(`${plain.url}?q=a%20b&frame=mobile&r=c+d`);
  await frame.locator('#query').waitFor();
  assert.equal(await frame.locator('#query').textContent(), 'search: ?q=a%20b&r=c+d');
  await settle();
  assert.equal(new URL(page.url()).search, '?q=a%20b&r=c+d&frame=mobile');
  expectedPlain += 1;

  // A same-site target=_top link keeps the frame the link asked for.
  await frame.locator('#top').click();
  await page.waitForURL((url) => url.pathname.endsWith('/about.html'));
  await frame.locator('#home').waitFor();
  assert.equal(await page.getAttribute('html', 'data-mode'), 'mobile');
  assert.equal(new URL(page.url()).search, '?from=top&frame=mobile');
  assert.equal(new URL(await frameUrl(page)).search, '?from=top');
  expectedPlain += 1;

  // Reloading the copied address reopens the same frame and screen.
  await page.goto(`${plain.url}?tab=2&frame=mobile`);
  expectedPlain += 1;
  await page.reload();
  await frame.locator('#tab').waitFor();
  assert.equal(await page.getAttribute('html', 'data-mode'), 'mobile');
  assert.equal(await frame.locator('#tab').textContent(), 'Tab 2');
  expectedPlain += 1;
  assert.deepEqual(errors, []);
  await context.close();
  log('in-frame navigation and target=_top links keep ?frame=mobile in the address bar; the page\'s own ?tab= and encoding reach it unchanged');
}

// 4. ?frame=0 and unknown values: the page.
{
  const { context, page } = await open({ width: 1440, height: 900 });
  for (const query of ['?frame=0', '?frame=x', '?vanish-raw=1']) {
    await page.goto(plain.url + query);
    assert.equal(await isShell(page), false, query);
    expectedPlain += 1;
  }
  await page.goto(`${presented.url}?frame=0`);
  assert.equal(await isShell(page), false);
  expectedPresented += 1;
  await context.close();
  log('?frame=0, ?vanish-raw=1 and ?frame=x serve the page');
}

// 5. Stored presentation: framed without a toolbar; the link wins.
{
  const { context, page } = await open({ width: 1440, height: 900 });
  await page.goto(presented.url);
  assert.equal(await page.getAttribute('html', 'data-mode'), 'mobile');
  await noControls(page);
  await frameOf(page).locator('#tab').waitFor();
  await settle();
  assert.equal(new URL(page.url()).search, '');
  expectedPresented += 1;
  await shot(page, 'stored-mobile-1440');
  await page.goto(`${presented.url}?frame=desktop`);
  assert.equal(await page.getAttribute('html', 'data-mode'), 'desktop');
  await noControls(page);
  expectedPresented += 1;
  await context.close();
  log('stored mobile: phone frame without toolbar; ?frame=desktop wins');
}

// 6. Phones and small windows: the page.
{
  const phone = await open({ width: 390, height: 844 }, IPHONE_UA, { isMobile: true, hasTouch: true, deviceScaleFactor: 3 });
  await phone.page.goto(`${plain.url}?frame=mobile`);
  assert.equal(await isShell(phone.page), false);
  assert.equal(await phone.page.textContent('#tab'), 'Home');
  await shot(phone.page, 'iphone-390x844-frame-mobile');
  await phone.page.goto(presented.url);
  assert.equal(await isShell(phone.page), false);
  expectedPlain += 1;
  expectedPresented += 1;
  await phone.context.close();

  const small = await open({ width: 390, height: 844 });
  await small.page.goto(`${plain.url}?frame=tablet`);
  // A desktop browser in a 390x844 window: the shell shows the page full-bleed, with no frame.
  assert.equal(await small.page.getAttribute('html', 'data-mode'), 'bare');
  const box = await small.page.locator('#vs-frame').boundingBox();
  assert.deepEqual([box.x, box.y, box.width, box.height], [0, 0, 390, 844]);
  expectedPlain += 1;
  await shot(small.page, 'desktop-window-390x844-frame-tablet');
  await small.context.close();
  log('iPhone gets the page for ?frame=mobile and stored mobile; a 390x844 window shows the page full-bleed');
}

// 7. One visit per human visit.
await settle();
assert.equal(await visits(plain.id), expectedPlain, 'plain site visits');
assert.equal(await visits(presented.id), expectedPresented, 'presented site visits');
log(`visits: ${expectedPlain} and ${expectedPresented}, one per top-level visit, framed loads and in-frame navigation not counted`);

await browser.close();
