import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
      expect(validateSettingsInput({
        rewrites: Array.from({ length: 51 }, (_, i) => ({ source: `/p${i}`, destination: '/index.html' })),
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
        body: { rootPath: 'index.html', fileCount: 1, totalBytes: 11 },
      });
      expect(replacement.status).toBe(201);
      const repDraft = await replacement.json() as { id: string; token: string };
      await uploadSiteFile(PRO_KEY, repDraft.id, repDraft.token, 'index.html', '<h1>v2</h1>');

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

    it('returns default settings for an anonymous site with no settings row', async () => {
      const created = await createSite(null, { rootPath: 'index.html', fileCount: 1, totalBytes: 11 });
      expect(created.status).toBe(201);
      const draft = await created.json() as { id: string; token: string; settings: SiteSettings };
      expect(draft.settings).toEqual(DEFAULT_SITE_SETTINGS);

      await uploadSiteFile(null, draft.id, draft.token, 'index.html', '<h1>anon</h1>');
      const publish = await request(`/sites/${draft.id}/publish`, {
        method: 'POST',
        headers: { 'X-Site-Token': draft.token },
      });
      expect(publish.status).toBe(200);
      expect(await publish.json()).toMatchObject({ settings: DEFAULT_SITE_SETTINGS });

      // Confirm no settings row was created and getSiteSettings returns defaults.
      expect(sqlite.prepare('SELECT COUNT(*) AS n FROM site_settings WHERE site_id = ?').get(draft.id))
        .toEqual({ n: 0 });
      expect(await getSiteSettings(env.DB, draft.id)).toEqual(DEFAULT_SITE_SETTINGS);

      // Direct upsert helper creates row and preserves untouched defaults.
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

  describe('serveSite behaviour neutrality', () => {
    it('serves identical headers and body before and after extraction, without acting on stored settings yet', async () => {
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
      expect(rootResponse.headers.get('Vary')).toBeNull();

      const assetResponse = await request(`/s/${draft.id}/assets/app.js`);
      expect(assetResponse.status).toBe(200);
      expect(await assetResponse.text()).toBe(jsBody);
      expect(assetResponse.headers.get('Content-Type')).toBe('application/javascript; charset=utf-8');
      expect(assetResponse.headers.get('Content-Length')).toBe(String(Buffer.byteLength(jsBody)));
      expect(assetResponse.headers.get('Content-Disposition')).toBe('inline; filename="app.js"');
      expect(assetResponse.headers.get('X-Robots-Tag')).toBe('noindex, nofollow, noarchive');

      // Stored settings are not acted upon in this contract PR.
      const missingResponse = await request(`/s/${draft.id}/go`);
      expect(missingResponse.status).toBe(404);
      expect(await missingResponse.json()).toEqual({ error: 'File not found' });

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
  });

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

  async function request(path: string, init?: RequestInit) {
    const waits: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: (promise: Promise<unknown>) => waits.push(promise),
      passThroughOnException: () => {},
    } as unknown as ExecutionContext;
    const response = await worker.fetch(new Request(`http://localhost:8787${path}`, init), env, ctx);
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
