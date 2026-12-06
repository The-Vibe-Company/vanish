import { loadConfig } from '../lib/config.js';
import { VanishApiError, VanishClient } from '../lib/api-client.js';
import { formatBytes } from '../lib/progress.js';
import { fail, failWithUnknownError } from '../lib/output.js';

interface JsonOptions {
  json?: boolean;
}

export interface SiteRollbackOptions extends JsonOptions {
  to?: string | number;
}

export async function siteVersionsCommand(idOrChannel: string, options: JsonOptions): Promise<void> {
  const client = authedClient(options);

  try {
    const target = await resolveSiteTarget(client, idOrChannel);
    const result = await client.listSiteVersions(target);

    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    if (result.versions.length === 0) {
      console.log('No versions recorded for this site.');
      return;
    }

    console.log(`Site: ${result.url} (${result.siteId})`);
    console.log(
      `Retained: ${result.versions.length}/${result.versionsKept} ` +
      `(${formatBytes(result.versionsBytes)} non-live storage)`,
    );
    console.log('');
    console.log(`${'VERSION'.padEnd(10)} ${'FILES'.padEnd(7)} ${'SIZE'.padEnd(10)} ${'CREATED'.padEnd(26)} LABEL`);
    console.log('-'.repeat(78));
    for (const version of result.versions) {
      const marker = version.current ? `v${version.number} *` : `v${version.number}`;
      const label = version.label || '-';
      console.log(
        `${marker.padEnd(10)} ${String(version.fileCount).padEnd(7)} ` +
        `${formatBytes(version.sizeBytes).padEnd(10)} ${version.createdAt.padEnd(26)} ${label}`,
      );
    }
  } catch (err) {
    failWithUnknownError(err, options, 'Failed to list site versions');
  }
}

export async function siteRollbackCommand(
  idOrChannel: string,
  options: SiteRollbackOptions,
): Promise<void> {
  const explicitTarget = options.to !== undefined ? parseVersionNumberOption(options.to) : null;
  if (options.to !== undefined && explicitTarget === null) {
    fail('Error: --to must be a positive integer version number', options, 'invalid_version_number');
  }

  const client = authedClient(options);

  try {
    const target = await resolveSiteTarget(client, idOrChannel);
    let targetVersionNumber = explicitTarget;

    if (targetVersionNumber === null) {
      const history = await client.listSiteVersions(target);
      if (history.versions.length < 2) {
        fail('Error: No previous version available to roll back to.', options, 'no_previous_version');
      }
      targetVersionNumber = history.versions[1].number;
    }

    const result = await client.rollbackSiteVersion(target, targetVersionNumber);

    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    const labelPart = result.version.label ? `: ${result.version.label}` : '';
    console.log(
      `Rolled back ${result.url} to v${result.rolledBackTo} (now v${result.version.number}${labelPart})`,
    );
  } catch (err) {
    failWithUnknownError(err, options, 'Failed to roll back site');
  }
}

export async function resolveSiteTarget(client: VanishClient, idOrChannel: string): Promise<string> {
  try {
    const channel = await client.getSiteChannel(idOrChannel);
    if (channel?.site?.id) {
      return channel.site.id;
    }
  } catch (err) {
    if (!(err instanceof VanishApiError && err.code === 'invalid_channel')) {
      throw err;
    }
  }
  return idOrChannel;
}

function parseVersionNumberOption(value: string | number): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 1 ? value : null;
  }
  const trimmed = value.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) {
    return null;
  }
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function authedClient(options: JsonOptions): VanishClient {
  const config = loadConfig();
  if (!config.api_key) {
    fail('Not logged in. Use `vanish login` first.', options, 'auth_required');
  }
  return new VanishClient(config);
}
