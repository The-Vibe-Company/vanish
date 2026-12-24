import type { Site, Tier } from '../types.js';
import { isRawPageRequest } from './showcase-params.js';

export const VISIT_RETENTION_DAYS = 400;
export const DEFAULT_VISIT_DAYS = 30;

// The generic "bot" fragment also covers named agents like Googlebot and Slackbot.
const AUTOMATED_USER_AGENT_FRAGMENTS = [
  'bot', 'crawler', 'spider', 'uptime', 'curl', 'wget', 'python-requests',
  'facebookexternalhit', 'whatsapp', 'slack-imgproxy', 'skypeuripreview',
  'microsoft office', 'ms-office', 'msoffice', 'outlook', 'skypespaces',
  'bingpreview', 'google-inspectiontool', 'googleimageproxy',
  'mimecast', 'proofpoint', 'barracuda', 'urlscan', 'safelinks',
  'playwright', 'headlesschrome', 'lighthouse', 'phantomjs',
  'node-fetch', 'axios', 'go-http-client', 'okhttp', 'java/', 'libwww',
  'embedly', 'iframely', 'vkshare', 'microsoftpreview',
];

/**
 * Bots, link previews, mail scanners and scripted clients. Shared by visit
 * counting and the presentation showcase (which serves them the page itself).
 */
export function isAutomatedAgent(userAgent: string | null | undefined): boolean {
  const ua = userAgent?.trim().toLowerCase() ?? '';
  return !ua || AUTOMATED_USER_AGENT_FRAGMENTS.some(fragment => ua.includes(fragment));
}

const SPECULATIVE_PURPOSE = /(?:^|[\s,;])(?:prefetch|prerender)(?=$|[\s,;])/i;

type Device = 'mobile' | 'tablet' | 'desktop' | 'other';
type VisitDay = { day: string } & Record<Device, number>;

export function visitDayLimit(tier: Tier): number {
  if (tier === 'anonymous') return 0;
  return tier === 'free' ? 7 : VISIT_RETENTION_DAYS;
}

export function utcDay(daysAgo = 0, now = new Date()): string {
  return new Date(now.getTime() - daysAgo * 86_400_000).toISOString().slice(0, 10);
}

function getDevice(userAgent: string, mobileHint: string | null): Device {
  if (/ipad|tablet|kindle|silk/i.test(userAgent) || (/android/i.test(userAgent) && !/mobile/i.test(userAgent))) {
    return 'tablet';
  }
  if (mobileHint === '?1' || /mobile|iphone|ipod|android/i.test(userAgent)) return 'mobile';
  if (mobileHint === '?0' || /windows|macintosh|linux|cros/i.test(userAgent)) return 'desktop';
  return 'other';
}

/**
 * The presentation shell's own switch to the page itself (`?frame=0` after the
 * loop guard, a page that hides itself when framed, or the no-script link): the
 * shell visit was already counted. It is a same-origin navigation. A raw link
 * opened from elsewhere (typed, bookmarked, from mail or chat) still counts.
 * Browsers may flag the shell's scripted switch as user-initiated, so only the
 * initiator's origin is used. Any site can be framed by a `?frame=<device>`
 * link, so this holds whatever the site's stored presentation.
 */
function isShellFallback(request: Request): boolean {
  return isRawPageRequest(new URL(request.url))
    && request.headers.get('Sec-Fetch-Site') === 'same-origin';
}

export function recordSiteVisit(
  db: D1Database,
  ctx: ExecutionContext,
  request: Request,
  response: Response,
  site: Site & { presentation?: string | null },
  viewerId: string | undefined,
): void {
  const headers = request.headers;
  const destination = headers.get('Sec-Fetch-Dest');
  const mode = headers.get('Sec-Fetch-Mode');
  const contentType = response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
  const userAgent = headers.get('User-Agent')?.trim().toLowerCase() ?? '';
  if (
    !site.user_id || viewerId === site.user_id ||
    request.method !== 'GET' || response.status !== 200 ||
    (contentType !== 'text/html' && contentType !== 'application/xhtml+xml') ||
    destination !== 'document' ||
    (mode !== null && mode !== 'navigate') ||
    headers.get('X-Vanish-Probe') === '1' ||
    isAutomatedAgent(userAgent) ||
    SPECULATIVE_PURPOSE.test(headers.get('Purpose') ?? '') ||
    SPECULATIVE_PURPOSE.test(headers.get('Sec-Purpose') ?? '') ||
    isShellFallback(request)
  ) {
    return;
  }

  const device = getDevice(userAgent, headers.get('Sec-CH-UA-Mobile'));
  const visitedAt = new Date().toISOString();
  ctx.waitUntil(writeSiteVisit(db, site.id, visitedAt, device).catch(() => {
    console.warn('Site visit write failed');
  }));
}

async function writeSiteVisit(db: D1Database, siteId: string, visitedAt: string, device: Device): Promise<void> {
  await db.batch([
    db.prepare(`
      INSERT INTO site_visits (site_id, day, device, visits)
      SELECT id, ?, ?, 1 FROM sites WHERE id = ? AND deleted_at IS NULL
      ON CONFLICT (site_id, day, device) DO UPDATE SET visits = visits + 1
    `).bind(visitedAt.slice(0, 10), device, siteId),
    db.prepare(`
      INSERT INTO site_visit_marks (site_id, first_visit_at, last_visit_at)
      SELECT id, ?, ? FROM sites WHERE id = ? AND deleted_at IS NULL
      ON CONFLICT (site_id) DO UPDATE SET
        first_visit_at = MIN(first_visit_at, excluded.first_visit_at),
        last_visit_at = MAX(last_visit_at, excluded.last_visit_at)
    `).bind(visitedAt, visitedAt, siteId),
  ]);
}

export async function getSiteVisits(db: D1Database, siteId: string, days: number) {
  const { results } = await db.prepare(`
    SELECT v.day,
           SUM(CASE WHEN v.device = 'mobile' THEN v.visits ELSE 0 END) AS mobile,
           SUM(CASE WHEN v.device = 'tablet' THEN v.visits ELSE 0 END) AS tablet,
           SUM(CASE WHEN v.device = 'desktop' THEN v.visits ELSE 0 END) AS desktop,
           SUM(CASE WHEN v.device = 'other' THEN v.visits ELSE 0 END) AS other,
           m.first_visit_at, m.last_visit_at
    FROM sites s
    LEFT JOIN site_visits v ON v.site_id = s.id AND v.day >= ?
    LEFT JOIN site_visit_marks m ON m.site_id = s.id
    WHERE s.id = ? AND s.deleted_at IS NULL
    GROUP BY v.day, m.first_visit_at, m.last_visit_at
    ORDER BY v.day
  `).bind(utcDay(days - 1), siteId).all<Omit<VisitDay, 'day'> & {
    day: string | null;
    first_visit_at: string | null;
    last_visit_at: string | null;
  }>();
  const byDay: VisitDay[] = [];
  for (const { day, mobile, tablet, desktop, other } of results) {
    if (day !== null) byDay.push({ day, mobile, tablet, desktop, other });
  }
  const [mark] = results;
  return {
    total: byDay.reduce((total, day) => total + day.mobile + day.tablet + day.desktop + day.other, 0),
    firstVisitAt: mark?.first_visit_at ?? null,
    lastVisitAt: mark?.last_visit_at ?? null,
    byDay,
  };
}

// Every site with visit rows has a mark: both are written in one batch, and
// only this cleanup removes marks, together with the visits. Walking the marks
// (CROSS JOIN keeps them as the outer loop) reads about one row per live site
// with visits, instead of every site ever created.
const DELETED_SITES_WITH_VISITS = `
  SELECT m.site_id FROM site_visit_marks m CROSS JOIN sites s ON s.id = m.site_id
  WHERE s.deleted_at IS NOT NULL
`;

export async function cleanSiteVisits(db: D1Database): Promise<void> {
  await db.batch([
    db.prepare(`
      DELETE FROM site_visits
      WHERE day < ? OR site_id IN (${DELETED_SITES_WITH_VISITS})
    `).bind(utcDay(VISIT_RETENTION_DAYS)),
    db.prepare(`
      DELETE FROM site_visit_marks
      WHERE site_id IN (${DELETED_SITES_WITH_VISITS})
    `),
  ]);
}
