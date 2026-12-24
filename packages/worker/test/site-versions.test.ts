import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearSiteCache } from '../src/lib/site-cache.js';
import worker from '../src/index.js';
import { handleCleanup } from '../src/cron/cleanup.js';
import { hashApiKey } from '../src/lib/api-key.js';
import { personalOrgId } from '../src/lib/orgs.js';
import { getActiveStorageBytes } from '../src/lib/storage.js';
import {
  buildRollbackSiteVersionStatements,
  buildSnapshotSiteVersionStatements,
  deleteSiteVersionsAndObjects,
  getSiteVersionById,
  validateVersionLabel,
} from '../src/lib/site-versions.js';
import type { Env, Tier } from '../src/types.js';
import { createSqliteD1 } from './helpers/sqlite-d1.js';

const FREE_KEY = 'vnsh_free_versions_test_key';
const PRO_KEY = 'vnsh_pro_versions_test_key';
const OTHER_KEY = 'vnsh_other_versions_test_key';

describe('site deploy history and rollback', () => {
  let env: Env;
  let sqlite: DatabaseSync;
  let bucket: MemoryBucket;

  beforeEach(async () => {
    // Fixtures reuse identifiers across tests; start each one with an empty site cache.
    clearSiteCache();
    const db = createSqliteD1();
    sqlite = db.sqlite;
    bucket = new MemoryBucket();
    env = {
      DB: db.d1,
      BUCKET: bucket as unknown as R2Bucket,
      BASE_URL: 'http://localhost:8787',
      SELF_HOSTED: 'false',
      DEFAULT_TIER: 'free',
      ACCESS_SESSION_SECRET: 'test-access-secret-with-enough-entropy-for-versions',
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

  async function fetchWorker(path: string, init?: RequestInit): Promise<Response> {
    const waitUntilPromises: Promise<unknown>[] = [];
    const req = new Request(`http://localhost:8787${path}`, withContentLength(init));
    const response = await worker.fetch(req, env, {
      waitUntil: (promise: Promise<unknown>) => {
        waitUntilPromises.push(Promise.resolve(promise));
      },
      passThroughOnException: () => undefined,
    } as unknown as ExecutionContext);
    await Promise.all(waitUntilPromises);
    return response;
  }

  async function publishNewSite(
    apiKey: string | null,
    files: Record<string, string>,
    options: {
      rootPath?: string;
      slug?: string;
      channel?: string;
      label?: string;
      settings?: Record<string, unknown>;
      access?: { mode: 'password'; password: string };
    } = {},
  ) {
    const rootPath = options.rootPath ?? 'index.html';
    const entries = Object.entries(files);
    const totalBytes = entries.reduce((sum, [, body]) => sum + new TextEncoder().encode(body).byteLength, 0);

    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const createRes = await fetchWorker('/sites', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'demo',
        rootPath,
        fileCount: entries.length,
        totalBytes,
        slug: options.slug,
        channel: options.channel,
        settings: options.settings,
      }),
    });
    expect(createRes.status).toBe(201);
    const draft = await createRes.json() as { id: string; token: string; slug: string; url: string };

    for (const [path, body] of entries) {
      const uploadHeaders: Record<string, string> = {
        'X-Site-Token': draft.token,
        'Content-Type': 'application/octet-stream',
      };
      if (apiKey) uploadHeaders.Authorization = `Bearer ${apiKey}`;
      const putRes = await fetchWorker(`/sites/${draft.id}/files?path=${encodeURIComponent(path)}`, {
        method: 'PUT',
        headers: uploadHeaders,
        body,
      });
      expect(putRes.status).toBe(200);
    }

    const publishHeaders: Record<string, string> = {
      'X-Site-Token': draft.token,
      'Content-Type': 'application/json',
    };
    if (apiKey) publishHeaders.Authorization = `Bearer ${apiKey}`;

    const publishBody: Record<string, unknown> = {};
    if (options.label !== undefined) publishBody.label = options.label;
    if (options.access) publishBody.access = options.access;

    const pubRes = await fetchWorker(`/sites/${draft.id}/publish`, {
      method: 'POST',
      headers: publishHeaders,
      body: JSON.stringify(publishBody),
    });
    expect(pubRes.status).toBe(200);
    const published = await pubRes.json() as {
      ok: true;
      id: string;
      url: string;
      rootPath: string;
      size: number;
      fileCount: number;
      version?: { id: string; number: number; label: string | null; current?: boolean };
    };
    return { draft, published };
  }

  async function replaceSite(
    apiKey: string,
    siteIdOrSlug: string,
    files: Record<string, string>,
    options: { rootPath?: string; label?: string } = {},
  ) {
    const rootPath = options.rootPath ?? 'index.html';
    const entries = Object.entries(files);
    const totalBytes = entries.reduce((sum, [, body]) => sum + new TextEncoder().encode(body).byteLength, 0);

    const repRes = await fetchWorker(`/sites/${siteIdOrSlug}/replacements`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: 'demo',
        rootPath,
        fileCount: entries.length,
        totalBytes,
      }),
    });
    expect(repRes.status).toBe(201);
    const draft = await repRes.json() as { id: string; token: string };

    for (const [path, body] of entries) {
      const putRes = await fetchWorker(`/sites/${draft.id}/files?path=${encodeURIComponent(path)}`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'X-Site-Token': draft.token,
          'Content-Type': 'application/octet-stream',
        },
        body,
      });
      expect(putRes.status).toBe(200);
    }

    const pubRes = await fetchWorker(`/sites/${siteIdOrSlug}/replacements/${draft.id}/publish`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'X-Site-Token': draft.token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(options.label !== undefined ? { label: options.label } : {}),
    });
    expect(pubRes.status).toBe(200);
    return pubRes.json() as Promise<{
      ok: true;
      id: string;
      url: string;
      version?: { id: string; number: number; label: string | null; current?: boolean };
    }>;
  }

  it('validates version labels cleanly', () => {
    expect(validateVersionLabel(undefined)).toEqual({ ok: true, value: null });
    expect(validateVersionLabel(null)).toEqual({ ok: true, value: null });
    expect(validateVersionLabel('   ')).toEqual({ ok: true, value: null });
    expect(validateVersionLabel('  v2 après retours  ')).toEqual({ ok: true, value: 'v2 après retours' });
    expect(validateVersionLabel(42)).toMatchObject({ ok: false, status: 400, code: 'invalid_label' });
    expect(validateVersionLabel('a'.repeat(201))).toMatchObject({ ok: false, status: 400, code: 'invalid_label' });
    expect(validateVersionLabel('line1\nline2')).toMatchObject({ ok: false, status: 400, code: 'invalid_label' });
  });

  it('publishes v1, replaces with v2, rolls back to v1 byte-for-byte with access & settings intact, and rolls back again to v2', async () => {
    const v1Html = '<!doctype html><h1>Demo v1 — éàü</h1>';
    const v1Css = 'body { color: #111; }';
    const v2Html = '<!doctype html><h1>Demo v2 — broken deploy</h1>';
    const v2Js = 'console.log("v2");';

    const { published: p1 } = await publishNewSite(
      PRO_KEY,
      { 'v1.html': v1Html, 'v1.css': v1Css },
      {
        rootPath: 'v1.html',
        slug: 'tender-demo',
        label: 'initial submission',
        settings: { presentation: 'mobile', cleanUrls: false, spaFallback: false },
        access: { mode: 'password', password: 'buyer-password-123' },
      },
    );
    expect(p1.version).toMatchObject({
      number: 1,
      rootPath: 'v1.html',
      label: 'initial submission',
      current: true,
    });

    const p2 = await replaceSite(
      PRO_KEY,
      'tender-demo',
      { 'index.html': v2Html, 'v2.js': v2Js },
      { rootPath: 'index.html', label: 'v2 après retours' },
    );
    expect(p2.url).toBe(p1.url);
    expect(p2.version).toMatchObject({
      number: 2,
      rootPath: 'index.html',
      label: 'v2 après retours',
      current: true,
    });

    // Unlock protected site once; cookie must keep working across rollbacks because access policy is untouched.
    const unlock = await fetchWorker('/.vanish/access', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        site: p1.id,
        password: 'buyer-password-123',
        return: `/s/${p1.id}/`,
      }),
      redirect: 'manual',
    });
    expect(unlock.status).toBe(303);
    const cookie = unlock.headers.get('Set-Cookie')!.split(';')[0];

    expect(await (await fetchWorker(`/s/tender-demo/`, { headers: { Cookie: cookie } })).text()).toBe(v2Html);
    expect((await fetchWorker(`/s/tender-demo/v2.js`, { headers: { Cookie: cookie } })).status).toBe(200);
    expect((await fetchWorker(`/s/tender-demo/v1.css`, { headers: { Cookie: cookie } })).status).toBe(404);

    // List versions before rollback
    const list1 = await fetchWorker(`/sites/tender-demo/versions`, {
      headers: { Authorization: `Bearer ${PRO_KEY}` },
    });
    expect(list1.status).toBe(200);
    const history1 = await list1.json() as {
      siteId: string;
      url: string;
      currentVersion: number;
      versionsKept: number;
      versionsBytes: number;
      versions: Array<{ number: number; label: string | null; current: boolean; rootPath: string }>;
    };
    expect(history1.siteId).toBe(p1.id);
    expect(history1.url).toBe(p1.url);
    expect(history1.currentVersion).toBe(2);
    expect(history1.versionsKept).toBe(20);
    expect(history1.versionsBytes).toBe(
      new TextEncoder().encode(v1Html).byteLength + new TextEncoder().encode(v1Css).byteLength,
    );
    expect(history1.versions.map(v => [v.number, v.label, v.current, v.rootPath])).toEqual([
      [2, 'v2 après retours', true, 'index.html'],
      [1, 'initial submission', false, 'v1.html'],
    ]);

    // Rollback to v1
    const rb1Res = await fetchWorker(`/sites/tender-demo/versions/1/rollback`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${PRO_KEY}` },
    });
    expect(rb1Res.status).toBe(200);
    const rb1 = await rb1Res.json() as {
      ok: true;
      id: string;
      url: string;
      rootPath: string;
      rolledBackTo: number;
      version: { number: number; label: string; current: boolean };
    };
    expect(rb1).toMatchObject({
      ok: true,
      id: p1.id,
      url: p1.url,
      rootPath: 'v1.html',
      rolledBackTo: 1,
      version: { number: 3, label: 'rollback of 1', current: true },
    });

    // Served content is v1 byte-for-byte at the exact same URL!
    const servedV1Root = await fetchWorker(`/s/tender-demo/`, { headers: { Cookie: cookie } });
    expect(servedV1Root.status).toBe(200);
    expect(await servedV1Root.text()).toBe(v1Html);
    const servedV1Css = await fetchWorker(`/s/tender-demo/v1.css`, { headers: { Cookie: cookie } });
    expect(servedV1Css.status).toBe(200);
    expect(await servedV1Css.text()).toBe(v1Css);
    expect((await fetchWorker(`/s/tender-demo/v2.js`, { headers: { Cookie: cookie } })).status).toBe(404);

    // Unauthenticated visitor still hits the password gate (access policy intact)
    const gated = await fetchWorker(`/s/tender-demo/`);
    expect(gated.status).toBe(401);
    expect(gated.headers.get('X-Vanish-Access')).toBe('required');

    // Site settings intact + GET /sites/:id exposes versionsBytes (only v2 objects, not live v1 objects!)
    const siteInfoRes = await fetchWorker(`/sites/${p1.id}`, {
      headers: { Authorization: `Bearer ${PRO_KEY}` },
    });
    expect(siteInfoRes.status).toBe(200);
    const siteInfo = await siteInfoRes.json() as {
      url: string;
      root_path: string;
      settings: { presentation: string; cleanUrls: boolean; spaFallback: boolean };
      versionsBytes: number;
    };
    expect(siteInfo.url).toBe(p1.url);
    expect(siteInfo.root_path).toBe('v1.html');
    expect(siteInfo.settings).toMatchObject({
      presentation: 'mobile',
      cleanUrls: false,
      spaFallback: false,
    });
    expect(siteInfo.versionsBytes).toBe(
      new TextEncoder().encode(v2Html).byteLength + new TextEncoder().encode(v2Js).byteLength,
    );

    // Rollback again -> previous version is now #2 (v2)!
    const rb2Res = await fetchWorker(`/sites/tender-demo/versions/2/rollback`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${PRO_KEY}` },
    });
    expect(rb2Res.status).toBe(200);
    const rb2 = await rb2Res.json() as { rolledBackTo: number; version: { number: number; label: string } };
    expect(rb2).toMatchObject({
      rolledBackTo: 2,
      version: { number: 4, label: 'rollback of 2' },
    });

    const servedV2Root = await fetchWorker(`/s/tender-demo/`, { headers: { Cookie: cookie } });
    expect(servedV2Root.status).toBe(200);
    expect(await servedV2Root.text()).toBe(v2Html);
    expect(await (await fetchWorker(`/s/tender-demo/v2.js`, { headers: { Cookie: cookie } })).text()).toBe(v2Js);
    expect((await fetchWorker(`/s/tender-demo/v1.css`, { headers: { Cookie: cookie } })).status).toBe(404);

    // Non-live version bytes deduplicate shared R2 keys across v1 and v3!
    const siteInfoAfterRb2 = await (await fetchWorker(`/sites/${p1.id}`, {
      headers: { Authorization: `Bearer ${PRO_KEY}` },
    })).json() as { versionsBytes: number };
    expect(siteInfoAfterRb2.versionsBytes).toBe(
      new TextEncoder().encode(v1Html).byteLength + new TextEncoder().encode(v1Css).byteLength,
    );
  });

  it('prunes beyond versionsKept and deletes only unreferenced R2 objects while preserving shared objects', async () => {
    // Free tier keeps 3 versions.
    const { published: p1 } = await publishNewSite(FREE_KEY, {
      'index.html': '<h1>v1</h1>',
      'shared.txt': 'unchanged-shared-payload',
    });
    const v1Rows = sqlite.prepare('SELECT path, r2_key FROM site_files WHERE site_id = ?').all(p1.id) as Array<{
      path: string;
      r2_key: string;
    }>;
    const v1IndexKey = v1Rows.find(r => r.path === 'index.html')!.r2_key;
    const sharedKey = v1Rows.find(r => r.path === 'shared.txt')!.r2_key;

    // Publish v2 and simulate a shared unchanged object referenced by both v1 and v2.
    await replaceSite(FREE_KEY, p1.id, {
      'index.html': '<h1>v2</h1>',
      'shared.txt': 'unchanged-shared-payload',
    });
    const v2 = sqlite.prepare('SELECT id FROM site_versions WHERE site_id = ? AND number = 2').get(p1.id) as { id: string };
    const v2SharedOldKey = (sqlite.prepare(
      'SELECT r2_key FROM site_version_files WHERE version_id = ? AND path = ?',
    ).get(v2.id, 'shared.txt') as { r2_key: string }).r2_key;
    // Point v2's shared.txt to the exact same R2 object as v1 and remove the duplicate test upload object.
    sqlite.prepare('UPDATE site_version_files SET r2_key = ? WHERE version_id = ? AND path = ?')
      .run(sharedKey, v2.id, 'shared.txt');
    sqlite.prepare('UPDATE site_files SET r2_key = ? WHERE site_id = ? AND path = ?')
      .run(sharedKey, p1.id, 'shared.txt');
    bucket.objects.delete(v2SharedOldKey);

    const v2IndexKey = (sqlite.prepare(
      'SELECT r2_key FROM site_version_files WHERE version_id = ? AND path = ?',
    ).get(v2.id, 'index.html') as { r2_key: string }).r2_key;

    // Publish v3 (3 versions total -> still within Free limit of 3, nothing pruned!)
    await replaceSite(FREE_KEY, p1.id, { 'index.html': '<h1>v3</h1>' });
    expect(bucket.objects.has(v1IndexKey)).toBe(true);
    expect(bucket.objects.has(sharedKey)).toBe(true);
    expect(bucket.objects.has(v2IndexKey)).toBe(true);

    // Publish v4 -> prunes v1!
    // v1IndexKey is ONLY in v1 -> MUST be deleted from R2.
    // sharedKey is ALSO in v2 (still retained!) -> MUST NOT be deleted from R2!
    await replaceSite(FREE_KEY, p1.id, { 'index.html': '<h1>v4</h1>' });

    const versionsAfterV4 = (await (await fetchWorker(`/sites/${p1.id}/versions`, {
      headers: { Authorization: `Bearer ${FREE_KEY}` },
    })).json() as { versions: Array<{ number: number }> }).versions;
    expect(versionsAfterV4.map(v => v.number)).toEqual([4, 3, 2]);

    expect(bucket.objects.has(v1IndexKey)).toBe(false);
    expect(bucket.objects.has(sharedKey)).toBe(true);
    expect(bucket.objects.has(v2IndexKey)).toBe(true);

    // Roll back to v2 (which uses sharedKey and v2IndexKey) -> creates v5 and prunes v2!
    // Because v5 (and live site) now reference sharedKey and v2IndexKey, NEITHER may be deleted!
    const rbRes = await fetchWorker(`/sites/${p1.id}/versions/2/rollback`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${FREE_KEY}` },
    });
    expect(rbRes.status).toBe(200);
    expect(bucket.objects.has(sharedKey)).toBe(true);
    expect(bucket.objects.has(v2IndexKey)).toBe(true);
    expect(await (await fetchWorker(`/s/${p1.id}/shared.txt`)).text()).toBe('unchanged-shared-payload');
    expect(await (await fetchWorker(`/s/${p1.id}/`)).text()).toBe('<h1>v2</h1>');

    // Now publish v6, v7, v8 -> v5 is finally pruned, so sharedKey and v2IndexKey are no longer referenced anywhere!
    await replaceSite(FREE_KEY, p1.id, { 'index.html': '<h1>v6</h1>' });
    await replaceSite(FREE_KEY, p1.id, { 'index.html': '<h1>v7</h1>' });
    await replaceSite(FREE_KEY, p1.id, { 'index.html': '<h1>v8</h1>' });

    expect(bucket.objects.has(sharedKey)).toBe(false);
    expect(bucket.objects.has(v2IndexKey)).toBe(false);
  });

  it('counts only non-live retained version objects toward user storage and GET /me', async () => {
    const v1Body = 'a'.repeat(1000);
    const v2Body = 'b'.repeat(2000);

    const { published: p1 } = await publishNewSite(FREE_KEY, { 'index.html': v1Body });

    // Only v1 exists and matches live site -> versionsBytes = 0, total storage = 1000.
    expect(await getActiveStorageBytes(env, personalOrgId('free-user'))).toBe(1000);
    const me1 = await (await fetchWorker('/me', { headers: { Authorization: `Bearer ${FREE_KEY}` } })).json() as {
      stats: { site_bytes: number; site_versions_bytes: number; total_bytes: number };
      limits: { versionsKept: number };
    };
    expect(me1.stats.site_bytes).toBe(1000);
    expect(me1.stats.site_versions_bytes).toBe(0);
    expect(me1.stats.total_bytes).toBe(1000);
    expect(me1.limits.versionsKept).toBe(3);

    // Replace with v2 -> live = 2000, non-live retained v1 = 1000, total = 3000.
    await replaceSite(FREE_KEY, p1.id, { 'index.html': v2Body });
    expect(await getActiveStorageBytes(env, personalOrgId('free-user'))).toBe(3000);
    const me2 = await (await fetchWorker('/me', { headers: { Authorization: `Bearer ${FREE_KEY}` } })).json() as {
      stats: { site_bytes: number; site_versions_bytes: number; total_bytes: number };
    };
    expect(me2.stats.site_bytes).toBe(2000);
    expect(me2.stats.site_versions_bytes).toBe(1000);
    expect(me2.stats.total_bytes).toBe(3000);

    // Roll back to v1 -> live = 1000, non-live retained v2 = 2000, total still 3000 (v1 & v3 share the same live R2 key).
    const rb = await fetchWorker(`/sites/${p1.id}/versions/1/rollback`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${FREE_KEY}` },
    });
    expect(rb.status).toBe(200);
    expect(await getActiveStorageBytes(env, personalOrgId('free-user'))).toBe(3000);
  });

  it('enforces quota including retained non-live versions and credits bytes freed by pruning', async () => {
    const freeLimit = 50 * 1024 * 1024;
    // Seed an existing upload taking 44 MB, leaving 6 MB for sites + retained versions.
    sqlite.prepare(
      "INSERT INTO uploads (id, user_id, filename, size_bytes, expires_at) VALUES ('big-up', 'free-user', 'big.bin', ?, '2099-01-01T00:00:00.000Z')",
    ).run(freeLimit - 6 * 1024 * 1024);

    // Publish v1 (2 MB), v2 (2 MB), v3 (2 MB) -> total = 44 + 6 = 50 MB (at quota, 3 versions kept).
    // Seed v1/v2/v3 with 2 MB size_bytes metadata directly to keep the test fast in memory.
    const { published: p1 } = await publishNewSite(FREE_KEY, { 'index.html': 'v1' });
    await replaceSite(FREE_KEY, p1.id, { 'index.html': 'v2' });
    await replaceSite(FREE_KEY, p1.id, { 'index.html': 'v3' });
    sqlite.prepare('UPDATE sites SET size_bytes = ? WHERE id = ?').run(2 * 1024 * 1024, p1.id);
    sqlite.prepare('UPDATE site_files SET size_bytes = ? WHERE site_id = ?').run(2 * 1024 * 1024, p1.id);
    sqlite.prepare('UPDATE site_versions SET size_bytes = ? WHERE site_id = ?').run(2 * 1024 * 1024, p1.id);
    sqlite.prepare('UPDATE site_version_files SET size_bytes = ?').run(2 * 1024 * 1024);

    expect(await getActiveStorageBytes(env, personalOrgId('free-user'))).toBe(freeLimit);

    // Replacing with a 3 MB v4 exceeds 50 MB even after pruning v1 (2 MB): 50 - 2 + 3 = 51 > 50 -> 413!
    const tooLarge = await fetchWorker(`/sites/${p1.id}/replacements`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${FREE_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'demo', rootPath: 'index.html', fileCount: 1, totalBytes: 3 * 1024 * 1024 }),
    });
    expect(tooLarge.status).toBe(413);

    // Replacing with a 2 MB v4 succeeds because pruning v1 frees 2 MB: 50 - 2 + 2 = 50 <= 50 -> 201!
    const fitsAfterPrune = await fetchWorker(`/sites/${p1.id}/replacements`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${FREE_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'demo', rootPath: 'index.html', fileCount: 1, totalBytes: 2 * 1024 * 1024 }),
    });
    expect(fitsAfterPrune.status).toBe(201);
  });

  it('removes all versions and R2 objects on DELETE /sites/:id', async () => {
    const { published: p1 } = await publishNewSite(FREE_KEY, { 'index.html': '<h1>v1</h1>', 'a.txt': 'alpha' });
    await replaceSite(FREE_KEY, p1.id, { 'index.html': '<h1>v2</h1>', 'b.txt': 'beta' });
    expect(bucket.objects.size).toBe(4);

    const del = await fetchWorker(`/sites/${p1.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${FREE_KEY}` },
    });
    expect(del.status).toBe(200);

    expect(bucket.objects.size).toBe(0);
    expect(sqlite.prepare('SELECT COUNT(*) AS c FROM site_versions WHERE site_id = ?').get(p1.id)).toEqual({ c: 0 });
    expect(sqlite.prepare('SELECT COUNT(*) AS c FROM site_version_files').get()).toEqual({ c: 0 });
    expect(sqlite.prepare('SELECT COUNT(*) AS c FROM site_files WHERE site_id = ?').get(p1.id)).toEqual({ c: 0 });
  });

  it('removes all versions and R2 objects when expired sites are cleaned by cron or expired on read', async () => {
    const { published: s1 } = await publishNewSite(FREE_KEY, { 'index.html': '<h1>s1-v1</h1>' });
    await replaceSite(FREE_KEY, s1.id, { 'index.html': '<h1>s1-v2</h1>' });

    const { published: s2 } = await publishNewSite(FREE_KEY, { 'index.html': '<h1>s2-v1</h1>' });
    await replaceSite(FREE_KEY, s2.id, { 'index.html': '<h1>s2-v2</h1>' });

    expect(bucket.objects.size).toBe(4);

    // Expire both sites
    sqlite.prepare("UPDATE sites SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id IN (?, ?)").run(s1.id, s2.id);

    // Trigger expiry-on-read via serveSite on s2 (which soft-deletes sites + live site_files without touching site_versions)
    const servedExpired = await fetchWorker(`/s/${s2.id}/`);
    expect(servedExpired.status).toBe(410);

    // Cron cleanup cleans both s1 (expired) and s2 (orphaned versions of soft-deleted site)
    await handleCleanup(env);

    expect(bucket.objects.size).toBe(0);
    expect(sqlite.prepare('SELECT COUNT(*) AS c FROM site_versions').get()).toEqual({ c: 0 });
    expect(sqlite.prepare('SELECT COUNT(*) AS c FROM site_version_files').get()).toEqual({ c: 0 });
  });

  it('keeps anonymous tier (0 versions kept) behaving identically to today', async () => {
    const { published } = await publishNewSite(null, { 'index.html': '<h1>anon</h1>' });
    expect(published.version).toBeUndefined();
    expect(sqlite.prepare('SELECT COUNT(*) AS c FROM site_versions').get()).toEqual({ c: 0 });
    expect(sqlite.prepare('SELECT COUNT(*) AS c FROM site_version_files').get()).toEqual({ c: 0 });

    const served = await fetchWorker(`/s/${published.id}/`);
    expect(served.status).toBe(200);
    expect(await served.text()).toBe('<h1>anon</h1>');
  });

  it('backfills v1 for a legacy published site on its first replacement so rollback works immediately', async () => {
    const { published: p1 } = await publishNewSite(FREE_KEY, { 'index.html': '<h1>legacy-v1</h1>' });
    // Simulate a site published before versioning existed by removing its version rows.
    sqlite.prepare('DELETE FROM site_version_files').run();
    sqlite.prepare('DELETE FROM site_versions WHERE site_id = ?').run(p1.id);

    await replaceSite(FREE_KEY, p1.id, { 'index.html': '<h1>new-v2</h1>' }, { label: 'first versioned deploy' });

    const history = await (await fetchWorker(`/sites/${p1.id}/versions`, {
      headers: { Authorization: `Bearer ${FREE_KEY}` },
    })).json() as { versions: Array<{ number: number; label: string | null }> };
    expect(history.versions.map(v => [v.number, v.label])).toEqual([
      [2, 'first versioned deploy'],
      [1, null],
    ]);

    const rb = await fetchWorker(`/sites/${p1.id}/versions/1/rollback`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${FREE_KEY}` },
    });
    expect(rb.status).toBe(200);
    expect(await (await fetchWorker(`/s/${p1.id}/`)).text()).toBe('<h1>legacy-v1</h1>');
  });

  it('enforces auth, ownership, draft, expiry, and validation errors on version endpoints', async () => {
    const { published: p1 } = await publishNewSite(FREE_KEY, { 'index.html': '<h1>v1</h1>' });

    // Unauthenticated
    expect((await fetchWorker(`/sites/${p1.id}/versions`)).status).toBe(401);
    expect((await fetchWorker(`/sites/${p1.id}/versions/1/rollback`, { method: 'POST' })).status).toBe(401);

    // Non-member (different org) receives 404 site_not_found matching routes/sites.ts
    expect((await fetchWorker(`/sites/${p1.id}/versions`, {
      headers: { Authorization: `Bearer ${OTHER_KEY}` },
    })).status).toBe(404);
    expect((await fetchWorker(`/sites/${p1.id}/versions/1/rollback`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${OTHER_KEY}` },
    })).status).toBe(404);

    // Missing site
    expect((await fetchWorker('/sites/does-not-exist/versions', {
      headers: { Authorization: `Bearer ${FREE_KEY}` },
    })).status).toBe(404);

    // Invalid version number
    for (const bad of ['0', '-1', 'abc', '1.5']) {
      const res = await fetchWorker(`/sites/${p1.id}/versions/${bad}/rollback`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${FREE_KEY}` },
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'invalid_version_number' });
    }

    // Missing version number
    const missingVer = await fetchWorker(`/sites/${p1.id}/versions/99/rollback`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${FREE_KEY}` },
    });
    expect(missingVer.status).toBe(404);
    expect(await missingVer.json()).toMatchObject({ code: 'version_not_found' });

    // Unpublished draft cannot be rolled back
    const draftRes = await fetchWorker('/sites', {
      method: 'POST',
      headers: { Authorization: `Bearer ${FREE_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'draft', rootPath: 'index.html', fileCount: 1, totalBytes: 10 }),
    });
    const draft = await draftRes.json() as { id: string; token: string };
    const draftRb = await fetchWorker(`/sites/${draft.id}/versions/1/rollback`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${FREE_KEY}` },
    });
    expect(draftRb.status).toBe(409);
    expect(await draftRb.json()).toMatchObject({ code: 'site_not_published' });

    // Invalid label on publish
    await fetchWorker(`/sites/${draft.id}/files?path=index.html`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${FREE_KEY}`, 'X-Site-Token': draft.token, 'Content-Type': 'text/html' },
      body: '<h1>ok</h1>',
    });
    const badLabel = await fetchWorker(`/sites/${draft.id}/publish`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${FREE_KEY}`, 'X-Site-Token': draft.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'x'.repeat(201) }),
    });
    expect(badLabel.status).toBe(400);
    expect(await badLabel.json()).toMatchObject({ code: 'invalid_label' });

    // Expired site returns 410 and removes its versions & R2 objects
    sqlite.prepare("UPDATE sites SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(p1.id);
    const expiredVersions = await fetchWorker(`/sites/${p1.id}/versions`, {
      headers: { Authorization: `Bearer ${FREE_KEY}` },
    });
    expect(expiredVersions.status).toBe(410);
    expect(sqlite.prepare('SELECT COUNT(*) AS c FROM site_versions WHERE site_id = ?').get(p1.id)).toEqual({ c: 0 });
  });

  it('guards rollback batch against concurrent pruning so live site_files are never wiped', async () => {
    const { published: p1 } = await publishNewSite(FREE_KEY, { 'index.html': '<h1>v1</h1>' });
    await replaceSite(FREE_KEY, p1.id, { 'index.html': '<h1>v2-live</h1>' });

    const v1 = sqlite.prepare(
      'SELECT id, site_id, number, root_path, size_bytes, file_count, created_at, created_by, label FROM site_versions WHERE site_id = ? AND number = 1',
    ).get(p1.id) as {
      id: string;
      site_id: string;
      number: number;
      root_path: string;
      size_bytes: number;
      file_count: number;
      created_at: string;
      created_by: string | null;
      label: string | null;
    };

    // Simulate v1 being pruned concurrently right before the rollback batch executes.
    sqlite.prepare('DELETE FROM site_version_files WHERE version_id = ?').run(v1.id);
    sqlite.prepare('DELETE FROM site_versions WHERE id = ?').run(v1.id);

    const rollback = buildRollbackSiteVersionStatements(env.DB, {
      siteId: p1.id,
      targetVersion: v1,
      createdAt: new Date().toISOString(),
      createdBy: 'free-user',
      versionsKept: 3,
    });
    await env.DB.batch(rollback.statements);

    // No new version created AND live site remains 100% intact!
    expect(await getSiteVersionById(env.DB, rollback.versionId)).toBeNull();
    const live = await fetchWorker(`/s/${p1.id}/`);
    expect(live.status).toBe(200);
    expect(await live.text()).toBe('<h1>v2-live</h1>');
  });

  it('guards initialOnly publish snapshot against duplicate v1 creation', async () => {
    const { published: p1 } = await publishNewSite(FREE_KEY, { 'index.html': '<h1>v1</h1>' });

    // Running a second initialOnly snapshot for the same site is a safe no-op.
    const dup = buildSnapshotSiteVersionStatements(env.DB, {
      siteId: p1.id,
      rootPath: 'index.html',
      sizeBytes: 11,
      fileCount: 1,
      createdAt: new Date().toISOString(),
      createdBy: 'free-user',
      label: 'duplicate',
      initialOnly: true,
    });
    await env.DB.batch(dup.statements);

    expect(await getSiteVersionById(env.DB, dup.versionId)).toBeNull();
    expect(sqlite.prepare('SELECT COUNT(*) AS c FROM site_versions WHERE site_id = ?').get(p1.id)).toEqual({ c: 1 });
  });

  it('deduplicates and bulk-deletes R2 keys across multi-version sites without re-deleting live keys', async () => {
    const { published: p1 } = await publishNewSite(PRO_KEY, {
      'index.html': '<h1>v1</h1>',
      'a.txt': 'a1',
      'b.txt': 'b1',
    });
    await replaceSite(PRO_KEY, p1.id, { 'index.html': '<h1>v2</h1>', 'a.txt': 'a2', 'b.txt': 'b2' });
    await replaceSite(PRO_KEY, p1.id, { 'index.html': '<h1>v3</h1>', 'a.txt': 'a3', 'b.txt': 'b3' });
    // Roll back to v1 (v4 shares v1's keys) and then back to v2 (v5 shares v2's keys, which are also live!)
    expect((await fetchWorker(`/sites/${p1.id}/versions/1/rollback`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${PRO_KEY}` },
    })).status).toBe(200);
    expect((await fetchWorker(`/sites/${p1.id}/versions/2/rollback`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${PRO_KEY}` },
    })).status).toBe(200);

    // 5 versions * 3 files = 15 version-file rows, but only 9 unique R2 objects (3 live + 6 non-live).
    expect(bucket.objects.size).toBe(9);
    const liveKeys = new Set(
      (sqlite.prepare('SELECT r2_key FROM site_files WHERE site_id = ?').all(p1.id) as Array<{ r2_key: string }>)
        .map(row => row.r2_key),
    );
    expect(liveKeys.size).toBe(3);

    bucket.deleteCalls = [];
    const delRes = await fetchWorker(`/sites/${p1.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${PRO_KEY}` },
    });
    expect(delRes.status).toBe(200);

    // First delete call comes from deleteSiteVersionsAndObjects: 1 bulk call with ONLY the 6 distinct non-live keys!
    expect(bucket.deleteCalls[0]).toHaveLength(6);
    for (const key of bucket.deleteCalls[0]) {
      expect(liveKeys.has(key)).toBe(false);
    }

    // No R2 key was deleted more than once across the entire site deletion.
    const allDeletedKeys = bucket.deleteCalls.flat();
    expect(allDeletedKeys).toHaveLength(9);
    expect(new Set(allDeletedKeys).size).toBe(9);

    expect(bucket.objects.size).toBe(0);
    expect(sqlite.prepare('SELECT COUNT(*) AS c FROM site_versions WHERE site_id = ?').get(p1.id)).toEqual({ c: 0 });
    expect(sqlite.prepare('SELECT COUNT(*) AS c FROM pending_r2_deletions').get()).toEqual({ c: 0 });
  });

  it('chunks bulk R2 deletes up to 1000 keys, bounds work per invocation, and resumes via pending_r2_deletions', async () => {
    const { published: p1 } = await publishNewSite(PRO_KEY, { 'index.html': '<h1>live</h1>', 'live.js': 'ok' });

    // Seed 2,500 distinct non-live objects across 5 versions (with overlapping keys across versions).
    const insertVersion = sqlite.prepare(
      'INSERT INTO site_versions (id, site_id, number, root_path, size_bytes, file_count) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const insertVersionFile = sqlite.prepare(
      'INSERT INTO site_version_files (version_id, path, r2_key, size_bytes, content_type) VALUES (?, ?, ?, ?, ?)',
    );
    const payload = new TextEncoder().encode('x').buffer;
    for (let v = 2; v <= 6; v++) {
      const vid = `bulk-v${v}`;
      insertVersion.run(vid, p1.id, v, 'index.html', 600, 600);
      for (let i = 0; i < 500; i++) {
        const key = `sites/${p1.id}/objects/v${v}-f${String(i).padStart(4, '0')}`;
        insertVersionFile.run(vid, `f${i}.txt`, key, 1, 'text/plain');
        bucket.objects.set(key, { body: payload, contentType: 'text/plain' });
      }
      // Also add 100 shared keys duplicated across versions to verify DISTINCT deduplication
      for (let i = 0; i < 100; i++) {
        const sharedKey = `sites/${p1.id}/objects/v2-f${String(i).padStart(4, '0')}`;
        insertVersionFile.run(vid, `dup${i}.txt`, sharedKey, 1, 'text/plain');
      }
    }
    expect(bucket.objects.size).toBe(2502); // 2500 non-live + 2 live

    bucket.deleteCalls = [];
    // Bound immediate R2 deletes to 2 batches (= 2,000 keys); remaining 500 stay in pending_r2_deletions.
    await deleteSiteVersionsAndObjects(env, p1.id, { maxDeleteBatches: 2 });

    expect(bucket.deleteCalls.map(call => call.length)).toEqual([1000, 1000]);
    expect(bucket.objects.size).toBe(502); // 500 queued + 2 live untouched
    expect(sqlite.prepare('SELECT COUNT(*) AS c FROM pending_r2_deletions').get()).toEqual({ c: 500 });
    expect(sqlite.prepare('SELECT COUNT(*) AS c FROM site_versions WHERE site_id = ?').get(p1.id)).toEqual({ c: 0 });

    // Next cron run drains the remaining 500 keys in 1 bulk R2 delete call.
    bucket.deleteCalls = [];
    await handleCleanup(env);
    expect(bucket.deleteCalls.map(call => call.length)).toEqual([500]);
    expect(bucket.objects.size).toBe(2); // Live keys still intact since site did not expire
    expect(sqlite.prepare('SELECT COUNT(*) AS c FROM pending_r2_deletions').get()).toEqual({ c: 0 });
  });

  it('uses a single bulk R2 delete call for a multi-version expired site in handleCleanup', async () => {
    const { published: p1 } = await publishNewSite(PRO_KEY, { 'index.html': 'v1', 'a.txt': '1' });
    await replaceSite(PRO_KEY, p1.id, { 'index.html': 'v2', 'a.txt': '2' });
    await replaceSite(PRO_KEY, p1.id, { 'index.html': 'v3', 'a.txt': '3' });
    await replaceSite(PRO_KEY, p1.id, { 'index.html': 'v4', 'a.txt': '4' });
    expect(bucket.objects.size).toBe(8);

    sqlite.prepare("UPDATE sites SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(p1.id);
    bucket.deleteCalls = [];

    await handleCleanup(env);

    expect(bucket.deleteCalls).toHaveLength(1);
    expect(bucket.deleteCalls[0]).toHaveLength(8);
    expect(bucket.objects.size).toBe(0);
    expect(sqlite.prepare('SELECT COUNT(*) AS c FROM site_versions WHERE site_id = ?').get(p1.id)).toEqual({ c: 0 });
  });

  it('isolates a throwing site cleanup so remaining expired sites and cleanup jobs still complete', async () => {
    const { published: badSite } = await publishNewSite(FREE_KEY, { 'index.html': '<h1>bad</h1>' });
    await replaceSite(FREE_KEY, badSite.id, { 'index.html': '<h1>bad-v2</h1>' });
    const { published: goodSite } = await publishNewSite(FREE_KEY, { 'index.html': '<h1>good</h1>' });
    await replaceSite(FREE_KEY, goodSite.id, { 'index.html': '<h1>good-v2</h1>' });

    // Expire both sites, plus seed an expired auth session and an old visit row (>400 days)
    sqlite.prepare("UPDATE sites SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id IN (?, ?)").run(badSite.id, goodSite.id);
    sqlite.prepare("INSERT INTO auth_sessions (session_id, expires_at) VALUES ('old-sess', '2000-01-01T00:00:00.000Z')").run();
    sqlite.prepare("INSERT INTO site_visits (site_id, day, device, visits) VALUES (?, '2020-01-01', 'desktop', 5)").run(goodSite.id);

    // Inject a D1 failure ONLY when deleting versions for badSite
    const baseDb = env.DB;
    const faultyDb: D1Database = {
      ...baseDb,
      prepare(sql: string) {
        const stmt = baseDb.prepare(sql);
        const origBind = stmt.bind.bind(stmt);
        stmt.bind = (...args: unknown[]) => {
          const bound = origBind(...args);
          if (sql.includes('FROM site_versions') && args.includes(badSite.id)) {
            bound.first = async () => {
              throw new Error('simulated D1 failure on badSite');
            };
          }
          return bound;
        };
        return stmt;
      },
      batch: baseDb.batch.bind(baseDb),
      exec: baseDb.exec.bind(baseDb),
    } as unknown as D1Database;

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(handleCleanup({ ...env, DB: faultyDb })).resolves.toBeUndefined();
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining(`Failed to clean up expired site ${badSite.id}`),
      expect.any(Error),
    );
    errorSpy.mockRestore();

    // badSite remains unmarked for retry; goodSite + auth_sessions + old site_visits are all cleaned!
    expect(sqlite.prepare('SELECT deleted_at FROM sites WHERE id = ?').get(badSite.id)).toEqual({ deleted_at: null });
    expect((sqlite.prepare('SELECT deleted_at FROM sites WHERE id = ?').get(goodSite.id) as { deleted_at: string | null }).deleted_at).not.toBeNull();
    expect(sqlite.prepare('SELECT COUNT(*) AS c FROM site_versions WHERE site_id = ?').get(goodSite.id)).toEqual({ c: 0 });
    expect(sqlite.prepare('SELECT COUNT(*) AS c FROM auth_sessions').get()).toEqual({ c: 0 });
    expect(sqlite.prepare('SELECT COUNT(*) AS c FROM site_visits').get()).toEqual({ c: 0 });
    // goodSite's 2 R2 objects were deleted, while badSite's 2 objects remain untouched for retry
    expect(bucket.objects.size).toBe(2);
  });

  it('handles tier downgrade from Pro (20 kept) to Free (3 kept) on replace and rollback without deleting referenced objects', async () => {
    // Publish 6 versions as Pro (all 6 retained since Pro keeps 20)
    const { published: p1 } = await publishNewSite(PRO_KEY, {
      'index.html': '<h1>v1</h1>',
      'shared-with-v5.txt': 'shared-payload',
    });
    const v1Rows = sqlite.prepare('SELECT path, r2_key FROM site_files WHERE site_id = ?').all(p1.id) as Array<{
      path: string;
      r2_key: string;
    }>;
    const v1OnlyKey = v1Rows.find(r => r.path === 'index.html')!.r2_key;
    const sharedWithV5Key = v1Rows.find(r => r.path === 'shared-with-v5.txt')!.r2_key;

    await replaceSite(PRO_KEY, p1.id, { 'index.html': '<h1>v2</h1>' });
    const v2Key = (sqlite.prepare('SELECT r2_key FROM site_files WHERE site_id = ? AND path = ?').get(p1.id, 'index.html') as { r2_key: string }).r2_key;
    await replaceSite(PRO_KEY, p1.id, { 'index.html': '<h1>v3</h1>' });
    const v3Key = (sqlite.prepare('SELECT r2_key FROM site_files WHERE site_id = ? AND path = ?').get(p1.id, 'index.html') as { r2_key: string }).r2_key;
    await replaceSite(PRO_KEY, p1.id, { 'index.html': '<h1>v4</h1>' });
    const v4Key = (sqlite.prepare('SELECT r2_key FROM site_files WHERE site_id = ? AND path = ?').get(p1.id, 'index.html') as { r2_key: string }).r2_key;
    await replaceSite(PRO_KEY, p1.id, { 'index.html': '<h1>v5</h1>', 'shared-with-v5.txt': 'shared-payload' });
    const v5 = sqlite.prepare('SELECT id FROM site_versions WHERE site_id = ? AND number = 5').get(p1.id) as { id: string };
    const v5DupSharedKey = (sqlite.prepare(
      'SELECT r2_key FROM site_version_files WHERE version_id = ? AND path = ?',
    ).get(v5.id, 'shared-with-v5.txt') as { r2_key: string }).r2_key;
    // Share the exact R2 object between v1 (will be pruned) and v5 (will be retained after downgrade)
    sqlite.prepare('UPDATE site_version_files SET r2_key = ? WHERE version_id = ? AND path = ?')
      .run(sharedWithV5Key, v5.id, 'shared-with-v5.txt');
    sqlite.prepare('UPDATE site_files SET r2_key = ? WHERE site_id = ? AND path = ?')
      .run(sharedWithV5Key, p1.id, 'shared-with-v5.txt');
    bucket.objects.delete(v5DupSharedKey);

    await replaceSite(PRO_KEY, p1.id, { 'index.html': '<h1>v6</h1>' });
    const v6Key = (sqlite.prepare('SELECT r2_key FROM site_files WHERE site_id = ? AND path = ?').get(p1.id, 'index.html') as { r2_key: string }).r2_key;

    expect(sqlite.prepare('SELECT COUNT(*) AS c FROM site_versions WHERE site_id = ?').get(p1.id)).toEqual({ c: 6 });

    // Downgrade personal org plan from Pro (20 kept) to Free (3 kept)
    sqlite.prepare("UPDATE orgs SET plan = 'free' WHERE id = ?").run(personalOrgId('pro-user'));

    // Next replace (v7) prunes v1..v4 down to 3 kept versions: [7, 6, 5]
    await replaceSite(PRO_KEY, p1.id, { 'index.html': '<h1>v7</h1>' });
    const v7Key = (sqlite.prepare('SELECT r2_key FROM site_files WHERE site_id = ? AND path = ?').get(p1.id, 'index.html') as { r2_key: string }).r2_key;

    const versionsAfterDowngrade = await (await fetchWorker(`/sites/${p1.id}/versions`, {
      headers: { Authorization: `Bearer ${PRO_KEY}` },
    })).json() as { versionsKept: number; versions: Array<{ number: number }> };
    expect(versionsAfterDowngrade.versionsKept).toBe(3);
    expect(versionsAfterDowngrade.versions.map(v => v.number)).toEqual([7, 6, 5]);

    // Unreferenced objects from pruned v1..v4 are deleted
    expect(bucket.objects.has(v1OnlyKey)).toBe(false);
    expect(bucket.objects.has(v2Key)).toBe(false);
    expect(bucket.objects.has(v3Key)).toBe(false);
    expect(bucket.objects.has(v4Key)).toBe(false);

    // Shared object referenced by retained v5 AND all objects of v5, v6, v7 remain untouched
    expect(bucket.objects.has(sharedWithV5Key)).toBe(true);
    expect(bucket.objects.has(v6Key)).toBe(true);
    expect(bucket.objects.has(v7Key)).toBe(true);

    // Rolling back to v5 (while on Free) creates v8, prunes v5, yet keeps v5's objects alive via v8 + live!
    const rbToV5 = await fetchWorker(`/sites/${p1.id}/versions/5/rollback`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${PRO_KEY}` },
    });
    expect(rbToV5.status).toBe(200);
    expect(bucket.objects.has(sharedWithV5Key)).toBe(true);
    expect(await (await fetchWorker(`/s/${p1.id}/shared-with-v5.txt`)).text()).toBe('shared-payload');
    expect(await (await fetchWorker(`/s/${p1.id}/`)).text()).toBe('<h1>v5</h1>');
  });

  it('preserves static routing settings (cleanUrls, spaFallback, rewrites) across replacement and rollback', async () => {
    const { published: p1 } = await publishNewSite(
      PRO_KEY,
      {
        'index.html': '<h1>spa-v1</h1>',
        'about.html': '<h1>about-v1</h1>',
      },
      {
        slug: 'routed-demo',
        settings: {
          cleanUrls: true,
          spaFallback: true,
          rewrites: [{ source: '/legacy/*', destination: '/about.html' }],
        },
      },
    );

    await replaceSite(PRO_KEY, 'routed-demo', {
      'index.html': '<h1>spa-v2</h1>',
      'about.html': '<h1>about-v2</h1>',
    });

    // Routing works on v2 (clean URL, rewrite, SPA fallback)
    expect(await (await fetchWorker('/s/routed-demo/about')).text()).toBe('<h1>about-v2</h1>');
    expect(await (await fetchWorker('/s/routed-demo/legacy/old')).text()).toBe('<h1>about-v2</h1>');
    expect(await (await fetchWorker('/s/routed-demo/client/route')).text()).toBe('<h1>spa-v2</h1>');

    // Roll back to v1 -> routing settings stay intact and serve v1 files!
    const rb = await fetchWorker(`/sites/${p1.id}/versions/1/rollback`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${PRO_KEY}` },
    });
    expect(rb.status).toBe(200);
    expect(await (await fetchWorker('/s/routed-demo/about')).text()).toBe('<h1>about-v1</h1>');
    expect(await (await fetchWorker('/s/routed-demo/legacy/old')).text()).toBe('<h1>about-v1</h1>');
    expect(await (await fetchWorker('/s/routed-demo/client/route')).text()).toBe('<h1>spa-v1</h1>');
  });

  it('allows two members of one org to share version history, rollback, and unlimited tier (50 kept) while blocking outsiders with 404', async () => {
    // Seed a team org on the unlimited plan with two members (alice = owner, bob = member) plus an outsider (other-user).
    const aliceKey = 'vnsh_org_alice_versions_key';
    const bobKey = 'vnsh_org_bob_versions_key';
    sqlite.prepare("INSERT INTO users (id, github_username, tier) VALUES ('alice', 'alice', 'free'), ('bob', 'bob', 'free')").run();
    sqlite.prepare("INSERT INTO orgs (id, slug, name, plan, personal) VALUES ('org_tvc', 'tvc', 'The Vibe Company', 'unlimited', 0)").run();
    sqlite.prepare("INSERT INTO org_members (org_id, user_id, role) VALUES ('org_tvc', 'alice', 'owner'), ('org_tvc', 'bob', 'member')").run();
    sqlite.prepare("INSERT INTO api_keys (key_hash, user_id, org_id, source, kind) VALUES (?, 'alice', 'org_tvc', 'cli', 'personal')").run(await hashApiKey(aliceKey));
    sqlite.prepare("INSERT INTO api_keys (key_hash, user_id, org_id, source, kind) VALUES (?, 'bob', 'org_tvc', 'cli', 'personal')").run(await hashApiKey(bobKey));

    // Alice publishes v1 and replaces with v2 inside org_tvc
    const { published: p1 } = await publishNewSite(aliceKey, { 'index.html': '<h1>org-v1</h1>' }, {
      slug: 'tvc-tender',
      label: 'alice v1',
    });
    await replaceSite(aliceKey, 'tvc-tender', { 'index.html': '<h1>org-v2</h1>' }, { label: 'alice v2' });

    // Bob (another member of org_tvc) can list versions, sees unlimited versionsKept = 50, and sees org storage in GET /me
    const bobListRes = await fetchWorker(`/sites/${p1.id}/versions`, {
      headers: { Authorization: `Bearer ${bobKey}` },
    });
    expect(bobListRes.status).toBe(200);
    const bobList = await bobListRes.json() as {
      versionsKept: number;
      versionsBytes: number;
      versions: Array<{ number: number; createdBy: string | null; label: string | null }>;
    };
    expect(bobList.versionsKept).toBe(50);
    expect(bobList.versionsBytes).toBe(new TextEncoder().encode('<h1>org-v1</h1>').byteLength);
    expect(bobList.versions.map(v => [v.number, v.createdBy, v.label])).toEqual([
      [2, 'alice', 'alice v2'],
      [1, 'alice', 'alice v1'],
    ]);

    const bobMe = await (await fetchWorker('/me', {
      headers: { Authorization: `Bearer ${bobKey}` },
    })).json() as { stats: { site_versions_bytes: number }; limits: { versionsKept: number } };
    expect(bobMe.stats.site_versions_bytes).toBe(new TextEncoder().encode('<h1>org-v1</h1>').byteLength);
    expect(bobMe.limits.versionsKept).toBe(50);

    // Bob can roll back Alice's site to v1; createdBy records Bob
    const bobRollbackRes = await fetchWorker(`/sites/${p1.id}/versions/1/rollback`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bobKey}` },
    });
    expect(bobRollbackRes.status).toBe(200);
    expect(await bobRollbackRes.json()).toMatchObject({
      ok: true,
      rolledBackTo: 1,
      version: { number: 3, createdBy: 'bob', label: 'rollback of 1' },
    });
    expect(await (await fetchWorker('/s/tvc-tender/')).text()).toBe('<h1>org-v1</h1>');

    // Outsider gets 404 site_not_found on both GET /versions and POST /rollback (matching routes/sites.ts)
    const outsiderList = await fetchWorker(`/sites/${p1.id}/versions`, {
      headers: { Authorization: `Bearer ${OTHER_KEY}` },
    });
    expect(outsiderList.status).toBe(404);
    expect(await outsiderList.json()).toMatchObject({ code: 'site_not_found' });

    const outsiderRollback = await fetchWorker(`/sites/${p1.id}/versions/2/rollback`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${OTHER_KEY}` },
    });
    expect(outsiderRollback.status).toBe(404);
    expect(await outsiderRollback.json()).toMatchObject({ code: 'site_not_found' });
  });
});

function withContentLength(init?: RequestInit): RequestInit | undefined {
  if (init?.body === null || init?.body === undefined) return init;

  let size: number | null = null;
  if (typeof init.body === 'string') {
    size = new TextEncoder().encode(init.body).byteLength;
  } else if (init.body instanceof URLSearchParams) {
    size = new TextEncoder().encode(init.body.toString()).byteLength;
  } else if (init.body instanceof ArrayBuffer) {
    size = init.body.byteLength;
  } else if (ArrayBuffer.isView(init.body)) {
    size = init.body.byteLength;
  }

  if (size === null) return init;
  const headers = new Headers(init.headers);
  if (!headers.has('Content-Length')) {
    headers.set('Content-Length', String(size));
  }
  return { ...init, headers };
}

class MemoryBucket {
  objects = new Map<string, { body: ArrayBuffer; contentType?: string }>();
  deleteCalls: string[][] = [];

  async put(key: string, body: ArrayBuffer | ReadableStream<Uint8Array>, options?: R2PutOptions): Promise<void> {
    this.objects.set(key, {
      body: await new Response(body).arrayBuffer(),
      contentType: options?.httpMetadata?.contentType,
    });
  }

  async get(key: string): Promise<{ body: ReadableStream | null } | null> {
    const object = this.objects.get(key);
    if (!object) return null;
    return { body: new Response(object.body).body };
  }

  async delete(keyOrKeys: string | string[]): Promise<void> {
    const keys = Array.isArray(keyOrKeys) ? keyOrKeys : [keyOrKeys];
    this.deleteCalls.push([...keys]);
    for (const key of keys) {
      this.objects.delete(key);
    }
  }
}
