import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const mocks = vi.hoisted(() => ({
  loadConfig: vi.fn(),
}));

vi.mock('../src/lib/config.js', () => ({
  loadConfig: mocks.loadConfig,
}));

vi.mock('../src/lib/clipboard.js', () => ({
  copyToClipboard: vi.fn(() => false),
}));

const { sitePresentCommand } = await import('../src/commands/site-present.js');
const { siteCommand } = await import('../src/commands/site.js');
const { siteInfoCommand } = await import('../src/commands/sites.js');
const { CliExit } = await import('../src/lib/output.js');

const API = 'https://api.vanish.test';

interface Call {
  method: string;
  path: string;
  body: unknown;
}

describe('presentation CLI', () => {
  let calls: Call[];
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;
  let routes: Record<string, (call: Call) => Response>;
  let folder: string;

  beforeEach(() => {
    calls = [];
    routes = {};
    mocks.loadConfig.mockReturnValue({ api_url: API, api_key: 'vnsh_key' });
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.stubGlobal('fetch', vi.fn(async (input: string, init: RequestInit = {}) => {
      const url = new URL(input);
      const call: Call = {
        method: init.method || 'GET',
        path: url.pathname,
        body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
      };
      calls.push(call);
      const handler = routes[`${call.method} ${call.path}`];
      if (!handler) {
        if (call.method === 'PUT' && call.path.endsWith('/files')) return json({ ok: true });
        return json({ error: 'Not found', code: 'not_found' }, 404);
      }
      return handler(call);
    }));
    folder = mkdtempSync(join(tmpdir(), 'vanish-present-'));
    writeFileSync(join(folder, 'index.html'), '<h1>hi</h1>');
    process.exitCode = undefined;
  });

  afterEach(() => {
    rmSync(folder, { recursive: true, force: true });
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  it('sites present resolves a channel and patches the presentation', async () => {
    routes['GET /sites/channels/tender'] = () => json({ channel: 'tender', site: { id: 'site123', url: 'https://tender.vanish.sh/' } });
    routes['PATCH /sites/site123/settings'] = () => json({ siteId: 'site123', settings: { presentation: 'tablet', cleanUrls: true } });

    await sitePresentCommand('tender', 'Tablet', { json: true });

    expect(calls.find(call => call.method === 'PATCH')).toEqual({
      method: 'PATCH',
      path: '/sites/site123/settings',
      body: { presentation: 'tablet' },
    });
    expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toEqual({
      ok: true,
      siteId: 'site123',
      presentation: 'tablet',
      settings: { presentation: 'tablet', cleanUrls: true },
    });
  });

  it('sites present accepts a plain site id and reports server errors with their code', async () => {
    routes['PATCH /sites/abc/settings'] = () => json({ error: 'Presentation mode is not available on the anonymous tier', code: 'presentation_not_available' }, 403);

    await expect(sitePresentCommand('abc', 'mobile', { json: true })).rejects.toBeInstanceOf(CliExit);
    expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toMatchObject({ ok: false, code: 'presentation_not_available', status: 403 });
  });

  it('sites present rejects unknown modes before any request', async () => {
    await expect(sitePresentCommand('abc', 'watch', { json: true })).rejects.toBeInstanceOf(CliExit);
    expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toMatchObject({ ok: false, code: 'invalid_presentation' });
    expect(calls).toEqual([]);
  });

  it('site --present sends the presentation with the publish and reports it', async () => {
    mockAccountAndPublish();
    const until = '2027-03-31';
    routes['POST /sites/draft1/publish'] = () => json(published('draft1', 'mobile', until));

    await siteCommand(folder, { root: 'index.html', present: 'mobile', until, json: true, clipboard: false });

    const publish = calls.find(call => call.path === '/sites/draft1/publish');
    expect(calls.find(call => call.path === '/sites' && call.method === 'POST')?.body).toMatchObject({ until });
    expect(publish?.body).toEqual({ settings: { presentation: 'mobile' } });
    expect(JSON.parse(String(logSpy.mock.calls.at(-1)![0]))).toMatchObject({
      id: 'draft1', presentation: 'mobile', keepUntil: until,
    });
  });

  it('site --present also applies to replacements', async () => {
    mockAccountAndPublish();
    routes['POST /sites/site123/replacements'] = () => json({ id: 'draft2', token: 'tok2', targetId: 'site123', rootPath: 'index.html', fileCount: 1, maxFiles: 10, maxBytes: null, expires: null }, 201);
    routes['POST /sites/site123/replacements/draft2/publish'] = () => json(published('site123', 'desktop', 'never'));

    await siteCommand(folder, { root: 'index.html', update: 'site123', present: 'desktop', json: true, clipboard: false });

    expect(calls.find(call => call.path.endsWith('/draft2/publish'))?.body).toMatchObject({ settings: { presentation: 'desktop' } });
    expect(JSON.parse(String(logSpy.mock.calls.at(-1)![0]))).toMatchObject({ id: 'site123', keepUntil: 'never' });
  });

  it('site --present validates the mode and requires login', async () => {
    await expect(siteCommand(folder, { root: 'index.html', present: 'phone', json: true })).rejects.toBeInstanceOf(CliExit);
    expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toMatchObject({ code: 'invalid_presentation' });

    mocks.loadConfig.mockReturnValue({ api_url: API });
    await expect(siteCommand(folder, { root: 'index.html', present: 'mobile', json: true })).rejects.toBeInstanceOf(CliExit);
    expect(JSON.parse(String(logSpy.mock.calls[1][0]))).toMatchObject({ code: 'presentation_requires_auth' });
    expect(calls).toEqual([]);
  });

  it('site without --present sends no settings', async () => {
    mockAccountAndPublish();
    await siteCommand(folder, { root: 'index.html', json: true, clipboard: false });
    expect(calls.find(call => call.path === '/sites/draft1/publish')?.body).toEqual({});
    expect(JSON.parse(String(logSpy.mock.calls.at(-1)![0]))).toMatchObject({ keepUntil: null });
  });

  it('an update without --present never sends or invents a presentation', async () => {
    mockAccountAndPublish();
    routes['GET /sites/site123'] = () => json({
      id: 'site123', url: 'https://x.vanish.sh/', root_path: 'index.html', file_count: 1, size_bytes: 10,
      settings: { presentation: 'mobile', cleanUrls: true, spaFallback: false, rewrites: [], notFoundPath: null, keepUntil: null },
    });
    routes['POST /sites/site123/replacements'] = () => json({ id: 'draft2', token: 'tok2', targetId: 'site123', rootPath: 'index.html', fileCount: 1, maxFiles: 10, maxBytes: null, expires: null }, 201);
    routes['POST /sites/site123/replacements/draft2/publish'] = () => json(published('site123', 'mobile', 'never'));

    await siteCommand(folder, { root: 'index.html', update: 'site123', json: true, clipboard: false });

    const body = calls.find(call => call.path.endsWith('/draft2/publish'))?.body as { settings?: Record<string, unknown> };
    expect(body.settings ?? {}).not.toHaveProperty('presentation');
  });

  it('sites info shows the presentation', async () => {
    routes['GET /sites/site123'] = () => json({
      id: 'site123', url: 'https://x.vanish.sh/', root_path: 'index.html', file_count: 1, size_bytes: 10,
      expires_at: '2027-03-31T23:59:59.999Z', settings: { presentation: 'mobile', keepUntil: '2027-03-31' },
    });
    routes['GET /sites/site123/files'] = () => json({ site: {}, files: [] });

    await siteInfoCommand('site123', {});
    expect(logSpy.mock.calls.map(args => String(args[0]))).toContain('Presentation: mobile');
    expect(errSpy).not.toHaveBeenCalled();

    await siteInfoCommand('site123', { json: true });
    expect(JSON.parse(String(logSpy.mock.calls.at(-1)![0]))).toMatchObject({ keepUntil: '2027-03-31', files: [] });
  });

  function mockAccountAndPublish() {
    routes['GET /me'] = () => json({
      id: 'u1', username: 'u', email: null, tier: 'pro', created_at: '',
      stats: { total_uploads: 0, total_bytes: 0 },
      limits: { maxFileSize: 1e9, maxTotalStorage: 1e10, maxExpiryHours: 720, imageOnly: false, customTtl: true, rateLimit: 500 },
    });
    routes['POST /sites'] = () => json({ id: 'draft1', token: 'tok', url: 'https://draft1.vanish.sh/', name: 'x', rootPath: 'index.html', slug: null, fileCount: 1, maxFiles: 10, maxBytes: null, expires: null }, 201);
    routes['POST /sites/draft1/publish'] = (call) => json(published('draft1', (call.body as { settings?: { presentation?: string } })?.settings?.presentation ?? 'none'));
  }
});

function published(id: string, presentation: string, keepUntil?: string) {
  return { ok: true, id, url: `https://${id}.vanish.sh/`, rootPath: 'index.html', size: 11, fileCount: 1, expires: null, settings: { presentation, keepUntil } };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}
