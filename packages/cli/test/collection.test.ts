import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CliExit } from '../src/lib/output.js';
import { VanishApiError } from '../src/lib/api-client.js';

const mocks = vi.hoisted(() => ({
  loadConfig: vi.fn(),
  copyToClipboard: vi.fn(),
  client: {
    createCollection: vi.fn(),
    listCollections: vi.fn(),
    patchCollection: vi.fn(),
    deleteCollection: vi.fn(),
    getSiteChannel: vi.fn(),
    getSite: vi.fn(),
    listSiteVersions: vi.fn(),
  },
}));

vi.mock('../src/lib/config.js', () => ({
  loadConfig: mocks.loadConfig,
}));

vi.mock('../src/lib/clipboard.js', () => ({
  copyToClipboard: mocks.copyToClipboard,
}));

vi.mock('../src/lib/api-client.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/lib/api-client.js')>(),
  VanishClient: vi.fn(function () {
    return mocks.client;
  }),
}));

const {
  collectionAddCommand,
  collectionCreateCommand,
  collectionDeleteCommand,
  collectionListCommand,
  collectionRmCommand,
  parseCollectionTarget,
} = await import('../src/commands/collection.js');
const { siteVersionsCommand } = await import('../src/commands/site-versions.js');

describe('collection CLI commands', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  const sampleCollection = {
    id: 'col123456789',
    slug: 'directions-ft',
    title: 'Directions FT',
    url: 'https://directions-ft.vanish.sh/',
    createdAt: '2026-12-06T20:00:00.000Z',
    expiresAt: '2026-12-20T20:00:00.000Z',
    expired: false,
    siteCount: 2,
    liveSiteCount: 2,
    sites: [
      {
        siteId: 'siteA',
        slug: 'dir-a',
        name: 'dir-a',
        url: 'https://dir-a.vanish.sh/',
        label: 'Editorial',
        position: 0,
        presentation: 'desktop' as const,
        accessMode: 'link' as const,
        expiresAt: '2026-12-20T20:00:00.000Z',
        expired: false,
        deleted: false,
      },
      {
        siteId: 'siteB',
        slug: 'dir-b',
        name: 'dir-b',
        url: 'https://dir-b.vanish.sh/',
        label: 'Minimal',
        position: 1,
        presentation: 'mobile' as const,
        accessMode: 'link' as const,
        expiresAt: '2026-12-20T20:00:00.000Z',
        expired: false,
        deleted: false,
      },
    ],
  };

  beforeEach(() => {
    mocks.loadConfig.mockReset();
    mocks.copyToClipboard.mockReset();
    mocks.client.createCollection.mockReset();
    mocks.client.listCollections.mockReset();
    mocks.client.patchCollection.mockReset();
    mocks.client.deleteCollection.mockReset();
    mocks.client.getSiteChannel.mockReset().mockResolvedValue(null);
    mocks.client.getSite.mockReset();
    mocks.client.listSiteVersions.mockReset();

    mocks.loadConfig.mockReturnValue({
      api_url: 'https://vanish.sh',
      api_key: 'vnsh_test_key',
    });
    mocks.copyToClipboard.mockReturnValue(true);

    logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    process.exitCode = undefined;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  it('extracts collection identifiers from URLs and bare slugs', () => {
    expect(parseCollectionTarget('directions-ft')).toBe('directions-ft');
    expect(parseCollectionTarget('https://directions-ft.vanish.sh/')).toBe('directions-ft');
    expect(parseCollectionTarget('http://localhost:8787/s/directions-ft/')).toBe('directions-ft');
  });

  it('creates a collection with sites, labels, slug, and --json output', async () => {
    mocks.client.createCollection.mockResolvedValue(sampleCollection);

    mocks.client.getSiteChannel.mockImplementation(async ref =>
      ref === 'tender' ? { site: { id: 'siteC' } } : null,
    );
    await collectionCreateCommand('Directions FT', ['siteA', 'dir-b', 'tender'], {
      slug: 'directions-ft',
      label: ['Editorial', 'Minimal'],
      json: true,
    });

    expect(mocks.client.createCollection).toHaveBeenCalledWith({
      title: 'Directions FT',
      slug: 'directions-ft',
      sites: [
        { site: 'siteA', label: 'Editorial' },
        { site: 'dir-b', label: 'Minimal' },
        'siteC',
      ],
    });
    expect(mocks.copyToClipboard).not.toHaveBeenCalled();
    expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toMatchObject({
      id: 'col123456789',
      url: 'https://directions-ft.vanish.sh/',
    });
  });

  it('prints URL and copies to clipboard in human mode', async () => {
    mocks.client.createCollection.mockResolvedValue(sampleCollection);

    await collectionCreateCommand('Directions FT', ['dir-a', 'dir-b'], {});

    expect(mocks.copyToClipboard).toHaveBeenCalledWith('https://directions-ft.vanish.sh/');
    expect(logSpy).toHaveBeenCalledWith('https://directions-ft.vanish.sh/');
    expect(logSpy).toHaveBeenCalledWith('Directions FT · 2 sites (copied)');
  });

  it('lists collections in JSON and handles empty list', async () => {
    mocks.client.listCollections.mockResolvedValueOnce({ collections: [sampleCollection], limit: 50, offset: 0 });
    await collectionListCommand({ json: true });
    expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toHaveLength(1);

    logSpy.mockClear();
    mocks.client.listCollections.mockResolvedValueOnce({ collections: [], limit: 50, offset: 0 });
    await collectionListCommand({});
    expect(logSpy).toHaveBeenCalledWith('No collections found.');
  });

  it('adds, removes, and deletes collections', async () => {
    mocks.client.patchCollection.mockResolvedValue({ ...sampleCollection, siteCount: 3 });
    mocks.client.getSiteChannel.mockImplementation(async ref =>
      ref === 'tender' ? { site: { id: 'siteE' } } : null,
    );
    await collectionAddCommand('https://directions-ft.vanish.sh/', ['siteC', 'dir-d', 'tender'], {
      label: ['Swiss'],
      json: true,
    });
    expect(mocks.client.patchCollection).toHaveBeenCalledWith('directions-ft', {
      add: [{ site: 'siteC', label: 'Swiss' }, 'dir-d', 'siteE'],
    });

    mocks.client.patchCollection.mockResolvedValue({ ...sampleCollection, siteCount: 1 });
    await collectionRmCommand('directions-ft', ['dir-b'], { json: true });
    expect(mocks.client.patchCollection).toHaveBeenCalledWith('directions-ft', {
      remove: ['dir-b'],
    });

    mocks.client.deleteCollection.mockResolvedValue({ ok: true, id: 'col123456789' });
    await collectionDeleteCommand('directions-ft', { json: true });
    expect(mocks.client.deleteCollection).toHaveBeenCalledWith('directions-ft');
    expect(JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]))).toEqual({ ok: true, id: 'col123456789' });
  });

  it('preserves site URLs rejected by the channel lookup', async () => {
    const url = 'https://dir-a.vanish.sh/';
    mocks.client.getSiteChannel.mockRejectedValue(new VanishApiError('Invalid channel', {
      error: 'Invalid channel', status: 400, code: 'invalid_channel',
    }));
    mocks.client.createCollection.mockResolvedValue(sampleCollection);

    await collectionCreateCommand('Directions', [url], { json: true });

    expect(mocks.client.createCollection).toHaveBeenCalledWith({ title: 'Directions', sites: [url] });
  });

  it('prefers the tender channel when a different site has the tender slug', async () => {
    const siteWithSlug = { id: 'siteA', slug: 'tender' };
    const siteOnChannel = { id: 'siteB', slug: 'second-demo' };
    mocks.client.getSite.mockImplementation(async ref => ref === siteWithSlug.slug ? siteWithSlug : null);
    mocks.client.getSiteChannel.mockImplementation(async ref =>
      ref === 'tender' ? { channel: 'tender', site: siteOnChannel } : null,
    );
    mocks.client.createCollection.mockResolvedValue(sampleCollection);
    mocks.client.patchCollection.mockResolvedValue(sampleCollection);
    mocks.client.listSiteVersions.mockResolvedValue({ siteId: siteOnChannel.id, versions: [] });

    await collectionCreateCommand('Directions', ['tender'], { json: true });
    await collectionAddCommand('directions-ft', ['tender'], { json: true });
    await siteVersionsCommand('tender', { json: true });

    expect(mocks.client.createCollection).toHaveBeenCalledWith({ title: 'Directions', sites: ['siteB'] });
    expect(mocks.client.patchCollection).toHaveBeenCalledWith('directions-ft', { add: ['siteB'] });
    expect(mocks.client.listSiteVersions).toHaveBeenCalledWith('siteB');
    expect(mocks.client.getSite).not.toHaveBeenCalled();
  });

  it.each([
    { ref: 'unknown', status: 404, code: 'site_not_found', message: 'Site not found: unknown' },
    { ref: 'foreign', status: 404, code: 'site_not_found', message: 'Site not found: foreign' },
  ])('reports $code in both create and add', async ({ ref, status, code, message }) => {
    const error = new VanishApiError(message, { error: message, status, code });
    mocks.client.createCollection.mockRejectedValue(error);
    mocks.client.patchCollection.mockRejectedValue(error);

    await expect(collectionCreateCommand('Directions', [ref], { json: true })).rejects.toBeInstanceOf(CliExit);
    await expect(collectionAddCommand('directions-ft', [ref], { json: true })).rejects.toBeInstanceOf(CliExit);

    expect(logSpy).toHaveBeenCalledTimes(2);
    for (const [output] of logSpy.mock.calls) {
      expect(JSON.parse(String(output))).toMatchObject({ ok: false, code, status, message: expect.stringContaining(message) });
    }
  });

  it('fails cleanly when not logged in', async () => {
    mocks.loadConfig.mockReturnValue({ api_url: 'https://vanish.sh' });

    await expect(collectionCreateCommand('Directions', ['dir-a'], { json: true })).rejects.toThrow(CliExit);
    expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toMatchObject({
      ok: false,
      code: 'auth_required',
    });
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('rejects extra --label flags exceeding the site count', async () => {
    await expect(
      collectionCreateCommand('Directions', ['dir-a'], { label: ['One', 'Two'], json: true }),
    ).rejects.toThrow(CliExit);

    expect(JSON.parse(String(logSpy.mock.calls[0][0]))).toMatchObject({
      ok: false,
      code: 'invalid_label_count',
    });
    expect(mocks.client.createCollection).not.toHaveBeenCalled();
  });
});
