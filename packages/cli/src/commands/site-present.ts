import { loadConfig } from '../lib/config.js';
import { VanishClient } from '../lib/api-client.js';
import { fail, failWithUnknownError } from '../lib/output.js';
import { describePresentation, parsePresentation } from '../lib/presentation.js';

interface PresentOptions {
  json?: boolean;
}

/** `vanish sites present <site|channel> <mode>`: change the presentation without republishing. */
export async function sitePresentCommand(target: string, mode: string, options: PresentOptions): Promise<void> {
  const presentation = parsePresentation(mode, options);
  const config = loadConfig();
  if (!config.api_key) {
    fail('Not logged in. Use `vanish login` first.', options, 'auth_required');
  }

  const client = new VanishClient(config);
  try {
    const channel = await client.getSiteChannel(target);
    const siteId = channel?.site.id || target;
    const result = await client.updateSiteSettings(siteId, { presentation });
    if (options.json) {
      console.log(JSON.stringify({ ok: true, siteId: result.siteId, presentation: result.settings.presentation, settings: result.settings }, null, 2));
      return;
    }
    console.log(`Presentation: ${describePresentation(result.settings.presentation)}`);
    if (channel?.site.url) {
      console.log(channel.site.url);
    }
  } catch (err) {
    failWithUnknownError(err, options, 'Failed to update presentation');
  }
}
