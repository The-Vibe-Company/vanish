import { VanishApiError, type VanishClient } from './api-client.js';

/** Resolve an active-org channel before falling back to the supplied site reference. */
export async function resolveSiteTarget(
  client: VanishClient,
  reference: string,
): Promise<{ id: string; url?: string }> {
  try {
    const channel = await client.getSiteChannel(reference);
    if (channel?.site?.id) {
      return { id: channel.site.id, url: channel.site.url };
    }
  } catch (err) {
    if (!(err instanceof VanishApiError && err.code === 'invalid_channel')) {
      throw err;
    }
  }
  return { id: reference };
}
