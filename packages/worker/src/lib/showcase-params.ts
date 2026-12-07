import type { FramedDevice } from './device-frames.js';

/**
 * The `frame` query parameter, on any published site:
 * - `?frame=mobile|tablet|desktop` shows that device frame for this visit,
 *   whatever the site's stored presentation (including `none`), except on
 *   sites published without an account, which are never framed;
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

function isFrameSwitch(value: string | null): boolean {
  return value !== null && FRAME_SWITCH_VALUES.includes(value);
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

/**
 * Same URL without our `frame` switches and the legacy raw switch. The page's
 * own parameters are kept byte for byte (order and encoding), so a page that
 * reads `location.search` itself sees exactly its own query string.
 */
export function withoutFrameParams(url: URL): URL {
  const clean = new URL(url.toString());
  const parts = clean.search.slice(1).split('&').filter(Boolean);
  const kept = parts.filter(part => {
    const [key, value] = decodeQueryPart(part);
    return !((key === RAW_PARAM && isFrameSwitch(value)) || (key === LEGACY_RAW_PARAM && value === '1'));
  });
  if (kept.length !== parts.length) {
    clean.search = kept.length ? `?${kept.join('&')}` : '';
  }
  return clean;
}

function decodeQueryPart(part: string): [string, string | null] {
  const at = part.indexOf('=');
  const decode = (value: string) => {
    try {
      return decodeURIComponent(value.replace(/\+/g, ' '));
    } catch {
      return null;
    }
  };
  return [decode(at < 0 ? part : part.slice(0, at)) ?? '', at < 0 ? '' : decode(part.slice(at + 1))];
}
