import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clearSiteCache } from '../src/lib/site-cache.js';
import worker from '../src/index.js';
import { hashApiKey } from '../src/lib/api-key.js';
import {
  DEFAULT_SITE_SETTINGS,
  getSiteSettings,
  upsertSiteSettings,
  validateSettingsInput,
} from '../src/lib/site-settings.js';
import type { Env, SiteSettings, Tier } from '../src/types.js';
import { createSqliteD1 } from './helpers/sqlite-d1.js';

const FREE_KEY = 'vnsh_free_settings_test_key';
const PRO_KEY = 'vnsh_pro_settings_test_key';
const OTHER_KEY = 'vnsh_other_settings_test_key';

describe('site settings contract and serveSite extraction', () => {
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
    };
    await seedUser('free-user', 'free', FREE_KEY);
    await seedUser('pro-user', 'pro', PRO_KEY);
    await seedUser('other-user', 'free', OTHER_KEY);
  });

  afterEach(() => {
    sqlite.close();
  });

  async function seedUser(id: string, tier: Tier, key: string) {
    sqlite.prepare('INSERT INTO users (id, github_username, tier) VALUES (?, ?, ?)').run(id, id, tier);
    sqlite.prepare('INSERT INTO api_keys (key_hash, user_id) VALUES (?, ?)').run(await hashApiKey(key), id);
  }

  describe('validateSettingsInput', () => {
    it('accepts valid partial and complete settings', () => {
      expect(validateSettingsInput({})).toEqual({ ok: true, value: {} });
      expect(validateSettingsInput({
        presentation: 'mobile',
        cleanUrls: false,
        spaFallback: true,
        rewrites: [
          { source: '/app/*', destination: '/index.html' },
          { source: '/home', destination: '/' },
        ],
        notFoundPath: './errors/404.html',
        keepUntil: '2027-06-30',
      })).toEqual({
        ok: true,
        value: {
          presentation: 'mobile',
          cleanUrls: false,
          spaFallback: true,
          rewrites: [
            { source: '/app/*', destination: '/index.html' },
            { source: '/home', destination: '/' },
          ],
          notFoundPath: 'errors/404.html',
          keepUntil: '2027-06-30',
        },
      });
      expect(validateSettingsInput({
        notFoundPath: null,
        keepUntil: '2027-06-30T12:30:00.000Z',
      })).toEqual({
        ok: true,
        value: {
          notFoundPath: null,
          keepUntil: '2027-06-30T12:30:00.000Z',
        },
      });
    });

    it('rejects non-objects, unknown keys, and invalid field values with typed codes', () => {
      expect(validateSettingsInput(null)).toMatchObject({ ok: false, code: 'invalid_settings' });
      expect(validateSettingsInput([])).toMatchObject({ ok: false, code: 'invalid_settings' });
      expect(validateSettingsInput('mobile')).toMatchObject({ ok: false, code: 'invalid_settings' });

      expect(validateSettingsInput({ unknownKey: true })).toMatchObject({ ok: false, code: 'unknown_settings_key' });
      expect(validateSettingsInput({ presentation: 'watch' })).toMatchObject({ ok: false, code: 'invalid_presentation' });
      expect(validateSettingsInput({ cleanUrls: 'yes' })).toMatchObject({ ok: false, code: 'invalid_clean_urls' });
      expect(validateSettingsInput({ spaFallback: 1 })).toMatchObject({ ok: false, code: 'invalid_spa_fallback' });

      expect(validateSettingsInput({ rewrites: 'bad' })).toMatchObject({ ok: false, code: 'invalid_rewrites' });
      expect(validateSettingsInput({ rewrites: [{ source: 'no-slash', destination: '/index.html' }] }))
        .toMatchObject({ ok: false, code: 'invalid_rewrites' });
      expect(validateSettingsInput({ rewrites: [{ source: '/a', destination: 'https://evil.example' }] }))
        .toMatchObject({ ok: false, code: 'invalid_rewrites' });
      expect(validateSettingsInput({ rewrites: [{ source: '/a', destination: '//evil.example/x' }] }))
        .toMatchObject({ ok: false, code: 'invalid_rewrites' });
      expect(validateSettingsInput({ rewrites: [{ source: '/.vanish/access', destination: '/index.html' }] }))
        .toMatchObject({ ok: false, code: 'invalid_rewrites' });
      expect(validateSettingsInput({ rewrites: [{ source: '/a', destination: '/b', extra: 1 }] }))
        .toMatchObject({ ok: false, code: 'invalid_rewrites' });
      expect(validateSettingsInput({ rewrites: [{ source: '/a/*/b', destination: '/b' }] }))
        .toMatchObject({ ok: false, code: 'invalid_rewrites' });
      expect(validateSettingsInput({ rewrites: [{ source: '/a/:name+', destination: '/b' }] }))
        .toMatchObject({ ok: false, code: 'invalid_rewrites' });
      expect(validateSettingsInput({
        rewrites: Array.from({ length: 101 }, (_, i) => ({ source: `/p${i}`, destination: '/index.html' })),
      })).toMatchObject({ ok: false, code: 'invalid_rewrites' });

      expect(validateSettingsInput({ notFoundPath: '/404.html' })).toMatchObject({ ok: false, code: 'invalid_not_found_path' });
      expect(validateSettingsInput({ notFoundPath: '../secret.html' })).toMatchObject({ ok: false, code: 'invalid_not_found_path' });
      expect(validateSettingsInput({ notFoundPath: '.vanish/404.html' })).toMatchObject({ ok: false, code: 'invalid_not_found_path' });

      expect(validateSettingsInput({ keepUntil: '2026-02-31' })).toMatchObject({ ok: false, status: 400, code: 'invalid_keep_until' });
      expect(validateSettingsInput({ keepUntil: '2026-12-06T25:00:00Z' })).toMatchObject({ ok: false, status: 400, code: 'invalid_keep_until' });
      expect(validateSettingsInput({ keepUntil: 'next-month' })).toMatchObject({ ok: false, status: 400, code: 'invalid_keep_until' });
    });

    it('enforces tier gating for presentation and keepUntil retention bounds', () => {
      const now = new Date('2026-12-06T12:00:00.000Z');

      // Anonymous: presentation disallowed (except 'none'), max retention 24h
      expect(validateSettingsInput({ presentation: 'none' }, { tier: 'anonymous', now }))
        .toEqual({ ok: true, value: { presentation: 'none' } });
      expect(validateSettingsInput({ presentation: 'mobile' }, { tier: 'anonymous', now }))
        .toMatchObject({ ok: false, status: 403, code: 'presentation_not_available' });
      expect(validateSettingsInput({ keepUntil: '2026-12-07T12:00:00.000Z' }, { tier: 'anonymous', now }))
        .toEqual({ ok: true, value: { keepUntil: '2026-12-07T12:00:00.000Z' } });
      expect(validateSettingsInput({ keepUntil: '2026-12-07T12:00:01.000Z' }, { tier: 'anonymous', now }))
        .toMatchObject({ ok: false, status: 403, code: 'keep_until_exceeds_retention' });
      expect(validateSettingsInput({ presentation: 'mobile', unknown: 1 }, { tier: 'anonymous', now }))
        .toMatchObject({ ok: false, status: 400, code: 'unknown_settings_key' });

      // Free: presentation allowed, max retention 48h
      expect(validateSettingsInput({ presentation: 'mobile', keepUntil: '2026-12-08T12:00:00.000Z' }, { tier: 'free', now }))
        .toEqual({ ok: true, value: { presentation: 'mobile', keepUntil: '2026-12-08T12:00:00.000Z' } });
      expect(validateSettingsInput({ keepUntil: '2026-12-08T12:00:01.000Z' }, { tier: 'free', now }))
        .toMatchObject({ ok: false, status: 403, code: 'keep_until_exceeds_retention' });

      // Pro: presentation allowed, max retention 365 days
      expect(validateSettingsInput({ presentation: 'desktop', keepUntil: '2027-12-06T12:00:00.000Z' }, { tier: 'pro', now }))
        .toEqual({ ok: true, value: { presentation: 'desktop', keepUntil: '2027-12-06T12:00:00.000Z' } });
      expect(validateSettingsInput({ keepUntil: '2027-12-07' }, { tier: 'pro', now }))
        .toMatchObject({ ok: false, status: 403, code: 'keep_until_exceeds_retention' });
    });
  });

  describe('HTTP settings lifecycle', () => {
    it('publishes with settings, returns them via GET /sites/:id and GET /sites, and preserves them across replacement', async () => {
      const created = await createSite(PRO_KEY, {
        rootPath: 'index.html',
        fileCount: 2,
        totalBytes: 32,
        settings: { presentation: 'mobile', cleanUrls: false },
      });
      expect(created.status).toBe(201);
      const draft = await created.json() as { id: string; token: string; slug: string; settings: SiteSettings };
      expect(draft.settings).toEqual({
        ...DEFAULT_SITE_SETTINGS,
        presentation: 'mobile',
        cleanUrls: false,
      });

      await uploadSiteFile(PRO_KEY, draft.id, draft.token, 'index.html', '<h1>v1</h1>');
      await uploadSiteFile(PRO_KEY, draft.id, draft.token, '404.html', '<h1>missing</h1>');

      const published = await api(PRO_KEY, `/sites/${draft.id}/publish`, {
        method: 'POST',
        headers: { 'X-Site-Token': draft.token },
        body: {
          settings: {
            spaFallback: true,
            notFoundPath: '404.html',
            keepUntil: '2027-06-30',
            rewrites: [{ source: '/demo/*', destination: '/index.html' }],
          },
        },
      });
      expect(published.status).toBe(200);
      const pubBody = await published.json() as { settings: SiteSettings };
      const expectedSettings: SiteSettings = {
        presentation: 'mobile',
        cleanUrls: false,
        spaFallback: true,
        rewrites: [{ source: '/demo/*', destination: '/index.html' }],
        notFoundPath: '404.html',
        keepUntil: '2027-06-30',
      };
      expect(pubBody.settings).toEqual(expectedSettings);

      const fetched = await api(PRO_KEY, `/sites/${draft.id}`);
      expect(fetched.status).toBe(200);
      expect(await fetched.json()).toMatchObject({ id: draft.id, settings: expectedSettings });

      const listed = await api(PRO_KEY, '/sites');
      expect(listed.status).toBe(200);
      expect(await listed.json()).toMatchObject({
        sites: [expect.objectContaining({ id: draft.id, settings: expectedSettings })],
      });

      // Replace site files without passing settings -> existing settings survive on same site id.
      const replacement = await api(PRO_KEY, `/sites/${draft.id}/replacements`, {
        method: 'POST',
        body: { rootPath: 'index.html', fileCount: 2, totalBytes: 27 },
      });
      expect(replacement.status).toBe(201);
      const repDraft = await replacement.json() as { id: string; token: string };
      await uploadSiteFile(PRO_KEY, repDraft.id, repDraft.token, 'index.html', '<h1>v2</h1>');
      await uploadSiteFile(PRO_KEY, repDraft.id, repDraft.token, '404.html', '<h1>missing</h1>');

      const repPublish = await api(PRO_KEY, `/sites/${draft.id}/replacements/${repDraft.id}/publish`, {
        method: 'POST',
        headers: { 'X-Site-Token': repDraft.token },
        body: {},
      });
      expect(repPublish.status).toBe(200);
      expect(await repPublish.json()).toMatchObject({ id: draft.id, settings: expectedSettings });

      const afterReplace = await api(PRO_KEY, `/sites/${draft.id}`);
      expect(afterReplace.status).toBe(200);
      expect(await afterReplace.json()).toMatchObject({ id: draft.id, settings: expectedSettings });

      // Replace again with a settings override -> merges onto existing settings.
      const replacement2 = await api(PRO_KEY, `/sites/${draft.id}/replacements`, {
        method: 'POST',
        body: { rootPath: 'index.html', fileCount: 1, totalBytes: 11 },
      });
      const repDraft2 = await replacement2.json() as { id: string; token: string };
      await uploadSiteFile(PRO_KEY, repDraft2.id, repDraft2.token, 'index.html', '<h1>v3</h1>');
      const repPublish2 = await api(PRO_KEY, `/sites/${draft.id}/replacements/${repDraft2.id}/publish`, {
        method: 'POST',
        headers: { 'X-Site-Token': repDraft2.token },
        body: { settings: { presentation: 'tablet', notFoundPath: null } },
      });
      expect(repPublish2.status).toBe(200);
      expect(await repPublish2.json()).toMatchObject({
        settings: { ...expectedSettings, presentation: 'tablet', notFoundPath: null },
      });
    });

    it('updates settings via PATCH /sites/:id/settings and enforces auth, ownership, and validation', async () => {
      const created = await createSite(FREE_KEY, { rootPath: 'index.html', fileCount: 1, totalBytes: 11 });
      const draft = await created.json() as { id: string; token: string; slug: string };
      await uploadSiteFile(FREE_KEY, draft.id, draft.token, 'index.html', '<h1>ok</h1>');
      await api(FREE_KEY, `/sites/${draft.id}/publish`, {
        method: 'POST',
        headers: { 'X-Site-Token': draft.token },
      });

      // Unauthenticated -> 401
      const unauth = await request(`/sites/${draft.id}/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ presentation: 'mobile' }),
      });
      expect(unauth.status).toBe(401);

      // User outside the owning org -> 404
      const forbidden = await api(OTHER_KEY, `/sites/${draft.id}/settings`, {
        method: 'PATCH',
        body: { presentation: 'mobile' },
      });
      expect(forbidden.status).toBe(404);

      // Unknown site -> 404
      const missing = await api(FREE_KEY, '/sites/does-not-exist/settings', {
        method: 'PATCH',
        body: { presentation: 'mobile' },
      });
      expect(missing.status).toBe(404);

      // Unknown key -> 400 with code
      const unknownKey = await api(FREE_KEY, `/sites/${draft.id}/settings`, {
        method: 'PATCH',
        body: { presentation: 'mobile', bogus: true },
      });
      expect(unknownKey.status).toBe(400);
      expect(await unknownKey.json()).toMatchObject({ code: 'unknown_settings_key' });

      // Invalid value -> 400 with code
      const badPresentation = await api(FREE_KEY, `/sites/${draft.id}/settings`, {
        method: 'PATCH',
        body: { presentation: 'projector' },
      });
      expect(badPresentation.status).toBe(400);
      expect(await badPresentation.json()).toMatchObject({ code: 'invalid_presentation' });

      // Malformed JSON -> 400 with invalid_json; JSON null -> 400 with invalid_settings
      const badJson = await request(`/sites/${draft.id}/settings`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${FREE_KEY}`, 'Content-Type': 'application/json' },
        body: '{not-json',
      });
      expect(badJson.status).toBe(400);
      expect(await badJson.json()).toMatchObject({ code: 'invalid_json' });

      const nullBody = await request(`/sites/${draft.id}/settings`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${FREE_KEY}`, 'Content-Type': 'application/json' },
        body: 'null',
      });
      expect(nullBody.status).toBe(400);
      expect(await nullBody.json()).toMatchObject({ code: 'invalid_settings' });

      // Valid PATCH by slug merges and persists (keepUntil within Free 48h retention)
      const withinFreeRetention = hoursFromNow(24);
      const patched = await api(FREE_KEY, `/sites/${draft.slug}/settings`, {
        method: 'PATCH',
        body: { presentation: 'desktop', keepUntil: withinFreeRetention },
      });
      expect(patched.status).toBe(200);
      expect(await patched.json()).toEqual({
        siteId: draft.id,
        settings: {
          ...DEFAULT_SITE_SETTINGS,
          presentation: 'desktop',
          keepUntil: withinFreeRetention,
        },
      });

      // Second partial PATCH preserves presentation while clearing keepUntil
      const patched2 = await api(FREE_KEY, `/sites/${draft.id}/settings`, {
        method: 'PATCH',
        body: { keepUntil: null, spaFallback: true },
      });
      expect(patched2.status).toBe(200);
      expect(await patched2.json()).toEqual({
        siteId: draft.id,
        settings: {
          ...DEFAULT_SITE_SETTINGS,
          presentation: 'desktop',
          spaFallback: true,
          keepUntil: null,
        },
      });

      const fetched = await api(FREE_KEY, `/sites/${draft.id}`);
      expect(await fetched.json()).toMatchObject({
        settings: {
          ...DEFAULT_SITE_SETTINGS,
          presentation: 'desktop',
          spaFallback: true,
          keepUntil: null,
        },
      });

      // Expired site -> 410
      sqlite.prepare('UPDATE sites SET expires_at = ? WHERE id = ?')
        .run('2020-01-01T00:00:00.000Z', draft.id);
      const expired = await api(FREE_KEY, `/sites/${draft.id}/settings`, {
        method: 'PATCH',
        body: { presentation: 'mobile' },
      });
      expect(expired.status).toBe(410);
      expect(await expired.json()).toMatchObject({ code: 'site_expired' });
    });

    it('rejects invalid settings on POST /sites, publish, and replacement publish without mutating state', async () => {
      const badCreate = await createSite(FREE_KEY, {
        rootPath: 'index.html',
        fileCount: 1,
        totalBytes: 11,
        settings: { presentation: 'invalid' },
      });
      expect(badCreate.status).toBe(400);
      expect(await badCreate.json()).toMatchObject({ code: 'invalid_presentation' });
      expect(sqlite.prepare('SELECT COUNT(*) AS n FROM sites').get()).toEqual({ n: 0 });

      const created = await createSite(FREE_KEY, { rootPath: 'index.html', fileCount: 1, totalBytes: 11 });
      const draft = await created.json() as { id: string; token: string };
      await uploadSiteFile(FREE_KEY, draft.id, draft.token, 'index.html', '<h1>ok</h1>');

      const badPublish = await api(FREE_KEY, `/sites/${draft.id}/publish`, {
        method: 'POST',
        headers: { 'X-Site-Token': draft.token },
        body: { settings: { unknown: 1 } },
      });
      expect(badPublish.status).toBe(400);
      expect(await badPublish.json()).toMatchObject({ code: 'unknown_settings_key' });
      expect(sqlite.prepare('SELECT published_at FROM sites WHERE id = ?').get(draft.id))
        .toEqual({ published_at: null });

      // Publish cleanly, then fail replacement publish with invalid settings.
      expect((await api(FREE_KEY, `/sites/${draft.id}/publish`, {
        method: 'POST',
        headers: { 'X-Site-Token': draft.token },
        body: { settings: { presentation: 'mobile' } },
      })).status).toBe(200);

      const rep = await api(FREE_KEY, `/sites/${draft.id}/replacements`, {
        method: 'POST',
        body: { rootPath: 'index.html', fileCount: 1, totalBytes: 11 },
      });
      const repDraft = await rep.json() as { id: string; token: string };
      await uploadSiteFile(FREE_KEY, repDraft.id, repDraft.token, 'index.html', '<h1>v2</h1>');

      const badRepPublish = await api(FREE_KEY, `/sites/${draft.id}/replacements/${repDraft.id}/publish`, {
        method: 'POST',
        headers: { 'X-Site-Token': repDraft.token },
        body: { settings: { keepUntil: 'bad-date' } },
      });
      expect(badRepPublish.status).toBe(400);
      expect(await badRepPublish.json()).toMatchObject({ code: 'invalid_keep_until' });
      expect(await (await request(`/s/${draft.id}/`)).text()).toBe('<h1>ok</h1>');
    });

    it('returns default settings and activates routing on anonymous publish', async () => {
      const created = await createSite(null, { rootPath: 'index.html', fileCount: 1, totalBytes: 11 });
      expect(created.status).toBe(201);
      const draft = await created.json() as { id: string; token: string; settings: SiteSettings };
      expect(draft.settings).toEqual(DEFAULT_SITE_SETTINGS);
      expect(sqlite.prepare('SELECT COUNT(*) AS n FROM site_settings WHERE site_id = ?').get(draft.id))
        .toEqual({ n: 0 });
      expect(await getSiteSettings(env.DB, draft.id)).toEqual(DEFAULT_SITE_SETTINGS);

      await uploadSiteFile(null, draft.id, draft.token, 'index.html', '<h1>anon</h1>');
      const publish = await request(`/sites/${draft.id}/publish`, {
        method: 'POST',
        headers: { 'X-Site-Token': draft.token },
      });
      expect(publish.status).toBe(200);
      expect(await publish.json()).toMatchObject({ settings: DEFAULT_SITE_SETTINGS });

      expect(sqlite.prepare('SELECT rewrites_json FROM site_settings WHERE site_id = ?').get(draft.id))
        .toEqual({ rewrites_json: ' []' });
      expect(await getSiteSettings(env.DB, draft.id)).toEqual(DEFAULT_SITE_SETTINGS);

      // Direct upsert preserves untouched defaults.
      const updated = await upsertSiteSettings(env.DB, draft.id, { presentation: 'mobile' });
      expect(updated).toEqual({ ...DEFAULT_SITE_SETTINGS, presentation: 'mobile' });
    });

    it('enforces tier gating with 403 across create, publish, replacement publish, and PATCH for anonymous, free, and pro', async () => {
      const withinAnon = hoursFromNow(12);
      const beyondAnon = hoursFromNow(36);
      const beyondFree = hoursFromNow(72);
      const withinPro = daysFromNow(180);
      const beyondPro = daysFromNow(400);

      // Anonymous: presentation and excessive keepUntil rejected with 403 on create & publish
      const anonBadPres = await createSite(null, {
        rootPath: 'index.html',
        fileCount: 1,
        totalBytes: 11,
        settings: { presentation: 'mobile', keepUntil: '2099-01-01' },
      });
      expect(anonBadPres.status).toBe(403);
      expect(await anonBadPres.json()).toMatchObject({ code: 'presentation_not_available' });
      expect(sqlite.prepare('SELECT COUNT(*) AS n FROM sites').get()).toEqual({ n: 0 });
      expect(sqlite.prepare('SELECT COUNT(*) AS n FROM site_settings').get()).toEqual({ n: 0 });

      const anonBadKeep = await createSite(null, {
        rootPath: 'index.html',
        fileCount: 1,
        totalBytes: 11,
        settings: { keepUntil: beyondAnon },
      });
      expect(anonBadKeep.status).toBe(403);
      expect(await anonBadKeep.json()).toMatchObject({ code: 'keep_until_exceeds_retention' });

      const anonOk = await createSite(null, {
        rootPath: 'index.html',
        fileCount: 1,
        totalBytes: 11,
        settings: { cleanUrls: false, keepUntil: withinAnon },
      });
      expect(anonOk.status).toBe(201);
      const anonDraft = await anonOk.json() as { id: string; token: string };
      await uploadSiteFile(null, anonDraft.id, anonDraft.token, 'index.html', '<h1>anon</h1>');

      const anonPubBadPres = await request(`/sites/${anonDraft.id}/publish`, {
        method: 'POST',
        headers: { 'X-Site-Token': anonDraft.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings: { presentation: 'mobile' } }),
      });
      expect(anonPubBadPres.status).toBe(403);
      expect(await anonPubBadPres.json()).toMatchObject({ code: 'presentation_not_available' });

      const anonPubBadKeep = await request(`/sites/${anonDraft.id}/publish`, {
        method: 'POST',
        headers: { 'X-Site-Token': anonDraft.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings: { keepUntil: '2099-01-01' } }),
      });
      expect(anonPubBadKeep.status).toBe(403);
      expect(await anonPubBadKeep.json()).toMatchObject({ code: 'keep_until_exceeds_retention' });

      // Free: presentation allowed; keepUntil > 48h rejected on create, publish, replacement publish, PATCH
      const freeBadCreate = await createSite(FREE_KEY, {
        rootPath: 'index.html',
        fileCount: 1,
        totalBytes: 11,
        settings: { presentation: 'mobile', keepUntil: beyondFree },
      });
      expect(freeBadCreate.status).toBe(403);
      expect(await freeBadCreate.json()).toMatchObject({ code: 'keep_until_exceeds_retention' });

      const freeCreated = await createSite(FREE_KEY, {
        rootPath: 'index.html',
        fileCount: 1,
        totalBytes: 11,
        settings: { presentation: 'mobile', keepUntil: beyondAnon },
      });
      expect(freeCreated.status).toBe(201);
      const freeDraft = await freeCreated.json() as { id: string; token: string };
      await uploadSiteFile(FREE_KEY, freeDraft.id, freeDraft.token, 'index.html', '<h1>free</h1>');

      const freeBadPub = await api(FREE_KEY, `/sites/${freeDraft.id}/publish`, {
        method: 'POST',
        headers: { 'X-Site-Token': freeDraft.token },
        body: { settings: { keepUntil: beyondFree } },
      });
      expect(freeBadPub.status).toBe(403);
      expect(await freeBadPub.json()).toMatchObject({ code: 'keep_until_exceeds_retention' });

      expect((await api(FREE_KEY, `/sites/${freeDraft.id}/publish`, {
        method: 'POST',
        headers: { 'X-Site-Token': freeDraft.token },
      })).status).toBe(200);

      const freeBadPatch = await api(FREE_KEY, `/sites/${freeDraft.id}/settings`, {
        method: 'PATCH',
        body: { keepUntil: beyondFree },
      });
      expect(freeBadPatch.status).toBe(403);
      expect(await freeBadPatch.json()).toMatchObject({ code: 'keep_until_exceeds_retention' });

      const freeRep = await api(FREE_KEY, `/sites/${freeDraft.id}/replacements`, {
        method: 'POST',
        body: { rootPath: 'index.html', fileCount: 1, totalBytes: 11 },
      });
      const freeRepDraft = await freeRep.json() as { id: string; token: string };
      await uploadSiteFile(FREE_KEY, freeRepDraft.id, freeRepDraft.token, 'index.html', '<h1>free2</h1>');
      const freeBadRepPub = await api(FREE_KEY, `/sites/${freeDraft.id}/replacements/${freeRepDraft.id}/publish`, {
        method: 'POST',
        headers: { 'X-Site-Token': freeRepDraft.token },
        body: { settings: { keepUntil: beyondFree } },
      });
      expect(freeBadRepPub.status).toBe(403);
      expect(await freeBadRepPub.json()).toMatchObject({ code: 'keep_until_exceeds_retention' });

      // Pro: keepUntil up to 365d allowed; >365d rejected across all write paths
      const proBadCreate = await createSite(PRO_KEY, {
        rootPath: 'index.html',
        fileCount: 1,
        totalBytes: 11,
        settings: { keepUntil: beyondPro },
      });
      expect(proBadCreate.status).toBe(403);
      expect(await proBadCreate.json()).toMatchObject({ code: 'keep_until_exceeds_retention' });

      const proOk = await createSite(PRO_KEY, {
        rootPath: 'index.html',
        fileCount: 1,
        totalBytes: 11,
        settings: { presentation: 'desktop', keepUntil: withinPro },
      });
      expect(proOk.status).toBe(201);
      const proDraft = await proOk.json() as { id: string; token: string };
      await uploadSiteFile(PRO_KEY, proDraft.id, proDraft.token, 'index.html', '<h1>pro</h1>');
      expect((await api(PRO_KEY, `/sites/${proDraft.id}/publish`, {
        method: 'POST',
        headers: { 'X-Site-Token': proDraft.token },
      })).status).toBe(200);

      const proBadPatch = await api(PRO_KEY, `/sites/${proDraft.id}/settings`, {
        method: 'PATCH',
        body: { keepUntil: beyondPro },
      });
      expect(proBadPatch.status).toBe(403);
      expect(await proBadPatch.json()).toMatchObject({ code: 'keep_until_exceeds_retention' });
    });

    it('rejects settings on PATCH /sites/:id and POST /sites/:id/replacements instead of silently ignoring them', async () => {
      const created = await createSite(PRO_KEY, {
        rootPath: 'index.html',
        fileCount: 1,
        totalBytes: 11,
        settings: { presentation: 'mobile' },
      });
      const draft = await created.json() as { id: string; token: string };
      await uploadSiteFile(PRO_KEY, draft.id, draft.token, 'index.html', '<h1>v1</h1>');
      expect((await api(PRO_KEY, `/sites/${draft.id}/publish`, {
        method: 'POST',
        headers: { 'X-Site-Token': draft.token },
      })).status).toBe(200);

      // PATCH /sites/:id with valid or invalid settings -> 400 pointing to PATCH /sites/:id/settings
      const patchValidSettings = await api(PRO_KEY, `/sites/${draft.id}`, {
        method: 'PATCH',
        body: { settings: { presentation: 'desktop' } },
      });
      expect(patchValidSettings.status).toBe(400);
      expect(await patchValidSettings.json()).toMatchObject({
        code: 'use_settings_endpoint',
        error: expect.stringContaining('PATCH /sites/:id/settings'),
      });

      const patchInvalidSettings = await api(PRO_KEY, `/sites/${draft.id}`, {
        method: 'PATCH',
        body: { settings: { presentation: 'bogus' } },
      });
      expect(patchInvalidSettings.status).toBe(400);
      expect(await patchInvalidSettings.json()).toMatchObject({ code: 'use_settings_endpoint' });

      // POST /sites/:id/replacements (draft create) with settings -> 400 pointing to replacement publish / PATCH settings
      const repDraftWithSettings = await api(PRO_KEY, `/sites/${draft.id}/replacements`, {
        method: 'POST',
        body: {
          rootPath: 'index.html',
          fileCount: 1,
          totalBytes: 11,
          settings: { presentation: 'tablet' },
        },
      });
      expect(repDraftWithSettings.status).toBe(400);
      expect(await repDraftWithSettings.json()).toMatchObject({
        code: 'use_settings_endpoint',
        error: expect.stringContaining('POST /sites/:id/replacements/:draftId/publish'),
      });

      // Confirm live site settings remained untouched and no replacement draft was created
      expect(sqlite.prepare('SELECT COUNT(*) AS n FROM sites').get()).toEqual({ n: 1 });
      expect(await (await api(PRO_KEY, `/sites/${draft.id}`)).json()).toMatchObject({
        settings: { ...DEFAULT_SITE_SETTINGS, presentation: 'mobile' },
      });
    });

    it('validates settings before channel-conflict checks on POST /sites so invalid settings return 400 not 409', async () => {
      const first = await createSite(PRO_KEY, {
        rootPath: 'index.html',
        fileCount: 1,
        totalBytes: 11,
        channel: 'tender-demo',
        settings: { presentation: 'mobile' },
      });
      expect(first.status).toBe(201);

      const badSettingsSameChannel = await createSite(PRO_KEY, {
        rootPath: 'index.html',
        fileCount: 1,
        totalBytes: 11,
        channel: 'tender-demo',
        settings: { presentation: 'bogus' },
      });
      expect(badSettingsSameChannel.status).toBe(400);
      expect(await badSettingsSameChannel.json()).toMatchObject({ code: 'invalid_presentation' });

      const validSettingsSameChannel = await createSite(PRO_KEY, {
        rootPath: 'index.html',
        fileCount: 1,
        totalBytes: 11,
        channel: 'tender-demo',
        settings: { presentation: 'tablet' },
      });
      expect(validSettingsSameChannel.status).toBe(409);
      expect(await validSettingsSameChannel.json()).toMatchObject({
        code: 'channel_already_exists',
        site: expect.objectContaining({
          settings: { ...DEFAULT_SITE_SETTINGS, presentation: 'mobile' },
        }),
      });
    });
  });

  describe('published site routing', () => {
    it('preserves exact-file headers and body while using stored routing settings', async () => {
      const created = await createSite(PRO_KEY, {
        rootPath: 'index.html',
        fileCount: 2,
        totalBytes: 38,
        settings: {
          presentation: 'mobile',
          cleanUrls: true,
          spaFallback: true,
          rewrites: [{ source: '/go', destination: '/index.html' }],
          notFoundPath: 'index.html',
        },
      });
      const draft = await created.json() as { id: string; token: string; slug: string };
      const htmlBody = '<h1>hello demo</h1>';
      const jsBody = 'console.log("ok");';
      await uploadSiteFile(PRO_KEY, draft.id, draft.token, 'index.html', htmlBody);
      await uploadSiteFile(PRO_KEY, draft.id, draft.token, 'assets/app.js', jsBody);
      expect((await api(PRO_KEY, `/sites/${draft.id}/publish`, {
        method: 'POST',
        headers: { 'X-Site-Token': draft.token },
      })).status).toBe(200);

      const rootResponse = await request(`/s/${draft.id}/`);
      expect(rootResponse.status).toBe(200);
      expect(await rootResponse.text()).toBe(htmlBody);
      expect(rootResponse.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
      expect(rootResponse.headers.get('Content-Length')).toBe(String(Buffer.byteLength(htmlBody)));
      expect(rootResponse.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(rootResponse.headers.get('X-Robots-Tag')).toBe('noindex, nofollow, noarchive');
      expect(rootResponse.headers.get('Referrer-Policy')).toBe('no-referrer');
      expect(rootResponse.headers.get('Cache-Control')).toBe('public, max-age=300');
      expect(rootResponse.headers.get('Content-Disposition')).toBe('inline; filename="index.html"');
      expect(rootResponse.headers.get('Access-Control-Allow-Origin')).toBe('*');
      expect(rootResponse.headers.get('Link')).toBe('<mailto:abuse@vanish.sh>; rel="abuse"');
      // presentation=mobile: HTML varies on Sec-Fetch-Dest (showcase shell for navigations).
      expect(rootResponse.headers.get('Vary')).toBe('Sec-Fetch-Dest');

      const assetResponse = await request(`/s/${draft.id}/assets/app.js`);
      expect(assetResponse.status).toBe(200);
      expect(await assetResponse.text()).toBe(jsBody);
      expect(assetResponse.headers.get('Content-Type')).toBe('application/javascript; charset=utf-8');
      expect(assetResponse.headers.get('Content-Length')).toBe(String(Buffer.byteLength(jsBody)));
      expect(assetResponse.headers.get('Content-Disposition')).toBe('inline; filename="app.js"');
      expect(assetResponse.headers.get('X-Robots-Tag')).toBe('noindex, nofollow, noarchive');

      const rewritten = await request(`/s/${draft.id}/go`);
      expect(rewritten.status).toBe(200);
      expect(await rewritten.text()).toBe(htmlBody);

      // Subdomain host serving uses the extracted serveSite identically.
      const subdomainEnv: Env = { ...env, BASE_URL: 'https://vanish.sh' };
      const waits: Promise<unknown>[] = [];
      const ctx = {
        waitUntil: (promise: Promise<unknown>) => waits.push(promise),
        passThroughOnException: () => {},
      } as unknown as ExecutionContext;
      const hostResponse = await worker.fetch(
        new Request(`https://${draft.slug}.vanish.sh/`, { headers: { Host: `${draft.slug}.vanish.sh` } }),
        subdomainEnv,
        ctx,
      );
      await Promise.all(waits);
      expect(hostResponse.status).toBe(200);
      expect(await hostResponse.text()).toBe(htmlBody);
      expect(hostResponse.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
      expect(hostResponse.headers.get('X-Robots-Tag')).toBe('noindex, nofollow, noarchive');
    });

    it('resolves exact files, rewrites, indexes, clean URLs and 404s in order through worker.fetch', async () => {
      const draft = await uploadRoutingFixture({
        'index.html': 'root', 'exact': 'exact', 'routed/index.html': 'shadowed index',
        'docs/index.html': 'directory', 'docs.html': 'shadowed clean URL', 'incident.html': 'incident',
        'evil.com/index.html': 'same-site directory',
        '404.html': '<h1>Custom missing</h1>', 'vanish.json': '{"secretExample":"config"}', 'vercel.json': '{}',
        'café.html': 'encoded', '日本語.html': 'UTF-8 filename', 'preserve%20.html': 'literal percent',
      }, {
        rewrites: [
          { source: '/exact', destination: '/incident.html' },
          { source: '/routed', destination: '/incident.html' },
          { source: '/tablette/*', destination: '/' },
          { source: '/projects/:name/view', destination: '/incident.html' },
          { source: '/release%20notes', destination: '/incident.html' },
        ],
      });
      expect(draft.publish.status).toBe(200);
      env.BASE_URL = 'https://vanish.sh';
      const origin = `https://${draft.slug}.vanish.sh`;

      const cases: Array<[string, number, string, RequestInit?]> = [
        ['/', 200, 'root'],
        ['/exact', 200, 'exact'],
        ['/routed', 200, 'incident'],
        ['/tablette/', 200, 'root'],
        ['/tablette/one/two', 200, 'root'],
        ['/projects/caf%C3%A9/view', 200, 'incident'],
        ['/release%20notes', 200, 'incident'],
        ['/projects/a/b/view', 404, '<h1>Custom missing</h1>'],
        ['/docs/', 200, 'directory'],
        ['/incident', 200, 'incident'],
        ['/caf%C3%A9', 200, 'encoded'],
        ['/%E6%97%A5%E6%9C%AC%E8%AA%9E', 200, 'UTF-8 filename'],
        ['/preserve%2520.html', 200, 'literal percent'],
        ['/incident/', 404, '<h1>Custom missing</h1>'],
        ['/nothing', 404, '<h1>Custom missing</h1>'],
        ['/nothing', 404, '{"error":"File not found"}', { headers: { Accept: 'application/json' } }],
        ['/nothing', 404, '<h1>Custom missing</h1>', { headers: { Accept: 'application/json;q=0, text/html' } }],
        ['/nothing', 404, '', { method: 'HEAD' }],
        ['/incident', 200, '', { method: 'HEAD' }],
      ];
      for (const [path, status, body, init] of cases) {
        const response = await request(path, init, origin);
        expect(response.status, path).toBe(status);
        expect(await response.text(), path).toBe(body);
        expect(response.headers.get('X-Robots-Tag'), path).toBe('noindex, nofollow, noarchive');
        expect(response.headers.get('X-Content-Type-Options'), path).toBe('nosniff');
        expect(response.headers.get('Referrer-Policy'), path).toBe('no-referrer');
        expect(response.headers.get('X-Frame-Options'), path).toBeNull();
        expect(response.headers.get('Vary'), path).toBe(status === 404 ? 'Accept' : null);
        expect(response.headers.get('Cache-Control'), path).toBe(status === 404 ? 'no-store' : 'public, max-age=300');
      }

      for (const method of ['GET', 'HEAD']) {
        const response = await request('/docs?lang=en', { method }, origin);
        expect(response.status).toBe(308);
        expect(response.headers.get('Location')).toBe('/docs/?lang=en');
        expect(await response.text()).toBe('');
      }
      const head = await request('/incident', { method: 'HEAD' }, origin);
      expect(head.headers.get('Content-Length')).toBe(String('incident'.length));
      expect(head.headers.get('Content-Type')).toContain('text/html');
      expect((await request('/evil.com', undefined, origin)).headers.get('Location')).toBe('/evil.com/');

      const blocked = [
        '/vanish.json', '/%76anish.json', '/vercel.json', '/%76ercel.json',
        '/tablette/%2e%2e%2findex.html', '/docs%5c..%5cindex.html', '/%FF',
        '//evil.com', '/%2F%2Fevil.com', '/%5Cevil.com',
      ];
      for (const path of blocked) {
        const response = await request(path, undefined, origin);
        expect(response.status, path).toBe(404);
        expect(response.headers.get('Location'), path).toBeNull();
        expect(response.headers.get('Cache-Control'), path).toBe('no-store');
        expect(await response.text(), path).toContain('<h1>Page not found</h1>');
      }
    });

    it('uses SPA fallback only after other routes and respects clean URLs and a custom error path', async () => {
      const files = { 'index.html': 'root', 'incident.html': 'incident', '404.html': 'default', 'errors/missing.html': 'custom' };
      const withoutSpa = await uploadRoutingFixture(files, { cleanUrls: false, notFoundPath: 'errors/missing.html' });
      expect(withoutSpa.publish.status).toBe(200);
      const missing = await request(`/s/${withoutSpa.id}/incident`);
      expect(missing.status).toBe(404);
      expect(await missing.text()).toBe('custom');

      const withSpa = await uploadRoutingFixture(files, { spaFallback: true, notFoundPath: 'errors/missing.html' });
      expect(withSpa.publish.status).toBe(200);
      const exact = await request(`/s/${withSpa.id}/incident`);
      expect(await exact.text()).toBe('incident');
      expect(exact.headers.get('Cache-Control')).toBe('public, max-age=300');
      const fallback = await request(`/s/${withSpa.id}/app/deep/link`);
      expect(fallback.status).toBe(200);
      expect(fallback.headers.get('Cache-Control')).toBe('no-store');
      expect(await fallback.text()).toBe('root');

      const catchAll = await uploadRoutingFixture(files, {
        rewrites: [{ source: '/*', destination: '/index.html' }],
      });
      expect(catchAll.publish.status).toBe(200);
      const rewritten = await request(`/s/${catchAll.id}/app/deep/link`);
      expect(rewritten.status).toBe(200);
      expect(rewritten.headers.get('Cache-Control')).toBe('no-store');
      expect(await rewritten.text()).toBe('root');
    });

    it('keeps legacy exact routes, and returns a minimal HTML 404 without a site error file', async () => {
      const draft = await uploadRoutingFixture({
        'index.html': 'root', 'asset.txt': 'legacy asset', 'docs/index.html': 'legacy docs', 'incident.html': 'legacy incident',
      });
      expect(draft.publish.status).toBe(200);
      // Simulate an older deployment with saved settings from before routing.
      const rewrites = [{ source: '/go', destination: '/incident.html' }];
      sqlite.prepare("UPDATE site_settings SET rewrites_json = ?, presentation = 'mobile', clean_urls = 0, spa_fallback = 1 WHERE site_id = ?")
        .run(JSON.stringify(rewrites), draft.id);
      // A direct database edit skips the app's cache invalidation.
      clearSiteCache();
      expect(await (await request(`/s/${draft.id}/asset.txt`)).text()).toBe('legacy asset');
      const escapedSlug = '%' + draft.slug.charCodeAt(0).toString(16) + draft.slug.slice(1);
      expect(await (await request(`/s/${escapedSlug}/docs/index.html`)).text()).toBe('legacy docs');
      for (const path of ['docs', 'docs/', 'incident', 'go']) {
        expect((await request(`/s/${draft.id}/${path}`)).status).toBe(404);
      }
      const missing = await request(`/s/${draft.id}/missing`);
      expect(missing.status).toBe(404);
      expect(missing.headers.get('Content-Type')).toContain('text/html');
      const html = await missing.text();
      expect(html).toContain('<meta name="robots" content="noindex">');
      expect(html).toContain('<h1>Page not found</h1>');
      expect(html).not.toMatch(/vanish/i);

      const edit = await api(PRO_KEY, `/sites/${draft.id}/settings`, {
        method: 'PATCH',
        body: { spaFallback: false },
      });
      expect(edit.status).toBe(200);
      expect(await (await request(`/s/${draft.id}/go`)).text()).toBe('legacy incident');
      expect(await (await request(`/s/${draft.id}/docs/`)).text()).toBe('legacy docs');

      const plainRewrites = JSON.parse('[{"source":"/updated","destination":"/incident.html"}]');
      await upsertSiteSettings(env.DB, draft.id, { rewrites: plainRewrites });
      await upsertSiteSettings(env.DB, draft.id, { presentation: 'none' });
      // A direct database edit skips the app's cache invalidation.
      clearSiteCache();
      expect(await (await request(`/s/${draft.id}/updated`)).text()).toBe('legacy incident');
      expect(await (await request(`/s/${draft.id}/docs/`)).text()).toBe('legacy docs');
    });

    it('routes on custom domains and checks site access before redirect or fallback', async () => {
      const draft = await uploadRoutingFixture(
        { 'index.html': 'root', 'docs/index.html': 'directory' },
        { spaFallback: true },
        { channel: 'routing' },
      );
      expect(draft.publish.status).toBe(200);
      env.BASE_URL = 'https://vanish.sh';
      env.CUSTOM_DOMAIN_FALLBACK_HOST = 'fallback.vanish.sh';
      env.ACCESS_SESSION_SECRET = 'local-routing-test-secret-with-32-characters';
      sqlite.prepare(
        "INSERT INTO custom_domains (hostname, user_id, channel, status) VALUES ('demo.example.com', 'pro-user', 'routing', 'active')",
      ).run();
      const origin = 'https://demo.example.com';
      expect(await (await request('/docs/', undefined, origin)).text()).toBe('directory');
      expect((await request('/docs', undefined, origin)).headers.get('Location')).toBe('/docs/');

      const access = await api(PRO_KEY, `/sites/${draft.id}/access`, {
        method: 'PATCH',
        body: { mode: 'password', password: 'test-fixture-password' },
      });
      expect(access.status).toBe(200);
      for (const path of ['/docs', '/client/route']) {
        const gate = await request(path, { headers: { Accept: 'application/json' } }, origin);
        expect(gate.status).toBe(401);
        expect(gate.headers.get('X-Vanish-Access')).toBe('required');
        expect(gate.headers.get('Location')).toBeNull();
        expect(gate.headers.get('Cache-Control')).toContain('no-store');
      }
    });

    it('validates declared and inherited rewrite destinations on publish', async () => {
      const settings = { rewrites: [{ source: '/go', destination: '/incident.html' }] };
      const invalid = await uploadRoutingFixture({ 'index.html': 'root' }, undefined, { settings });
      expect(invalid.publish.status).toBe(400);
      expect(await invalid.publish.json()).toMatchObject({
        code: 'invalid_rewrites',
        error: 'Rewrite destination not uploaded: incident.html',
      });
      const live = await uploadRoutingFixture({ 'index.html': 'root', 'incident.html': 'incident' }, settings);
      expect(live.publish.status).toBe(200);
      const replacement = await api(PRO_KEY, `/sites/${live.id}/replacements`, {
        method: 'POST',
        body: { rootPath: 'index.html', fileCount: 1, totalBytes: 3 },
      });
      expect(replacement.status).toBe(201);
      const draft = await replacement.json() as { id: string; token: string };
      await uploadSiteFile(PRO_KEY, draft.id, draft.token, 'index.html', 'new');
      const publish = await api(PRO_KEY, `/sites/${live.id}/replacements/${draft.id}/publish`, {
        method: 'POST',
        headers: { 'X-Site-Token': draft.token },
        body: {},
      });
      expect(publish.status).toBe(400);
      expect(await (await request(`/s/${live.id}/go`)).text()).toBe('incident');
    });

    it('accepts all 100 rewrites even when they target distinct files', async () => {
      const files: Record<string, string> = { 'index.html': 'root' };
      const rewrites = Array.from({ length: 100 }, (_, index) => {
        const file = `p${index}.html`;
        files[file] = `page ${index}`;
        return { source: `/page/${index}`, destination: `/${file}` };
      });
      const draft = await uploadRoutingFixture(files, { rewrites });
      expect(draft.publish.status).toBe(200);
      expect(await (await request(`/s/${draft.id}/page/99`)).text()).toBe('page 99');
    });

    it('rejects vanish.json as an API root before a draft is created', async () => {
      const response = await createSite(PRO_KEY, { rootPath: './vanish.json', fileCount: 1, totalBytes: 2 });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ code: 'invalid_root_path' });
    });

    it('rejects a missing custom 404 and reports unsupported rewrite syntax at publish', async () => {
      const files = { 'index.html': 'root' };
      const missing = await uploadRoutingFixture(files, { notFoundPath: 'errors/missing.html' });
      expect(missing.publish.status).toBe(400);
      expect(await missing.publish.json()).toMatchObject({ code: 'invalid_not_found_path' });
      const unsupported = await uploadRoutingFixture(files, { rewrites: [{ source: '/((?!api).*)', destination: '/' }] });
      expect(unsupported.publish.status).toBe(400);
      expect(await unsupported.publish.json()).toMatchObject({
        code: 'invalid_rewrites',
        error: expect.stringContaining('Unsupported rewrite source "/((?!api).*)"'),
      });
      const unknown = await request('/s/unknown-site/');
      expect(unknown.status).toBe(404);
      expect(unknown.headers.get('Cache-Control')).toBe('no-store');
    });

    it('counts successful top-level HTML visits while excluding routed 404s', async () => {
      const files = { 'index.html': '<h1>root</h1>', '404.html': '<h1>missing</h1>', 'asset.js': 'void 0' };
      const standard = await uploadRoutingFixture(files);
      const spa = await uploadRoutingFixture(files, { spaFallback: true });
      expect(standard.publish.status).toBe(200);
      expect(spa.publish.status).toBe(200);
      const headers = {
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0) Chrome/133.0',
      };
      expect((await request(`/s/${standard.id}/`, { headers })).status).toBe(200);
      expect((await request(`/s/${standard.id}/missing`, { headers })).status).toBe(404);
      expect((await request(`/s/${standard.id}/asset.js`, { headers })).status).toBe(200);
      expect((await request(`/s/${standard.id}/`, { method: 'HEAD', headers })).status).toBe(200);
      expect((await request(`/s/${spa.id}/client/route`, { headers })).status).toBe(200);
      for (const { id } of [standard, spa]) {
        const visits = await api(PRO_KEY, `/sites/${id}/visits`);
        expect(visits.status).toBe(200);
        expect(await visits.json()).toMatchObject({ total: 1 });
      }
    });

    it('leaves the live site and concurrent rewrite edit intact if inherited rewrites change before the publish batch', async () => {
      const live = await uploadRoutingFixture({ 'index.html': 'old root', 'old.html': 'old page' });
      expect(live.publish.status).toBe(200);
      const replacement = await api(PRO_KEY, `/sites/${live.id}/replacements`, {
        method: 'POST',
        body: { rootPath: 'index.html', fileCount: 1, totalBytes: 8 },
      });
      expect(replacement.status).toBe(201);
      const draft = await replacement.json() as { id: string; token: string };
      await uploadSiteFile(PRO_KEY, draft.id, draft.token, 'index.html', 'new root');

      const batch = env.DB.batch.bind(env.DB);
      env.DB.batch = async statements => {
        env.DB.batch = batch;
        const edit = await api(PRO_KEY, `/sites/${live.id}/settings`, {
          method: 'PATCH',
          body: { rewrites: [{ source: '/go', destination: '/old.html' }] },
        });
        expect(edit.status).toBe(200);
        return batch(statements);
      };
      const publish = await api(PRO_KEY, `/sites/${live.id}/replacements/${draft.id}/publish`, {
        method: 'POST',
        headers: { 'X-Site-Token': draft.token },
        body: {},
      });
      expect(publish.status).toBe(409);
      expect(await publish.json()).toMatchObject({ code: 'site_rewrites_changed', retryable: true });
      expect(await (await request(`/s/${live.id}/`)).text()).toBe('old root');
      expect(await (await request(`/s/${live.id}/go`)).text()).toBe('old page');
    });
  });

  async function uploadRoutingFixture(
    files: Record<string, string>,
    settings?: Partial<SiteSettings>,
    createOptions?: Record<string, unknown>,
  ) {
    const created = await createSite(PRO_KEY, {
      rootPath: 'index.html',
      fileCount: Object.keys(files).length,
      totalBytes: Object.values(files).reduce((total, body) => total + Buffer.byteLength(body), 0),
      ...createOptions,
    });
    expect(created.status).toBe(201);
    const draft = await created.json() as { id: string; token: string; slug: string };
    for (const [path, content] of Object.entries(files)) {
      await uploadSiteFile(PRO_KEY, draft.id, draft.token, path, content);
    }
    const publish = await api(PRO_KEY, `/sites/${draft.id}/publish`, {
      method: 'POST',
      headers: { 'X-Site-Token': draft.token },
      body: { settings },
    });
    return { ...draft, publish };
  }

  async function createSite(key: string | null, body: Record<string, unknown>) {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (key) headers.Authorization = `Bearer ${key}`;
    return request('/sites', {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
  }

  async function uploadSiteFile(
    key: string | null,
    siteId: string,
    token: string,
    path: string,
    content: string,
  ) {
    const headers: Record<string, string> = {
      'X-Site-Token': token,
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(Buffer.byteLength(content)),
    };
    if (key) headers.Authorization = `Bearer ${key}`;
    const response = await request(`/sites/${siteId}/files?path=${encodeURIComponent(path)}`, {
      method: 'PUT',
      headers,
      body: content,
    });
    expect(response.status).toBe(200);
  }

  async function api(
    key: string,
    path: string,
    options: { method?: string; headers?: Record<string, string>; body?: unknown } = {},
  ) {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${key}`,
      ...(options.headers || {}),
    };
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    return request(path, {
      method: options.method || 'GET',
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
  }

  async function request(path: string, init?: RequestInit, origin = 'http://localhost:8787') {
    const waits: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: (promise: Promise<unknown>) => waits.push(promise),
      passThroughOnException: () => {},
    } as unknown as ExecutionContext;
    const headers = new Headers(init?.headers);
    headers.set('Host', new URL(origin).host);
    const response = await worker.fetch(new Request(`${origin}${path}`, { ...init, headers }), env, ctx);
    await Promise.all(waits);
    return response;
  }
});

function hoursFromNow(hours: number): string {
  return new Date(Date.now() + hours * 60 * 60 * 1000).toISOString();
}

function daysFromNow(days: number): string {
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
}

class MemoryBucket {
  private objects = new Map<string, Uint8Array>();

  async put(key: string, value: ReadableStream | ArrayBuffer | Uint8Array | string) {
    if (typeof value === 'string') {
      this.objects.set(key, new TextEncoder().encode(value));
    } else if (value instanceof Uint8Array) {
      this.objects.set(key, new Uint8Array(value));
    } else if (value instanceof ArrayBuffer) {
      this.objects.set(key, new Uint8Array(value));
    } else {
      this.objects.set(key, new Uint8Array(await new Response(value).arrayBuffer()));
    }
  }

  async get(key: string) {
    const bytes = this.objects.get(key);
    if (!bytes) return null;
    return { body: new Response(bytes).body };
  }

  async delete(keys: string | string[]) {
    for (const key of Array.isArray(keys) ? keys : [keys]) {
      this.objects.delete(key);
    }
  }
}
