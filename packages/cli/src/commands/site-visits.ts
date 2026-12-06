import { loadConfig } from '../lib/config.js';
import { VanishApiError, VanishClient, type SiteVisits } from '../lib/api-client.js';
import { fail, failWithUnknownError } from '../lib/output.js';

export async function siteVisitsCommand(site: string, options: { days: string; json?: boolean }): Promise<void> {
  const config = loadConfig();
  if (!config.api_key) {
    fail('Not logged in. Use `vanish login` first.', options, 'auth_required');
  }

  const days = Number(options.days);
  if (!/^\d+$/.test(options.days) || !Number.isSafeInteger(days) || days < 1) {
    fail('--days must be a positive integer', options, 'invalid_days');
  }

  const client = new VanishClient(config);
  try {
    const visits = await resolveSiteVisits(client, site, days);
    if (options.json) {
      console.log(JSON.stringify(visits, null, 2));
      return;
    }

    if (visits.daysApplied !== visits.daysRequested) {
      console.log(`Showing ${visits.daysApplied} days of visit history (${visits.daysRequested} requested).`);
    }
    console.log(`${visits.total} visits in range`);
    if (visits.byDay.length) {
      console.log(renderSparkline(visits.byDay));
    }
    console.log(`First visit: ${visits.firstVisitAt ?? 'none'}`);
    console.log(`Last visit:  ${visits.lastVisitAt ?? 'none'}`);
  } catch (error) {
    failWithUnknownError(error, options, 'Failed to get site visits');
  }
}

async function resolveSiteVisits(client: VanishClient, site: string, days: number): Promise<SiteVisits> {
  try {
    return await client.getSiteVisits(site, days);
  } catch (error) {
    if (!(error instanceof VanishApiError) || error.code !== 'site_not_found') throw error;
    const channel = await client.getSiteChannel(site);
    if (!channel) throw error;
    return client.getSiteVisits(channel.site.id, days);
  }
}

function renderSparkline(days: SiteVisits['byDay']): string {
  const first = days[0].day;
  const last = days[days.length - 1].day;
  const counts = new Map(days.map(({ day, mobile, tablet, desktop, other }) => [
    day, mobile + tablet + desktop + other,
  ]));
  const max = Math.max(1, ...counts.values());
  const levels = '▁▂▃▄▅▆▇█';
  const points: string[] = [];
  for (let time = Date.parse(first); time <= Date.parse(last); time += 86_400_000) {
    const day = new Date(time).toISOString().slice(0, 10);
    const count = counts.get(day) ?? 0;
    points.push(count ? levels[Math.ceil(count / max * levels.length) - 1] : '·');
  }
  return `${first === last ? first : `${first} to ${last}`} UTC  ${points.join('')}`;
}
