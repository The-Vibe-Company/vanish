import type { Presentation } from './api-client.js';
import { fail, type JsonErrorOptions } from './output.js';

export const PRESENTATIONS: readonly Presentation[] = ['none', 'mobile', 'tablet', 'desktop'];

export const PRESENTATION_HELP = 'Opt in to a device frame on large screens: none, mobile, tablet, or desktop '
  + '(new sites default to none; updates keep the stored value). '
  + 'Any link can also add ?frame=mobile|tablet|desktop for that visit, or ?frame=0 for the plain page';

/** Validates a `--present` / `sites present` value, exiting with a stable code when invalid. */
export function parsePresentation(value: string, options: JsonErrorOptions): Presentation {
  const normalized = value.trim().toLowerCase();
  if (!(PRESENTATIONS as readonly string[]).includes(normalized)) {
    fail(`Error: presentation must be one of: ${PRESENTATIONS.join(', ')}`, options, 'invalid_presentation');
  }
  return normalized as Presentation;
}

export function describePresentation(presentation: Presentation | undefined): string {
  switch (presentation) {
    case 'mobile':
      return 'mobile (phone frame on larger screens, full screen on phones)';
    case 'tablet':
      return 'tablet (tablet frame on larger screens, full screen on phones and tablets)';
    case 'desktop':
      return 'desktop (browser-window frame on computers, full screen on phones and tablets)';
    default:
      return 'none';
  }
}
