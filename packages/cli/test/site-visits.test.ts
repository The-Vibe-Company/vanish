import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { siteVisitsCommand } from '../src/commands/site-visits.js';

const API_URL = 'https://vanish.test';
const TARGET = 'aaaa0000bbbb';
const CHANNEL_SITE = 'cccc1111dddd';
const EMPTY = {
  total: 0, daysRequested: 30, daysApplied: 7, firstVisitAt: null, lastVisitAt: null, byDay: [],
};
const VISITED = {
  total: 1,
  daysRequested: 14,
  daysApplied: 14,
  firstVisitAt: '2026-12-06T12:00:00.000Z',
  lastVisitAt: '2026-12-06T12:00:00.000Z',
  byDay: [{ day: '2026-12-06', mobile: 1, tablet: 0, desktop: 0, other: 0 }],
};

describe('sites visits', () => {
  beforeEach(() => {
    vi.stubEnv('VANISH_API_URL', API_URL);
    vi.stubEnv('VANISH_API_KEY', 'vnsh_visits_cli_test');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('prefers the exact site ID when a channel with the same name exists', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const fetchMock = vi.fn(async (url: string) => {
      if (url === `${API_URL}/sites/${TARGET}/visits?days=30`) return Response.json(EMPTY);
      if (url === `${API_URL}/sites/channels/${TARGET}`) return Response.json({ site: { id: CHANNEL_SITE } });
      if (url === `${API_URL}/sites/${CHANNEL_SITE}/visits?days=30`) return Response.json(VISITED);
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    await siteVisitsCommand(TARGET, { days: '30', json: true });

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledExactlyOnceWith(JSON.stringify(EMPTY, null, 2));
  });

  it('looks up an owned channel when no site matches directly', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const fetchMock = vi.fn(async (url: string) => {
      if (url === `${API_URL}/sites/demo-channel/visits?days=14`) {
        return Response.json({ code: 'site_not_found', error: 'Site not found' }, { status: 404 });
      }
      if (url === `${API_URL}/sites/channels/demo-channel`) return Response.json({ site: { id: CHANNEL_SITE } });
      if (url === `${API_URL}/sites/${CHANNEL_SITE}/visits?days=14`) return Response.json(VISITED);
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    await siteVisitsCommand('demo-channel', { days: '14', json: true });

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      `${API_URL}/sites/demo-channel/visits?days=14`,
      `${API_URL}/sites/channels/demo-channel`,
      `${API_URL}/sites/${CHANNEL_SITE}/visits?days=14`,
    ]);
    expect(log).toHaveBeenCalledExactlyOnceWith(JSON.stringify(VISITED, null, 2));
  });

  it.each([
    { daysRequested: 30, daysApplied: 7, note: ['Showing 7 days of visit history (30 requested).'] },
    { daysRequested: 7, daysApplied: 7, note: [] },
  ])('reports the plan cap in text only when requested $daysRequested differs from applied $daysApplied',
    async ({ daysRequested, daysApplied, note }) => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ ...EMPTY, daysRequested, daysApplied })));

      await siteVisitsCommand(TARGET, { days: String(daysRequested) });

      expect(log.mock.calls.map(([line]) => line)).toEqual([
        ...note, '0 visits in range', 'First visit: none', 'Last visit:  none',
      ]);
    });
});
