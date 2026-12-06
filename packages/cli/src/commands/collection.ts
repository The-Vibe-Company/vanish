import { loadConfig } from '../lib/config.js';
import { VanishApiError, VanishClient, type CollectionSiteInput } from '../lib/api-client.js';
import { copyToClipboard } from '../lib/clipboard.js';
import { fail, failWithUnknownError } from '../lib/output.js';
import { resolveSiteTarget } from './site-versions.js';

interface JsonOptions {
  json?: boolean;
}

export interface CollectionCreateOptions extends JsonOptions {
  slug?: string;
  label?: string[];
  clipboard?: boolean;
}

export interface CollectionListOptions extends JsonOptions {
  active?: boolean;
}

export interface CollectionAddOptions extends JsonOptions {
  label?: string[];
}

export function collectLabel(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

export function parseCollectionTarget(raw: string): string {
  const trimmed = raw.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const pathMatch = /^\/s\/([^/?#]+)/.exec(parsed.pathname);
      if (pathMatch?.[1]) {
        return decodeURIComponent(pathMatch[1]);
      }
      const hostParts = parsed.hostname.toLowerCase().split('.');
      if (hostParts.length === 3 && hostParts[0] && hostParts[0] !== 'www') {
        return hostParts[0];
      }
      if (hostParts.length === 2 && hostParts[1] === 'localhost' && hostParts[0]) {
        return hostParts[0];
      }
    } catch {
      return trimmed;
    }
  }
  return trimmed.replace(/^\/+|\/+$/g, '');
}

export async function collectionCreateCommand(
  title: string,
  sites: string[],
  options: CollectionCreateOptions,
): Promise<void> {
  const client = authedClient(options);

  const labels = options.label || [];
  if (labels.length > sites.length) {
    fail('Error: more --label flags were provided than sites', options, 'invalid_label_count');
  }

  try {
    const siteInputs = await resolveCollectionSites(client, sites, labels);
    const collection = await client.createCollection({
      title,
      ...(options.slug ? { slug: options.slug } : {}),
      sites: siteInputs,
    });

    if (options.json) {
      console.log(JSON.stringify(collection, null, 2));
      return;
    }

    const copied = options.clipboard !== false && copyToClipboard(collection.url);
    console.log(collection.url);
    const label = collection.title || collection.slug;
    const countText = `${collection.siteCount} ${collection.siteCount === 1 ? 'site' : 'sites'}`;
    console.log(`${label} · ${countText}${copied ? ' (copied)' : ''}`);
  } catch (err) {
    failWithUnknownError(err, options, 'Failed to create collection');
  }
}

export async function collectionListCommand(options: CollectionListOptions): Promise<void> {
  const client = authedClient(options);

  try {
    const result = await client.listCollections({ active: options.active !== false });
    if (options.json) {
      console.log(JSON.stringify(result.collections, null, 2));
      return;
    }

    if (result.collections.length === 0) {
      console.log('No collections found.');
      return;
    }

    console.log(`${'ID'.padEnd(14)} ${'TITLE'.padEnd(26)} ${'SITES'.padEnd(8)} ${'EXPIRES'.padEnd(22)} URL`);
    console.log('-'.repeat(104));
    for (const collection of result.collections) {
      const expires = collection.expired
        ? 'expired'
        : collection.expiresAt
          ? new Date(collection.expiresAt).toLocaleDateString('en-US', {
              month: 'short',
              day: 'numeric',
              hour: '2-digit',
              minute: '2-digit',
            })
          : 'never';
      const title = (collection.title || collection.slug).slice(0, 24);
      console.log(
        `${collection.id.padEnd(14)} ${title.padEnd(26)} ${String(collection.siteCount).padEnd(8)} ${expires.padEnd(22)} ${collection.url}`,
      );
    }
  } catch (err) {
    failWithUnknownError(err, options, 'Failed to list collections');
  }
}

export async function collectionAddCommand(
  collectionRef: string,
  sites: string[],
  options: CollectionAddOptions,
): Promise<void> {
  const client = authedClient(options);
  const target = parseCollectionTarget(collectionRef);
  const labels = options.label || [];
  if (labels.length > sites.length) {
    fail('Error: more --label flags were provided than sites', options, 'invalid_label_count');
  }

  try {
    const addInputs = await resolveCollectionSites(client, sites, labels);
    const updated = await client.patchCollection(target, { add: addInputs });
    if (options.json) {
      console.log(JSON.stringify(updated, null, 2));
      return;
    }

    console.log(updated.url);
    console.log(`Added ${sites.length} ${sites.length === 1 ? 'site' : 'sites'} (${updated.siteCount} total)`);
  } catch (err) {
    failWithUnknownError(err, options, 'Failed to add site(s) to collection');
  }
}

export async function collectionRmCommand(
  collectionRef: string,
  sites: string[],
  options: JsonOptions,
): Promise<void> {
  const client = authedClient(options);
  const target = parseCollectionTarget(collectionRef);

  try {
    const updated = await client.patchCollection(target, { remove: sites });
    if (options.json) {
      console.log(JSON.stringify(updated, null, 2));
      return;
    }

    console.log(`Removed ${sites.length} ${sites.length === 1 ? 'site' : 'sites'} (${updated.siteCount} remaining)`);
  } catch (err) {
    failWithUnknownError(err, options, 'Failed to remove site(s) from collection');
  }
}

export async function collectionDeleteCommand(
  collectionRef: string,
  options: JsonOptions,
): Promise<void> {
  const client = authedClient(options);
  const target = parseCollectionTarget(collectionRef);

  try {
    const result = await client.deleteCollection(target);
    if (options.json) {
      console.log(JSON.stringify({ ok: true, id: result.id }, null, 2));
      return;
    }

    console.log(`Deleted collection: ${result.id}`);
  } catch (err) {
    failWithUnknownError(err, options, 'Failed to delete collection');
  }
}

async function resolveCollectionSites(
  client: VanishClient,
  sites: string[],
  labels: string[],
): Promise<CollectionSiteInput[]> {
  return Promise.all(sites.map(async (ref, index) => {
    const site = await resolveCollectionSite(client, ref.trim());
    const label = labels[index];
    return label === undefined ? site : { site, label };
  }));
}

async function resolveCollectionSite(client: VanishClient, ref: string): Promise<string> {
  const target = await resolveSiteTarget(client, ref);
  if (target === ref) {
    return ref;
  }

  // Preserve existing ID and slug references when a channel shares their name.
  try {
    await client.getSite(ref);
    return ref;
  } catch (err) {
    if (!(err instanceof VanishApiError && err.status === 404)) {
      throw err;
    }
    return target;
  }
}

function authedClient(options: JsonOptions): VanishClient {
  const config = loadConfig();
  if (!config.api_key) {
    fail('Not logged in. Use `vanish login` first.', options, 'auth_required');
  }
  return new VanishClient(config);
}
