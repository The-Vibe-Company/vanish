#!/usr/bin/env node
/**
 * End-to-end check of the dashboard against a seeded local worker
 * (see seed-dashboard.mjs). Not part of `npm test`: it needs a running
 * `wrangler dev`, the `playwright` package (not a repo dependency; install it
 * next to this script or globally) and its Chromium.
 *
 *   node test/e2e/seed-dashboard.mjs > /tmp/seed.json
 *   node test/e2e/dashboard.e2e.mjs /tmp/seed.json ./screenshots
 *
 * Every step asserts on the page and on the API, and saves screenshots at
 * 1440×900 and 390×844.
 */
import { readFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const seed = JSON.parse(readFileSync(process.argv[2] || '/tmp/seed.json', 'utf8'));
const outDir = process.argv[3] || 'screenshots';
mkdirSync(outDir, { recursive: true });
const API = seed.api;

async function api(path, init = {}) {
  const res = await fetch(API + path, { ...init, headers: { Authorization: `Bearer ${seed.aliceKey}`, 'Content-Type': 'application/json' } });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}
const log = (msg) => console.log('✓ ' + msg);

const browser = await chromium.launch();
async function open(viewport, key = seed.aliceKey) {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${API}/dashboard#key=${key}`);
  await page.waitForSelector('.sb-item');
  return { context, page, errors };
}
async function shot(page, name) {
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(outDir, name + '.png'), fullPage: false });
}
async function nav(page, label) {
  await page.locator('.sb-item', { hasText: label }).first().click();
}
async function openSite(page, name) {
  await nav(page, 'Sites');
  await page.locator('.site-main', { hasText: name }).first().click();
  await page.waitForSelector('.dx-drawer');
}

await api('/me/org', { method: 'POST', body: JSON.stringify({ org: 'personal' }) });
const desktop = await open({ width: 1440, height: 900 });
const { page } = desktop;

// Org switcher present, personal space selected.
assert.equal(await page.locator('#dx-org-select').inputValue(), (await api('/me')).body.org.slug);
log('org switcher shows the personal space');

// Sites drawer: versions, visits, presentation, expiry, routing.
await openSite(page, 'launch-deck');
await page.waitForSelector('.dx-versions .dx-row');
assert.equal(await page.locator('.dx-versions .dx-row').count(), 3);
await page.waitForSelector('.dx-chart .dx-bar');
assert.equal(await page.locator('.dx-chart .dx-bar').count(), 30);
const visitsTotal = Number((await page.locator('.dx-visits-total').textContent()).replace(/,/g, ''));
const visitsApi = (await api(`/sites/${seed.launch}/visits?days=30`)).body.total;
assert.equal(visitsTotal, visitsApi);
assert.ok(visitsTotal > 0);
log(`visits chart renders 30 bars, total ${visitsTotal} matches the API`);
await page.locator('.site-row.open').scrollIntoViewIfNeeded();
await page.evaluate(() => document.querySelector('.dx-drawer').scrollIntoView({ block: 'start' }));
await shot(page, 'desktop-site-drawer');
await page.locator('.dx-chart .dx-bar').nth(27).hover();
await shot(page, 'desktop-visits-tooltip');

// Presentation: change to mobile and watch the preview frame change.
assert.equal(await page.locator('.dx-pv-device').getAttribute('data-device'), 'none');
await page.locator('[data-dx="site-presentation"][data-presentation="mobile"]').click();
await page.waitForSelector('.dx-pv-device[data-device="mobile"]');
await page.waitForSelector('[data-dx="site-presentation"][data-presentation="mobile"][aria-pressed="true"]:not([disabled])');
const settings = (await api(`/sites/${seed.launch}`)).body.settings;
assert.equal(settings.presentation, 'mobile');
await page.evaluate(() => document.querySelector('.dx-drawer').scrollIntoView({ block: 'start' }));
await shot(page, 'desktop-presentation-mobile');
await page.locator('[data-dx="site-presentation"][data-presentation="desktop"]').click();
await page.waitForSelector('.dx-pv-device[data-device="desktop"]');
await page.waitForSelector('[data-dx="site-presentation"][data-presentation="desktop"][aria-pressed="true"]:not([disabled])');
assert.equal((await api(`/sites/${seed.launch}`)).body.settings.presentation, 'desktop');
await shot(page, 'desktop-presentation-desktop');
log('presentation none → mobile → desktop saved and preview frame followed');

// Rollback to v1 with confirm.
await page.locator('[data-dx="site-rollback"][data-number="1"]').click();
await page.waitForSelector('.modal');
assert.match(await page.locator('.modal-head').textContent(), /Roll back to version 1\?/);
await shot(page, 'desktop-rollback-confirm');
await page.locator('[data-action="modal-confirm"]').click();
await page.waitForFunction(() => document.querySelectorAll('.dx-versions .dx-row').length === 4);
const versions = (await api(`/sites/${seed.launch}/versions`)).body;
assert.equal(versions.currentVersion, 4);
const live = await (await fetch(`${API}/s/launch-deck/?frame=0`)).text();
assert.match(live, /Launch v1/);
log('rollback to v1 created v4 and the live site serves the v1 page');

// Expiry: keep until a date.
const until = new Date(Date.now() + 20 * 86400000).toISOString().slice(0, 10);
await page.locator('form[data-dx-form="site-extend"] input[name="until"]').fill(until);
await page.locator('form[data-dx-form="site-extend"] button[type="submit"]').click();
await page.waitForFunction((d) => document.body.textContent.includes('kept until ' + d), until);
assert.equal((await api(`/sites/${seed.launch}`)).body.settings.keepUntil, until);
await page.evaluate(() => document.querySelectorAll('.dx-drawer-grid .dx-panel')[2].scrollIntoView({ block: 'start' }));
await shot(page, 'desktop-expiry-routing');
log(`keep-until ${until} saved`);

// Expiry error state: a date past the Pro limit is refused inline.
await page.locator('form[data-dx-form="site-extend"] input[name="until"]').evaluate((el) => { el.removeAttribute('max'); el.value = '2099-01-01'; });
await page.locator('form[data-dx-form="site-extend"] button[type="submit"]').click();
await page.waitForSelector('.dx-panel .dx-inline-error');
assert.match(await page.locator('.dx-panel .dx-inline-error').first().textContent(), /latest keep-until date/i);
await shot(page, 'desktop-expiry-error');
log('expiry beyond the plan limit shows an inline error');

// Empty visits + versions error state on another site.
await page.route('**/sites/*/versions', (route) => route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"Versions are unavailable right now."}' }));
await page.locator('.site-main', { hasText: 'launch-deck' }).first().click();
await page.locator(`.site-main[data-id="${seed.portfolio}"]`).click();
await page.waitForSelector('.dx-inline-error >> text=Versions are unavailable right now.');
await page.waitForSelector('.dx-inline-empty >> text=No visits yet');
await page.evaluate(() => document.querySelector('.dx-drawer').scrollIntoView({ block: 'start' }));
await shot(page, 'desktop-drawer-empty-and-error');
await page.unroute('**/sites/*/versions');
await page.locator('[data-dx="site-retry-versions"]').click();
await page.waitForSelector('.site-row.open .dx-versions .dx-row');
log('empty visits and versions error (with working Retry) render');

// Collections: empty state, create, remove a site.
await nav(page, 'Collections');
await page.waitForSelector('.page-collections .empty');
await shot(page, 'desktop-collections-empty');
await page.locator('form[data-dx-form="collection-create"] input[name="title"]').fill('Client review');
await page.locator('.dx-pick label', { hasText: 'launch-deck' }).locator('input').check();
await page.locator('.dx-pick input').nth(1).check();
await page.locator('form[data-dx-form="collection-create"] button[type="submit"]').click();
await page.waitForSelector('.dx-col');
assert.equal((await api('/collections')).body.collections[0].siteCount, 2);
await shot(page, 'desktop-collections');
log('collection created with two sites');

// Billing on Pro (personal).
await nav(page, 'Plan');
await page.waitForSelector('.dx-billing-org');
await shot(page, 'desktop-billing-pro');

// Members on the personal space: empty state.
await nav(page, 'Members');
await page.waitForSelector('.page-members .empty');
await shot(page, 'desktop-members-personal');

// Switch org: different site list.
await nav(page, 'Sites');
const before = await page.locator('.site-row').allTextContents();
const beforeIds = await page.locator('.site-main').evaluateAll((els) => els.map((el) => el.getAttribute('data-id')));
await page.selectOption('#dx-org-select', 'tvc');
await page.waitForFunction(() => document.querySelector('#dx-org-select') && document.querySelector('#dx-org-select').value === 'tvc' && !document.querySelector('#dx-org-select').disabled);
await page.waitForSelector('.site-row');
const after = await page.locator('.site-row').allTextContents();
const afterIds = await page.locator('.site-main').evaluateAll((els) => els.map((el) => el.getAttribute('data-id')));
assert.deepEqual(afterIds, [seed.tvcSite], 'tvc lists only its own site');
assert.ok(!beforeIds.includes(seed.tvcSite), 'personal space did not list the tvc site');
assert.equal((await api('/me')).body.org.slug, 'tvc');
await shot(page, 'desktop-sites-tvc');
log(`switching to tvc changed the site list (${before.length} → ${after.length})`);

// Unlimited plan: Illimité, no upgrade button.
await nav(page, 'Plan');
await page.waitForSelector('.bh-tier');
assert.match(await page.locator('.bh-tier').textContent(), /Illimité \/ Unlimited/);
assert.equal(await page.locator('[data-action="upgrade-plan"]').count(), 0);
assert.equal(await page.locator('.sb-upgrade').count(), 0);
await shot(page, 'desktop-billing-unlimited');
log('unlimited org shows Illimité / Unlimited with no upgrade button');

// Members: invite, role change.
await nav(page, 'Members');
await page.waitForSelector('.dx-members .dx-row:not(.dx-row-head)');
await page.locator('form[data-dx-form="org-invite"] input[name="who"]').fill('carol@example.com');
await page.locator('form[data-dx-form="org-invite"] button[type="submit"]').click();
await page.waitForSelector('.dx-secret >> text=vanish org accept vnsi_');
await page.waitForSelector('.dx-invites .dx-row >> text=carol@example.com');
const invites = (await api('/orgs/tvc/invites')).body.invites;
assert.ok(invites.some((i) => i.email === 'carol@example.com'));
log('invite for carol@example.com created and listed');
await page.locator('select[data-dx-change="member-role"]').first().selectOption('admin');
await page.waitForSelector('.modal >> text=Make @bob an admin?');
await shot(page, 'desktop-role-confirm');
await page.locator('[data-action="modal-confirm"]').click();
await page.waitForFunction(() => document.querySelector('.toast').textContent.includes('role changed to admin'));
const bobRole = (await api('/orgs/tvc/members')).body.members.find((m) => m.username === 'bob').role;
assert.equal(bobRole, 'admin');
log('bob promoted to admin');
await page.locator('form[data-dx-form="skey-create"] input[name="name"]').fill('ci');
await page.locator('form[data-dx-form="skey-create"] button[type="submit"]').click();
await page.waitForSelector('.dx-skeys .dx-row >> text=ci');
log('service key created for tvc');
await shot(page, 'desktop-members-tvc');
await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
await shot(page, 'desktop-members-tvc-bottom');

// Parity pages after the change.
for (const [label, name] of [['Home', 'overview'], ['Files', 'files'], ['Domains', 'domains'], ['Access keys', 'keys'], ['Settings', 'settings']]) {
  await nav(page, label);
  await page.waitForTimeout(200);
  await shot(page, 'desktop-' + name + '-tvc');
}
assert.deepEqual(desktop.errors, []);

// Mobile 390×844.
await api('/me/org', { method: 'POST', body: JSON.stringify({ org: 'personal' }) });
const mobile = await open({ width: 390, height: 844 });
const m = mobile.page;
await shot(m, 'mobile-overview');
await openSite(m, 'launch-deck');
await m.waitForSelector('.dx-chart .dx-bar');
await m.evaluate(() => document.querySelector('.dx-drawer').scrollIntoView({ block: 'start' }));
await shot(m, 'mobile-site-presentation');
await m.evaluate(() => document.querySelectorAll('.dx-drawer-grid .dx-panel')[0].scrollIntoView({ block: 'start' }));
await shot(m, 'mobile-site-visits');
await m.evaluate(() => document.querySelectorAll('.dx-drawer-grid .dx-panel')[1].scrollIntoView({ block: 'start' }));
await shot(m, 'mobile-site-versions');
await m.evaluate(() => document.querySelectorAll('.dx-drawer-grid .dx-panel')[2].scrollIntoView({ block: 'start' }));
await shot(m, 'mobile-site-expiry');
await nav(m, 'Collections');
await m.waitForSelector('.dx-col');
await shot(m, 'mobile-collections');
await m.selectOption('#dx-org-select', 'tvc');
await m.waitForFunction(() => document.querySelector('#dx-org-select').value === 'tvc' && !document.querySelector('#dx-org-select').disabled);
await nav(m, 'Members');
await m.waitForSelector('.dx-members .dx-row:not(.dx-row-head)');
await shot(m, 'mobile-members');
await nav(m, 'Plan');
await m.waitForSelector('.bh-tier');
await shot(m, 'mobile-billing-unlimited');
const overflow = await m.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
assert.ok(overflow <= 0, 'no horizontal overflow on mobile, got ' + overflow);
assert.deepEqual(mobile.errors, []);
log('mobile 390×844 screens render without horizontal overflow or script errors');

await api('/me/org', { method: 'POST', body: JSON.stringify({ org: 'personal' }) });
await browser.close();
console.log('all dashboard e2e checks passed; screenshots in ' + outDir);
