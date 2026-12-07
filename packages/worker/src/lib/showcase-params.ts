import type { FramedDevice } from './device-frames.js';

/**
 * The `frame` query parameter, on any published site:
 * - `?frame=mobile|tablet|desktop` shows that device frame for this visit,
 *   whatever the site's stored presentation (including `none`);
 * - `?frame=0` always serves the page itself, never the presentation showcase.
 * The legacy `?vanish-raw=1` is still accepted but never emitted, so no
 * buyer-facing URL carries the product name. Any other `frame` value is the
 * page's own parameter and is left alone.
 */
export const RAW_PARAM = 'frame';
export const FRAMED_PRESENTATIONS: ReadonlySet<string> = new Set(['mobile', 'tablet', 'desktop']);

/** True when the site's presentation wraps its pages in the showcase. */
export function isFramedPresentation(presentation: string | null | undefined): boolean {
  return Boolean(presentation && FRAMED_PRESENTATIONS.has(presentation));
}

export const RAW_VALUE = '0';
const LEGACY_RAW_PARAM = 'vanish-raw';

/** `frame` values that are ours (the raw switch and the device names); every other value belongs to the page. */
export const FRAME_SWITCH_VALUES: readonly string[] = [RAW_VALUE, ...FRAMED_PRESENTATIONS];

function isFrameSwitch(value: string): boolean {
  return FRAME_SWITCH_VALUES.includes(value);
}

export function isRawPageRequest(url: URL): boolean {
  return url.searchParams.getAll(RAW_PARAM).includes(RAW_VALUE)
    || url.searchParams.getAll(LEGACY_RAW_PARAM).includes('1');
}

/**
 * What the visitor's link asks for: `'raw'` (`?frame=0` or the legacy switch,
 * which always wins), a device (`?frame=mobile|tablet|desktop`, first one
 * wins), or `null` when the link says nothing and the stored setting applies.
 */
export function requestedFrame(url: URL): 'raw' | FramedDevice | null {
  if (isRawPageRequest(url)) return 'raw';
  const device = url.searchParams.getAll(RAW_PARAM).find(value => FRAMED_PRESENTATIONS.has(value));
  return (device as FramedDevice | undefined) ?? null;
}

/** Same URL without our `frame` switches and the legacy raw switch (the page's own parameters are kept as-is). */
export function withoutFrameParams(url: URL): URL {
  const clean = new URL(url.toString());
  const ours = ([key, value]: [string, string]) => (key === RAW_PARAM && isFrameSwitch(value)) || key === LEGACY_RAW_PARAM;
  const entries = Array.from(clean.searchParams.entries());
  if (entries.some(ours)) {
    clean.search = new URLSearchParams(entries.filter(entry => !ours(entry))).toString();
  }
  return clean;
}
