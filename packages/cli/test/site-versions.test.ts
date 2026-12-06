import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CliExit } from '../src/lib/output.js';

const mocks = vi.hoisted(() => ({
  loadConfig: vi.fn(),
  copyToClipboard: vi.fn(),
  client: {
    me: vi.fn(),
    createSite: vi.fn(),
    createSiteReplacement: vi.fn(),
    uploadSiteFile: vi.fn(),
    publishSite: vi.fn(),
    publishSiteReplacement: vi.fn(),
    deleteSite: vi.fn(),
    getSiteChannel: vi.fn(),
    listSiteVersions: vi.fn(),
    rollbackSiteVersion: vi.fn(),
  },
}));

vi.mock('../src/lib/config.js', () => ({
  loadConfig: mocks.loadConfig,
}));

vi.mock('../src/lib/clipboard.js', () => ({
  copyToClipboard: mocks.copyToClipboard,
}));

vi.mock('../src/lib/api-client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api-client.js')>();
  return {
    ...actual,
    VanishClient: vi.fn(function () {
      return mocks.client;
    }),
  };
});

const { siteVersionsCommand, siteRollbackCommand } = await import('../src/commands/site-versions.js');
const { siteCommand } = await import('../src/commands/site.js');
const { VanishApiError } = await import('../src/lib/api-client.js');

describe('CLI site versions and rollback commands', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;
  let stderrSpy: ReturnType<typeof vi.spyOn>;
  const tempDirs: string[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.loadConfig.mockReturnValue({
      api_url: 'https://vanish.test',
      api_key: 'vnsh_test_key',
    });
    mocks.copyToClipboard.mockReturnValue(false);
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeFolder(files: Record<string, string>): string {
    const dir = mkdtempSync(join(tmpdir(), 'vanish-versions-cli-'));
    tempDirs.push(dir);
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(dir, name), content);
    }
    return dir;
  }

  it('lists versions for a channel in JSON and human formats', async () => {
    mocks.client.getSiteChannel.mockResolvedValue({
      channel: 'demo-chan',
      site: { id: 'site123' },
    });
    const payload = {
      siteId: 'site123',
      url: 'https://demo.vanish.sh/',
      currentVersion: 2,
      versionsKept: 20,
      versionsBytes: 1024,
      versions: [
        {
          id: 'ver2',
          number: 2,
          rootPath: 'index.html',
          sizeBytes: 2048,
          fileCount: 3,
          createdAt: '2026-12-06T20:10:00.000Z',
          createdBy: 'u1',
          label: 'v2 après retours',
          current: true,
        },
        {
          id: 'ver1',
          number: 1,
          rootPath: 'index.html',
          sizeBytes: 1024,
          fileCount: 2,
          createdAt: '2026-12-06T20:00:00.000Z',
          createdBy: 'u1',
          label: null,
          current: false,
        },
      ],
    };
    mocks.client.listSiteVersions.mockResolvedValue(payload);

    await siteVersionsCommand('demo-chan', { json: true });
    expect(mocks.client.listSiteVersions).toHaveBeenCalledWith('site123');
    expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toEqual(payload);

    logSpy.mockClear();
    await siteVersionsCommand('demo-chan', {});
    const output = logSpy.mock.calls.map(c => String(c[0])).join('\n');
    expect(output).toContain('v2 *');
    expect(output).toContain('v2 après retours');
    expect(output).toContain('v1');
  });

  it('prints a clear message when no versions exist', async () => {
    mocks.client.getSiteChannel.mockResolvedValue(null);
    mocks.client.listSiteVersions.mockResolvedValue({
      siteId: 'site123',
      url: 'https://site123.vanish.sh/',
      currentVersion: null,
      versionsKept: 3,
      versionsBytes: 0,
      versions: [],
    });

    await siteVersionsCommand('site123', {});
    expect(logSpy).toHaveBeenCalledWith('No versions recorded for this site.');
  });

  it('rolls back to the previous version by default and supports explicit --to N', async () => {
    mocks.client.getSiteChannel.mockResolvedValue({
      channel: 'demo-chan',
      site: { id: 'site123' },
    });
    mocks.client.listSiteVersions.mockResolvedValue({
      siteId: 'site123',
      url: 'https://demo.vanish.sh/',
      currentVersion: 2,
      versionsKept: 20,
      versionsBytes: 512,
      versions: [
        { id: 'v2', number: 2, rootPath: 'index.html', sizeBytes: 512, fileCount: 1, createdAt: '2026-12-06T20:10:00.000Z', createdBy: 'u1', label: null, current: true },
        { id: 'v1', number: 1, rootPath: 'index.html', sizeBytes: 512, fileCount: 1, createdAt: '2026-12-06T20:00:00.000Z', createdBy: 'u1', label: null, current: false },
      ],
    });
    mocks.client.rollbackSiteVersion.mockResolvedValue({
      ok: true,
      id: 'site123',
      url: 'https://demo.vanish.sh/',
      rootPath: 'index.html',
      size: 512,
      fileCount: 1,
      rolledBackTo: 1,
      version: {
        id: 'v3',
        number: 3,
        rootPath: 'index.html',
        sizeBytes: 512,
        fileCount: 1,
        createdAt: '2026-12-06T20:15:00.000Z',
        createdBy: 'u1',
        label: 'rollback of 1',
        current: true,
      },
    });

    await siteRollbackCommand('demo-chan', {});
    expect(mocks.client.listSiteVersions).toHaveBeenCalledWith('site123');
    expect(mocks.client.rollbackSiteVersion).toHaveBeenCalledWith('site123', 1);
    expect(logSpy).toHaveBeenCalledWith(
      'Rolled back https://demo.vanish.sh/ to v1 (now v3: rollback of 1)',
    );

    vi.clearAllMocks();
    mocks.loadConfig.mockReturnValue({ api_url: 'https://vanish.test', api_key: 'vnsh_test_key' });
    mocks.client.getSiteChannel.mockRejectedValue(
      new VanishApiError('Invalid channel', { error: 'Invalid channel', code: 'invalid_channel', status: 400 }),
    );
    mocks.client.rollbackSiteVersion.mockResolvedValue({
      ok: true,
      id: 'site123',
      url: 'https://demo.vanish.sh/',
      rootPath: 'index.html',
      size: 512,
      fileCount: 1,
      rolledBackTo: 2,
      version: {
        id: 'v4',
        number: 4,
        rootPath: 'index.html',
        sizeBytes: 512,
        fileCount: 1,
        createdAt: '2026-12-06T20:20:00.000Z',
        createdBy: 'u1',
        label: 'rollback of 2',
        current: true,
      },
    });

    await siteRollbackCommand('site123', { to: '2', json: true });
    expect(mocks.client.listSiteVersions).not.toHaveBeenCalled();
    expect(mocks.client.rollbackSiteVersion).toHaveBeenCalledWith('site123', 2);
    expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toMatchObject({
      ok: true,
      rolledBackTo: 2,
      version: { number: 4, label: 'rollback of 2' },
    });
  });

  it('fails cleanly when no previous version exists or --to is invalid or unauthenticated', async () => {
    mocks.client.getSiteChannel.mockResolvedValue(null);
    mocks.client.listSiteVersions.mockResolvedValue({
      siteId: 'site123',
      url: 'https://site123.vanish.sh/',
      currentVersion: 1,
      versionsKept: 3,
      versionsBytes: 0,
      versions: [
        { id: 'v1', number: 1, rootPath: 'index.html', sizeBytes: 100, fileCount: 1, createdAt: '2026-12-06T20:00:00.000Z', createdBy: 'u1', label: null, current: true },
      ],
    });

    await expect(siteRollbackCommand('site123', { json: true })).rejects.toBeInstanceOf(CliExit);
    expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toMatchObject({
      ok: false,
      code: 'no_previous_version',
    });

    logSpy.mockClear();
    await expect(siteRollbackCommand('site123', { to: 'abc', json: true })).rejects.toBeInstanceOf(CliExit);
    expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toMatchObject({
      ok: false,
      code: 'invalid_version_number',
    });

    logSpy.mockClear();
    mocks.loadConfig.mockReturnValue({ api_url: 'https://vanish.test' });
    await expect(siteVersionsCommand('site123', { json: true })).rejects.toBeInstanceOf(CliExit);
    expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toMatchObject({
      ok: false,
      code: 'auth_required',
    });
    expect(errSpy).not.toHaveBeenCalled();
  });

  it('passes --label through vanish site on both initial publish and replacement publish', async () => {
    const dir = makeFolder({ 'index.html': '<h1>hello</h1>' });
    mocks.client.me.mockResolvedValue({
      tier: 'pro',
      stats: { total_bytes: 0 },
      limits: { maxSiteSize: 1024 * 1024, maxTotalStorage: 1024 * 1024 },
    });
    mocks.client.createSite.mockResolvedValue({
      id: 'site1',
      token: 'vnst_1',
      url: 'https://site1.vanish.sh/',
      name: 'demo',
      rootPath: 'index.html',
      slug: 'site1',
      fileCount: 1,
      maxFiles: 5000,
      maxBytes: 1024 * 1024,
      expires: null,
    });
    mocks.client.uploadSiteFile.mockResolvedValue(undefined);
    mocks.client.publishSite.mockResolvedValue({
      ok: true,
      id: 'site1',
      url: 'https://site1.vanish.sh/',
      rootPath: 'index.html',
      size: 14,
      fileCount: 1,
      expires: null,
      version: {
        id: 'ver1',
        number: 1,
        rootPath: 'index.html',
        sizeBytes: 14,
        fileCount: 1,
        createdAt: '2026-12-06T20:00:00.000Z',
        createdBy: 'u1',
        label: 'v1 initial',
        current: true,
      },
    });

    await siteCommand(dir, { root: 'index.html', label: 'v1 initial', clipboard: false, json: true });
    expect(mocks.client.publishSite).toHaveBeenCalledWith('site1', 'vnst_1', {
      access: undefined,
      label: 'v1 initial',
    });
    expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toMatchObject({
      id: 'site1',
      version: { number: 1, label: 'v1 initial' },
    });

    // Replacement publish with --label
    logSpy.mockClear();
    mocks.client.createSiteReplacement.mockResolvedValue({
      id: 'draft2',
      token: 'vnst_2',
      targetId: 'site1',
      rootPath: 'index.html',
      fileCount: 1,
      maxFiles: 5000,
      maxBytes: 1024 * 1024,
      expires: null,
    });
    mocks.client.publishSiteReplacement.mockResolvedValue({
      ok: true,
      id: 'site1',
      url: 'https://site1.vanish.sh/',
      rootPath: 'index.html',
      size: 14,
      fileCount: 1,
      expires: null,
      version: {
        id: 'ver2',
        number: 2,
        rootPath: 'index.html',
        sizeBytes: 14,
        fileCount: 1,
        createdAt: '2026-12-06T20:05:00.000Z',
        createdBy: 'u1',
        label: 'v2 après retours',
        current: true,
      },
    });

    await siteCommand(dir, {
      root: 'index.html',
      update: 'site1',
      label: 'v2 après retours',
      clipboard: false,
    });
    expect(mocks.client.publishSiteReplacement).toHaveBeenCalledWith('site1', 'draft2', 'vnst_2', {
      slug: undefined,
      days: undefined,
      access: undefined,
      label: 'v2 après retours',
    });
    const stderrOutput = stderrSpy.mock.calls.map(c => String(c[0])).join('');
    expect(stderrOutput).toContain('Version: v2 (v2 après retours)');
  });

  it('sends expected HTTP requests from real VanishClient version methods', async () => {
    const actual = await vi.importActual<typeof import('../src/lib/api-client.js')>('../src/lib/api-client.js');
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        siteId: 'site1',
        url: 'https://site1.vanish.sh/',
        currentVersion: 2,
        versionsKept: 20,
        versionsBytes: 128,
        versions: [],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        ok: true,
        id: 'site1',
        url: 'https://site1.vanish.sh/',
        rootPath: 'index.html',
        size: 128,
        fileCount: 1,
        rolledBackTo: 1,
        version: {
          id: 'v3',
          number: 3,
          rootPath: 'index.html',
          sizeBytes: 128,
          fileCount: 1,
          createdAt: '2026-12-06T20:20:00.000Z',
          createdBy: 'u1',
          label: 'rollback of 1',
          current: true,
        },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        ok: true,
        id: 'site1',
        url: 'https://site1.vanish.sh/',
        rootPath: 'index.html',
        size: 10,
        fileCount: 1,
        expires: null,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    vi.stubGlobal('fetch', fetchMock);
    const client = new actual.VanishClient({ api_url: 'https://vanish.test', api_key: 'vnsh_real' });

    const listed = await client.listSiteVersions('site1');
    expect(listed.currentVersion).toBe(2);
    expect(fetchMock).toHaveBeenNthCalledWith(1, 'https://vanish.test/sites/site1/versions', {
      headers: { Authorization: 'Bearer vnsh_real' },
    });

    const rolled = await client.rollbackSiteVersion('site1', 1);
    expect(rolled.rolledBackTo).toBe(1);
    expect(fetchMock).toHaveBeenNthCalledWith(2, 'https://vanish.test/sites/site1/versions/1/rollback', {
      method: 'POST',
      headers: { Authorization: 'Bearer vnsh_real' },
    });

    await client.publishSite('site1', 'vnst_tok', { label: 'v1 initial' });
    expect(fetchMock).toHaveBeenNthCalledWith(3, 'https://vanish.test/sites/site1/publish', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Site-Token': 'vnst_tok',
        Authorization: 'Bearer vnsh_real',
      },
      body: JSON.stringify({ label: 'v1 initial' }),
    });
    vi.unstubAllGlobals();
  });
});
