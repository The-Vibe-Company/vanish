/**
 * `?frame=0` always serves the page itself, never the presentation showcase.
 * The legacy `?vanish-raw=1` is still accepted but never emitted, so no
 * buyer-facing URL carries the product name.
 */
export const RAW_PARAM = 'frame';
export const FRAMED_PRESENTATIONS: ReadonlySet<string> = new Set(['mobile', 'tablet', 'desktop']);

/** True when the site's presentation wraps its pages in the showcase (and `frame` is the raw switch). */
export function isFramedPresentation(presentation: string | null | undefined): boolean {
  return Boolean(presentation && FRAMED_PRESENTATIONS.has(presentation));
}

export const RAW_VALUE = '0';
const LEGACY_RAW_PARAM = 'vanish-raw';

export function isRawPageRequest(url: URL): boolean {
  return url.searchParams.getAll(RAW_PARAM).includes(RAW_VALUE)
    || url.searchParams.getAll(LEGACY_RAW_PARAM).includes('1');
}

/** Same URL without the raw-page switches (other query parameters are kept as-is). */
export function withoutRawParams(url: URL): URL {
  const clean = new URL(url.toString());
  if (clean.searchParams.getAll(RAW_PARAM).includes(RAW_VALUE) || clean.searchParams.has(LEGACY_RAW_PARAM)) {
    const kept = Array.from(clean.searchParams.entries())
      .filter(([key, value]) => !(key === RAW_PARAM && value === RAW_VALUE) && key !== LEGACY_RAW_PARAM);
    clean.search = new URLSearchParams(kept).toString();
  }
  return clean;
}
