import { loadConfig } from '../lib/config.js';
import { VanishClient } from '../lib/api-client.js';
import { fail, failWithUnknownError } from '../lib/output.js';
import { formatBytes } from '../lib/progress.js';

export async function statusCommand(options: { json?: boolean }): Promise<void> {
  const config = loadConfig();

  if (!config.api_key) {
    fail('Authentication required. Run `vanish login` or set VANISH_API_KEY.', options, 'auth_required');
  }

  const client = new VanishClient(config);

  try {
    const me = await client.me();

    if (options.json) {
      console.log(JSON.stringify(me, null, 2));
      return;
    }

    if (me.org) {
      console.log(`Org: ${me.org.personal ? 'Personal' : me.org.slug}`);
      console.log(`Plan: ${me.org.plan}`);
    } else {
      console.log(`Tier: ${me.tier}`);
    }

    if (me.limits.maxTotalStorage) {
      const usedBytes = me.stats.total_bytes;
      const maxBytes = me.limits.maxTotalStorage;
      const pct = Math.round((usedBytes / maxBytes) * 100);
      console.log(`Storage: ${formatBytes(usedBytes)} / ${formatBytes(maxBytes)} (${pct}%)`);
    } else {
      console.log(`Storage: ${formatBytes(me.stats.total_bytes)} used (no limit)`);
    }

    console.log(`Active uploads: ${me.stats.total_uploads}`);
    console.log(`Published sites: ${me.stats.published_sites ?? me.stats.total_sites ?? 0}`);
    if (me.stats.total_site_drafts) {
      console.log(`Site drafts: ${me.stats.total_site_drafts} (${formatBytes(me.stats.draft_site_bytes || 0)} used, auto-cleaned after 6h)`);
    }
    console.log(`Active bundles: ${me.stats.total_bundles || 0}`);
    console.log(`Max file size: ${formatBytes(me.limits.maxFileSize)}`);
    if (me.limits.maxSiteSize) {
      console.log(`Max site size: ${formatBytes(me.limits.maxSiteSize)}`);
    }
    if (me.limits.maxSiteFiles) {
      console.log(`Max site files: ${me.limits.maxSiteFiles}`);
    }

    if (me.limits.maxExpiryHours === null) {
      console.log('Retention: no automatic expiry (set --days for custom retention)');
    } else {
      const days = Math.round(me.limits.maxExpiryHours / 24);
      const custom = me.limits.customTtl ? ' (configurable with --days)' : '';
      console.log(`Retention: ${days} ${days === 1 ? 'day' : 'days'}${custom}`);
    }

    if (me.limits.imageOnly) {
      console.log(`File types: images only`);
    } else {
      console.log(`File types: all (except blocked executables)`);
    }

    console.log(`Rate limit: ${me.limits.rateLimit}/hour`);
  } catch (err) {
    failWithUnknownError(err, options, 'Failed to get status');
  }
}
