import type { CollectionJson, CollectionMemberJson } from './collections.js';

/** Matches PR #92's showcase bypass query parameter so embedded thumbnails render raw sites. */
export const RAW_PARAM = 'vanish-raw';

const ICON_EXTERNAL = '<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>';
const ICON_LOCK = '<rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>';
const ICON_CLOCK = '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>';
const ICON_GRID = '<rect width="7" height="7" x="3" y="3" rx="1"/><rect width="7" height="7" x="14" y="3" rx="1"/><rect width="7" height="7" x="14" y="14" rx="1"/><rect width="7" height="7" x="3" y="14" rx="1"/>';
const ICON_COMPARE = '<rect width="18" height="14" x="3" y="5" rx="2"/><path d="M7 15h10"/>';
const ICON_CHEVRON_LEFT = '<path d="m15 18-6-6 6-6"/>';
const ICON_CHEVRON_RIGHT = '<path d="m9 18 6-6-6-6"/>';

function icon(paths: string, cls = 'ic'): string {
  return `<svg class="${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
}

export function appendRawQueryParam(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.searchParams.set(RAW_PARAM, '1');
    return parsed.toString();
  } catch {
    return url.includes('?') ? `${url}&${RAW_PARAM}=1` : `${url}?${RAW_PARAM}=1`;
  }
}

export function buildCollectionFrameSrcDirective(baseUrl?: string): string {
  if (!baseUrl) {
    return "'self'";
  }
  try {
    const parsed = new URL(baseUrl);
    const hostname = parsed.hostname.toLowerCase();
    const stripped = hostname.startsWith('www.') ? hostname.slice(4) : hostname;
    if (
      stripped === 'localhost' ||
      stripped === '127.0.0.1' ||
      stripped === '0.0.0.0' ||
      stripped === '::1' ||
      stripped.endsWith('.localhost')
    ) {
      return `'self' ${parsed.origin} ${parsed.protocol}//*.${parsed.host}`;
    }
    return `${parsed.protocol}//*.${stripped}`;
  } catch {
    return "'self'";
  }
}

function randomNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

export function renderCollectionResponse(collection: CollectionJson, baseUrl?: string): Response {
  const nonce = randomNonce();
  const html = renderCollectionPageHtml(collection, nonce);
  const frameSrc = buildCollectionFrameSrcDirective(baseUrl);
  const csp = [
    "default-src 'none'",
    `style-src 'nonce-${nonce}'`,
    `script-src 'nonce-${nonce}'`,
    `frame-src ${frameSrc}`,
    "img-src 'self' data:",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
  return new Response(html, {
    status: 200,
    headers: collectionPageHeaders(csp),
  });
}

export function renderExpiredCollectionResponse(collection: CollectionJson): Response {
  const nonce = randomNonce();
  const displayTitle = collection.title || collection.slug;
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow, noarchive">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(displayTitle)} · Expired</title>
<style nonce="${nonce}">
${BASE_STYLES}
.expired-shell {
  min-height: 100vh;
  display: grid;
  place-items: center;
  padding: 24px;
}
.expired-panel {
  width: min(440px, 100%);
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 32px 28px;
}
.expired-icon {
  width: 36px;
  height: 36px;
  border-radius: 8px;
  background: var(--stage);
  color: var(--ink-3);
  display: grid;
  place-items: center;
  margin-bottom: 16px;
}
.expired-panel h1 {
  font-size: 1.125rem;
  font-weight: 600;
  letter-spacing: -0.015em;
  color: var(--ink);
  margin: 0 0 8px;
}
.expired-panel p {
  font-size: 0.875rem;
  line-height: 1.55;
  color: var(--ink-2);
  margin: 0;
}
</style>
</head>
<body>
  <main class="expired-shell">
    <section class="expired-panel" aria-labelledby="expired-title">
      <div class="expired-icon">${icon(ICON_CLOCK)}</div>
      <h1 id="expired-title">${escapeHtml(displayTitle)}</h1>
      <p>This collection has expired because all of its sites have expired.</p>
    </section>
  </main>
</body>
</html>`;

  const csp = [
    "default-src 'none'",
    `style-src 'nonce-${nonce}'`,
    "img-src 'self' data:",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');

  return new Response(html, {
    status: 410,
    headers: collectionPageHeaders(csp),
  });
}

function collectionPageHeaders(csp: string): Headers {
  const headers = new Headers();
  headers.set('Content-Type', 'text/html; charset=utf-8');
  headers.set('Content-Security-Policy', csp);
  headers.set('X-Robots-Tag', 'noindex, nofollow, noarchive');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('Cache-Control', 'private, no-store');
  return headers;
}

export function renderCollectionPageHtml(collection: CollectionJson, nonce = randomNonce()): string {
  const displayTitle = collection.title || collection.slug;
  const expiredCount = collection.sites.filter(site => site.expired).length;
  const lockedCount = collection.sites.filter(site => !site.expired && site.accessMode !== 'link').length;
  const metaParts: string[] = [
    `${collection.siteCount} ${collection.siteCount === 1 ? 'site' : 'sites'}`,
  ];
  if (expiredCount > 0) {
    metaParts.push(`${expiredCount} expired`);
  }
  if (lockedCount > 0) {
    metaParts.push(`${lockedCount} protected`);
  }
  const metaSummary = metaParts.join(' · ');

  const cardsHtml = collection.sites.map((site, idx) => renderCard(site, idx)).join('\n');

  const clientState = {
    title: displayTitle,
    slug: collection.slug,
    sites: collection.sites.map((site, idx) => ({
      index: idx,
      position: idx + 1,
      siteId: site.siteId,
      label: displaySiteLabel(site),
      url: sanitizeHttpUrl(site.url),
      rawUrl: appendRawQueryParam(sanitizeHttpUrl(site.url)),
      presentation: site.presentation,
      accessMode: site.accessMode,
      expired: site.expired,
      expiresAt: site.expiresAt,
    })),
  };

  const hasSites = collection.sites.length > 0;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex, nofollow, noarchive">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(displayTitle)}</title>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='8' fill='%231c1a17'/%3E%3Crect x='7' y='7' width='7' height='7' rx='1.5' fill='%23f6f3ee'/%3E%3Crect x='18' y='7' width='7' height='7' rx='1.5' fill='%23f6f3ee'/%3E%3Crect x='7' y='18' width='7' height='7' rx='1.5' fill='%23f6f3ee'/%3E%3Crect x='18' y='18' width='7' height='7' rx='1.5' fill='%23d4552a'/%3E%3C/svg%3E">
<style nonce="${nonce}">
${BASE_STYLES}
${GALLERY_STYLES}
</style>
</head>
<body data-view="grid">
  <a class="skip-link" href="#gallery-main">Skip to gallery</a>

  <header class="topbar">
    <div class="topbar-inner">
      <div class="title-group">
        <h1 class="collection-title" title="${escapeHtml(displayTitle)}">${escapeHtml(displayTitle)}</h1>
        <span class="collection-meta">${escapeHtml(metaSummary)}</span>
      </div>
      ${hasSites ? `<div class="view-controls">
        <div class="segmented" role="tablist" aria-label="View mode">
          <button type="button" class="seg-btn" id="tab-grid" role="tab" aria-selected="true" data-mode="grid">
            ${icon(ICON_GRID, 'ic ic-sm')}
            <span>Grid</span>
          </button>
          <button type="button" class="seg-btn" id="tab-compare" role="tab" aria-selected="false" data-mode="compare">
            ${icon(ICON_COMPARE, 'ic ic-sm')}
            <span>Compare</span>
          </button>
        </div>
      </div>` : ''}
    </div>
  </header>

  <main id="gallery-main" class="main">
    ${hasSites ? `
    <section id="grid-view" class="grid-section" aria-label="Site gallery">
      <div class="gallery-grid">
        ${cardsHtml}
      </div>
    </section>

    <section id="compare-view" class="compare-section" aria-label="Compare sites" hidden>
      <div class="compare-bar">
        <div class="compare-nav">
          <button type="button" class="icon-btn" id="compare-prev" aria-label="Previous site">
            ${icon(ICON_CHEVRON_LEFT)}
          </button>
          <span class="compare-counter" id="compare-counter">01 / ${formatPosition(collection.sites.length)}</span>
          <button type="button" class="icon-btn" id="compare-next" aria-label="Next site">
            ${icon(ICON_CHEVRON_RIGHT)}
          </button>
          <h2 class="compare-label" id="compare-label"></h2>
        </div>

        <div class="compare-actions">
          <div class="device-group" role="group" aria-label="Preview viewport">
            <button type="button" class="device-btn" data-device="desktop" aria-pressed="true">Desktop</button>
            <button type="button" class="device-btn" data-device="tablet" aria-pressed="false">Tablet</button>
            <button type="button" class="device-btn" data-device="mobile" aria-pressed="false">Mobile</button>
          </div>
          <a class="primary-link" id="compare-open" href="#" target="_blank" rel="noopener noreferrer">
            <span>Open</span>
            ${icon(ICON_EXTERNAL, 'ic ic-xs')}
          </a>
        </div>
      </div>

      <nav class="compare-strip" id="compare-strip" aria-label="Jump to site"></nav>

      <div class="compare-stage" id="compare-stage" data-device="desktop">
        <div class="compare-frame" id="compare-frame"></div>
      </div>
      <div class="compare-hint" aria-hidden="true">
        <span><kbd>←</kbd> <kbd>→</kbd> switch</span>
        <span><kbd>1</kbd>–<kbd>${Math.min(collection.sites.length, 9)}</kbd> jump</span>
        <span><kbd>Esc</kbd> grid</span>
      </div>
    </section>
    ` : `
    <section class="empty-state" aria-labelledby="empty-heading">
      <h2 id="empty-heading">No sites in this collection yet</h2>
      <p>Add published sites to compare them side by side.</p>
      <code>vanish collection add ${escapeHtml(collection.slug)} &lt;site&gt;</code>
    </section>
    `}
    <div id="live-region" class="sr-only" aria-live="polite"></div>
  </main>

  <script id="collection-data" type="application/json">${escapeJsonForScript(clientState)}</script>
  <script nonce="${nonce}">
${CLIENT_SCRIPT}
  </script>
</body>
</html>`;
}

function renderCard(site: CollectionMemberJson, index: number): string {
  const pos = formatPosition(index + 1);
  const label = displaySiteLabel(site);
  const safeUrl = sanitizeHttpUrl(site.url);
  const rawUrl = appendRawQueryParam(safeUrl);
  const isLocked = !site.expired && site.accessMode !== 'link';
  const deviceMode = site.presentation === 'mobile' || site.presentation === 'tablet'
    ? site.presentation
    : 'desktop';
  const presentationBadge = site.presentation !== 'none'
    ? `<span class="device-tag">${escapeHtml(site.presentation)}</span>`
    : '';

  let stageInner: string;
  if (site.expired) {
    stageInner = `
      <div class="state-surface state-expired">
        <span class="state-icon">${icon(ICON_CLOCK)}</span>
        <strong class="state-title">Expired</strong>
        <span class="state-sub">This site is no longer available</span>
      </div>`;
  } else if (isLocked) {
    const lockText = site.accessMode === 'email'
      ? 'Email verification required'
      : 'Password protected';
    stageInner = `
      <div class="state-surface state-locked">
        <span class="state-icon">${icon(ICON_LOCK)}</span>
        <strong class="state-title">${escapeHtml(lockText)}</strong>
        <a class="state-cta" href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer">
          <span>Unlock &amp; open</span>
          ${icon(ICON_EXTERNAL, 'ic ic-xs')}
        </a>
      </div>`;
  } else {
    stageInner = `
      <div class="thumb-viewport" data-device="${deviceMode}">
        <iframe
          class="thumb-iframe"
          src="${escapeHtml(rawUrl)}"
          title="${escapeHtml(label)}"
          loading="lazy"
          tabindex="-1"
          aria-hidden="true"
          sandbox="allow-scripts allow-same-origin"
        ></iframe>
      </div>
      <button type="button" class="stage-hit" data-compare-index="${index}" aria-label="Compare ${pos}: ${escapeHtml(label)}">
        <span class="stage-chip">Compare</span>
      </button>`;
  }

  const footerAction = site.expired
    ? `<span class="status-pill status-expired">Expired</span>`
    : `<a class="open-link" href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer" aria-label="Open ${escapeHtml(label)} in new tab">
        <span>${isLocked ? 'Unlock' : 'Open'}</span>
        ${icon(ICON_EXTERNAL, 'ic ic-xs')}
      </a>`;

  return `<article class="card${site.expired ? ' card-expired' : ''}${isLocked ? ' card-locked' : ''}" data-index="${index}" data-presentation="${escapeHtml(site.presentation)}">
          <div class="stage" data-device="${deviceMode}">
            ${stageInner}
          </div>
          <div class="card-foot">
            <div class="card-id">
              <span class="pos-num">${pos}</span>
              <span class="card-label" title="${escapeHtml(label)}">${escapeHtml(label)}</span>
              ${presentationBadge}
            </div>
            ${footerAction}
          </div>
        </article>`;
}

function displaySiteLabel(site: CollectionMemberJson): string {
  return site.label || site.name || site.slug || site.siteId;
}

function formatPosition(num: number): string {
  return String(num).padStart(2, '0');
}

function sanitizeHttpUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
  } catch {
    // Fall through to safe fallback
  }
  return '#';
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function escapeJsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
}

const BASE_STYLES = `
*, *::before, *::after { box-sizing: border-box; }

:root {
  --canvas: oklch(0.972 0.006 85);
  --surface: oklch(0.994 0.002 85);
  --stage: oklch(0.938 0.008 82);
  --stage-hover: oklch(0.922 0.009 82);
  --ink: oklch(0.185 0.01 70);
  --ink-2: oklch(0.42 0.012 72);
  --ink-3: oklch(0.54 0.01 72);
  --border: oklch(0.882 0.008 80);
  --border-strong: oklch(0.765 0.012 76);
  --accent: oklch(0.575 0.185 36);
  --accent-soft: oklch(0.955 0.032 45);
  --locked-bg: oklch(0.955 0.025 82);
  --locked-ink: oklch(0.41 0.085 68);
  --radius-sm: 6px;
  --radius: 10px;
  --ease: cubic-bezier(0.16, 1, 0.3, 1);
  --sans: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  --mono: ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace;
}

html, body {
  margin: 0;
  padding: 0;
  background: var(--canvas);
  color: var(--ink);
  font-family: var(--sans);
  font-size: 16px;
  line-height: 1.45;
  -webkit-font-smoothing: antialiased;
  text-rendering: optimizeLegibility;
}

body {
  min-height: 100vh;
  overflow-x: hidden;
}

a { color: inherit; text-decoration: none; }
button { font: inherit; color: inherit; background: none; border: 0; cursor: pointer; }

:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.ic {
  width: 16px;
  height: 16px;
  display: block;
  flex-shrink: 0;
}
.ic-sm { width: 15px; height: 15px; }
.ic-xs { width: 13px; height: 13px; }

.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

.skip-link {
  position: absolute;
  left: -9999px;
  top: 8px;
  z-index: 100;
  background: var(--ink);
  color: var(--surface);
  padding: 8px 14px;
  border-radius: var(--radius-sm);
  font-size: 0.875rem;
  font-weight: 500;
}
.skip-link:focus { left: 12px; }
`;

const GALLERY_STYLES = `
.topbar {
  position: sticky;
  top: 0;
  z-index: 30;
  background: color-mix(in oklch, var(--surface) 92%, transparent);
  backdrop-filter: blur(8px);
  border-bottom: 1px solid var(--border);
}

.topbar-inner {
  max-width: 1440px;
  margin: 0 auto;
  height: 56px;
  padding: 0 28px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}

.title-group {
  display: flex;
  align-items: baseline;
  gap: 12px;
  min-width: 0;
}

.collection-title {
  margin: 0;
  font-size: 0.9375rem;
  font-weight: 600;
  letter-spacing: -0.012em;
  color: var(--ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.collection-meta {
  font-size: 0.8125rem;
  color: var(--ink-3);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  flex-shrink: 0;
}

.view-controls {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-shrink: 0;
}

.segmented {
  display: inline-flex;
  align-items: center;
  padding: 3px;
  background: var(--stage);
  border: 1px solid var(--border);
  border-radius: 8px;
  gap: 2px;
}

.seg-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 11px;
  border-radius: 6px;
  font-size: 0.8125rem;
  font-weight: 500;
  color: var(--ink-2);
  transition: background 160ms var(--ease), color 160ms var(--ease);
}

.seg-btn:hover {
  color: var(--ink);
}

.seg-btn[aria-selected="true"] {
  background: var(--surface);
  color: var(--ink);
  box-shadow: 0 1px 2px rgba(21, 19, 16, 0.08);
}

.main {
  max-width: 1440px;
  margin: 0 auto;
  padding: 24px 28px 40px;
}

.gallery-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 20px;
}

.card {
  display: flex;
  flex-direction: column;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  overflow: hidden;
  transition: border-color 160ms var(--ease), box-shadow 160ms var(--ease);
}

.card:hover {
  border-color: var(--border-strong);
  box-shadow: 0 6px 18px -10px rgba(21, 19, 16, 0.16);
}

.card-expired {
  opacity: 0.82;
}

.stage {
  position: relative;
  aspect-ratio: 16 / 10;
  width: 100%;
  background: var(--stage);
  border-bottom: 1px solid var(--border);
  overflow: hidden;
  display: flex;
  align-items: center;
  justify-content: center;
}

.thumb-viewport {
  position: relative;
  width: 100%;
  height: 100%;
  overflow: hidden;
  background: #ffffff;
}

.thumb-viewport[data-device="mobile"] {
  width: var(--frame-w, 120px);
  height: var(--frame-h, 224px);
  border-radius: 12px;
  border: 1px solid var(--border-strong);
  box-shadow: 0 4px 12px rgba(21, 19, 16, 0.09);
}

.thumb-viewport[data-device="tablet"] {
  width: var(--frame-w, 180px);
  height: var(--frame-h, 232px);
  border-radius: 10px;
  border: 1px solid var(--border-strong);
  box-shadow: 0 4px 12px rgba(21, 19, 16, 0.09);
}

.thumb-iframe {
  position: absolute;
  top: 0;
  left: 0;
  width: 1280px;
  height: 800px;
  border: 0;
  background: #ffffff;
  transform: scale(var(--scale, 0.32));
  transform-origin: top left;
  pointer-events: none;
}

.thumb-viewport[data-device="mobile"] .thumb-iframe {
  width: 390px;
  height: 844px;
}

.thumb-viewport[data-device="tablet"] .thumb-iframe {
  width: 768px;
  height: 1024px;
}

.stage-hit {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: flex-end;
  justify-content: flex-end;
  padding: 10px;
  background: transparent;
  transition: background 160ms var(--ease);
}

.stage-hit:hover,
.stage-hit:focus-visible {
  background: rgba(21, 19, 16, 0.06);
}

.stage-hit:focus-visible {
  outline-offset: -2px;
}

.stage-chip {
  opacity: 0;
  transform: translateY(2px);
  padding: 5px 10px;
  border-radius: var(--radius-sm);
  background: var(--ink);
  color: var(--surface);
  font-size: 0.75rem;
  font-weight: 500;
  letter-spacing: 0.01em;
  transition: opacity 150ms var(--ease), transform 150ms var(--ease);
}

.stage-hit:hover .stage-chip,
.stage-hit:focus-visible .stage-chip {
  opacity: 1;
  transform: translateY(0);
}

.state-surface {
  width: 100%;
  height: 100%;
  padding: 20px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  gap: 6px;
}

.state-locked {
  background: var(--locked-bg);
  color: var(--locked-ink);
}

.state-expired {
  background: var(--stage);
  color: var(--ink-3);
}

.state-icon {
  width: 34px;
  height: 34px;
  border-radius: 8px;
  background: rgba(21, 19, 16, 0.06);
  display: grid;
  place-items: center;
  margin-bottom: 2px;
}

.state-title {
  font-size: 0.875rem;
  font-weight: 600;
  color: var(--ink);
}

.state-expired .state-title {
  color: var(--ink-2);
}

.state-sub {
  font-size: 0.8125rem;
  color: var(--ink-3);
}

.state-cta {
  margin-top: 6px;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 6px 12px;
  border-radius: var(--radius-sm);
  background: var(--surface);
  border: 1px solid var(--border-strong);
  color: var(--ink);
  font-size: 0.8125rem;
  font-weight: 500;
  transition: background 150ms var(--ease), border-color 150ms var(--ease);
}

.state-cta:hover {
  background: var(--ink);
  border-color: var(--ink);
  color: var(--surface);
}

.card-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 14px;
  min-height: 48px;
}

.card-id {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.pos-num {
  font-family: var(--mono);
  font-size: 0.75rem;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  color: var(--ink-3);
  background: var(--stage);
  padding: 2px 6px;
  border-radius: 5px;
  flex-shrink: 0;
}

.card-label {
  font-size: 0.875rem;
  font-weight: 500;
  color: var(--ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.device-tag {
  font-size: 0.6875rem;
  font-weight: 500;
  color: var(--ink-3);
  border: 1px solid var(--border);
  border-radius: 4px;
  padding: 1px 5px;
  text-transform: capitalize;
  flex-shrink: 0;
}

.open-link {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 6px 10px;
  border-radius: var(--radius-sm);
  font-size: 0.8125rem;
  font-weight: 500;
  color: var(--ink-2);
  border: 1px solid transparent;
  flex-shrink: 0;
  transition: background 150ms var(--ease), border-color 150ms var(--ease), color 150ms var(--ease);
}

.open-link:hover {
  background: var(--stage);
  border-color: var(--border);
  color: var(--ink);
}

.status-pill {
  font-size: 0.75rem;
  font-weight: 500;
  padding: 3px 8px;
  border-radius: 999px;
  flex-shrink: 0;
}

.status-expired {
  background: var(--stage);
  color: var(--ink-3);
}

/* Compare view */
body[data-view="compare"] .main {
  padding-top: 16px;
  padding-bottom: 18px;
}

.compare-section {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.compare-section[hidden],
.grid-section[hidden] {
  display: none;
}

.compare-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.compare-nav {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.icon-btn {
  width: 34px;
  height: 34px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: var(--surface);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--ink);
  transition: background 150ms var(--ease), border-color 150ms var(--ease);
}

.icon-btn:hover:not(:disabled) {
  background: var(--stage);
  border-color: var(--border-strong);
}

.icon-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.compare-counter {
  font-family: var(--mono);
  font-size: 0.8125rem;
  font-variant-numeric: tabular-nums;
  color: var(--ink-2);
  padding: 0 4px;
  white-space: nowrap;
}

.compare-label {
  margin: 0 0 0 6px;
  font-size: 0.9375rem;
  font-weight: 600;
  color: var(--ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.compare-actions {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-shrink: 0;
}

.device-group {
  display: inline-flex;
  padding: 2px;
  background: var(--stage);
  border: 1px solid var(--border);
  border-radius: 7px;
  gap: 2px;
}

.device-btn {
  height: 28px;
  padding: 0 10px;
  border-radius: 5px;
  font-size: 0.75rem;
  font-weight: 500;
  color: var(--ink-2);
  transition: background 150ms var(--ease), color 150ms var(--ease);
}

.device-btn:hover { color: var(--ink); }

.device-btn[aria-pressed="true"] {
  background: var(--surface);
  color: var(--ink);
  box-shadow: 0 1px 2px rgba(21, 19, 16, 0.08);
}

.primary-link {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 34px;
  padding: 0 13px;
  border-radius: var(--radius-sm);
  background: var(--ink);
  color: var(--surface);
  font-size: 0.8125rem;
  font-weight: 500;
  transition: opacity 150ms var(--ease);
}

.primary-link:hover { opacity: 0.88; }
.primary-link[hidden] { display: none; }

.compare-strip {
  display: flex;
  align-items: center;
  gap: 6px;
  overflow-x: auto;
  padding-bottom: 2px;
  scrollbar-width: thin;
}

.strip-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 32px;
  padding: 0 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--ink-2);
  font-size: 0.8125rem;
  font-weight: 500;
  white-space: nowrap;
  flex-shrink: 0;
  transition: border-color 150ms var(--ease), background 150ms var(--ease), color 150ms var(--ease);
}

.strip-pill:hover {
  border-color: var(--border-strong);
  color: var(--ink);
}

.strip-pill[aria-current="true"] {
  border-color: var(--ink);
  background: var(--ink);
  color: var(--surface);
}

.strip-pill .pill-num {
  font-family: var(--mono);
  font-size: 0.72rem;
  opacity: 0.7;
}

.compare-stage {
  height: calc(100vh - 208px);
  min-height: 460px;
  background: var(--stage);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 14px;
  display: flex;
  align-items: stretch;
  justify-content: center;
  overflow: hidden;
}

.compare-frame {
  width: 100%;
  height: 100%;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 8px;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  transition: max-width 200ms var(--ease);
}

.compare-stage[data-device="desktop"] .compare-frame {
  max-width: 100%;
}

.compare-stage[data-device="tablet"] .compare-frame {
  max-width: 768px;
  box-shadow: 0 10px 26px -12px rgba(21, 19, 16, 0.2);
}

.compare-stage[data-device="mobile"] .compare-frame {
  max-width: 390px;
  max-height: 844px;
  margin: auto 0;
  border-radius: 16px;
  box-shadow: 0 10px 26px -12px rgba(21, 19, 16, 0.22);
}

.compare-iframe {
  width: 100%;
  height: 100%;
  border: 0;
  background: #ffffff;
}

.compare-hint {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 18px;
  font-size: 0.75rem;
  color: var(--ink-3);
}

.compare-hint kbd {
  font-family: var(--mono);
  font-size: 0.6875rem;
  padding: 1px 5px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--surface);
  color: var(--ink-2);
}

.empty-state {
  max-width: 480px;
  margin: 12vh auto;
  padding: 32px 28px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  text-align: center;
}

.empty-state h2 {
  margin: 0 0 8px;
  font-size: 1rem;
  font-weight: 600;
}

.empty-state p {
  margin: 0 0 16px;
  font-size: 0.875rem;
  color: var(--ink-2);
}

.empty-state code {
  display: inline-block;
  font-family: var(--mono);
  font-size: 0.8125rem;
  padding: 8px 12px;
  border-radius: var(--radius-sm);
  background: var(--stage);
  color: var(--ink);
  max-width: 100%;
  overflow-x: auto;
}

@media (max-width: 1159px) {
  .gallery-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (max-width: 760px) {
  .topbar-inner {
    padding: 0 14px;
    height: 54px;
    gap: 10px;
  }
  .collection-meta {
    display: none;
  }
  .seg-btn {
    min-height: 36px;
    padding: 0 10px;
  }
  .main {
    padding: 16px 14px 32px;
  }
  .gallery-grid {
    grid-template-columns: 1fr;
    gap: 16px;
  }
  .card-foot {
    padding: 10px 12px;
    min-height: 52px;
  }
  .open-link {
    min-height: 40px;
    padding: 8px 12px;
  }
  .compare-bar {
    gap: 8px;
  }
  .compare-actions {
    width: 100%;
    justify-content: space-between;
  }
  .icon-btn {
    width: 40px;
    height: 40px;
  }
  .compare-stage {
    height: calc(100vh - 240px);
    min-height: 380px;
    padding: 8px;
  }
  .compare-hint {
    display: none;
  }
}

@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    transition-duration: 0.01ms !important;
    animation-duration: 0.01ms !important;
  }
}
`;

const CLIENT_SCRIPT = `
(() => {
  const dataEl = document.getElementById('collection-data');
  if (!dataEl) return;

  let state;
  try {
    state = JSON.parse(dataEl.textContent || '{}');
  } catch {
    return;
  }

  const sites = Array.isArray(state.sites) ? state.sites : [];
  let viewMode = 'grid';
  let activeIndex = 0;
  let activeDevice = 'desktop';

  const tabGrid = document.getElementById('tab-grid');
  const tabCompare = document.getElementById('tab-compare');
  const gridView = document.getElementById('grid-view');
  const compareView = document.getElementById('compare-view');
  const comparePrev = document.getElementById('compare-prev');
  const compareNext = document.getElementById('compare-next');
  const compareCounter = document.getElementById('compare-counter');
  const compareLabel = document.getElementById('compare-label');
  const compareOpen = document.getElementById('compare-open');
  const compareStrip = document.getElementById('compare-strip');
  const compareStage = document.getElementById('compare-stage');
  const compareFrame = document.getElementById('compare-frame');
  const liveRegion = document.getElementById('live-region');
  const deviceButtons = Array.from(document.querySelectorAll('.device-btn'));

  function pad(n) {
    return String(n).padStart(2, '0');
  }

  function scaleThumbnails() {
    const stages = document.querySelectorAll('.stage');
    for (const stage of stages) {
      const viewport = stage.querySelector('.thumb-viewport');
      if (!viewport) continue;
      const rect = stage.getBoundingClientRect();
      if (!rect.width || !rect.height) continue;

      const device = viewport.getAttribute('data-device') || 'desktop';
      if (device === 'mobile') {
        const availH = Math.max(80, rect.height - 20);
        const availW = Math.max(80, rect.width - 20);
        const scale = Math.min(availH / 844, availW / 390);
        viewport.style.setProperty('--scale', String(scale));
        viewport.style.setProperty('--frame-w', Math.round(390 * scale) + 'px');
        viewport.style.setProperty('--frame-h', Math.round(844 * scale) + 'px');
      } else if (device === 'tablet') {
        const availH = Math.max(80, rect.height - 20);
        const availW = Math.max(80, rect.width - 20);
        const scale = Math.min(availH / 1024, availW / 768);
        viewport.style.setProperty('--scale', String(scale));
        viewport.style.setProperty('--frame-w', Math.round(768 * scale) + 'px');
        viewport.style.setProperty('--frame-h', Math.round(1024 * scale) + 'px');
      } else {
        const scale = rect.width / 1280;
        viewport.style.setProperty('--scale', String(scale));
      }
    }
  }

  function defaultDeviceForSite(site) {
    if (site && (site.presentation === 'mobile' || site.presentation === 'tablet')) {
      return site.presentation;
    }
    return 'desktop';
  }

  function setDevice(device) {
    activeDevice = device;
    if (compareStage) {
      compareStage.setAttribute('data-device', device);
    }
    for (const btn of deviceButtons) {
      btn.setAttribute('aria-pressed', btn.getAttribute('data-device') === device ? 'true' : 'false');
    }
  }

  function renderStrip() {
    if (!compareStrip) return;
    compareStrip.innerHTML = '';
    for (let i = 0; i < sites.length; i++) {
      const site = sites[i];
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'strip-pill';
      btn.setAttribute('aria-current', i === activeIndex ? 'true' : 'false');
      btn.dataset.index = String(i);
      const num = document.createElement('span');
      num.className = 'pill-num';
      num.textContent = pad(i + 1);
      const lbl = document.createElement('span');
      lbl.textContent = site.label;
      btn.appendChild(num);
      btn.appendChild(lbl);
      btn.addEventListener('click', () => selectSite(i));
      compareStrip.appendChild(btn);
    }
  }

  function renderCompareFrame(site) {
    if (!compareFrame) return;
    compareFrame.innerHTML = '';

    if (site.expired) {
      const wrap = document.createElement('div');
      wrap.className = 'state-surface state-expired';
      const title = document.createElement('strong');
      title.className = 'state-title';
      title.textContent = 'Expired';
      const sub = document.createElement('span');
      sub.className = 'state-sub';
      sub.textContent = 'This site is no longer available.';
      wrap.appendChild(title);
      wrap.appendChild(sub);
      compareFrame.appendChild(wrap);
      return;
    }

    if (site.accessMode !== 'link') {
      const wrap = document.createElement('div');
      wrap.className = 'state-surface state-locked';
      const title = document.createElement('strong');
      title.className = 'state-title';
      title.textContent = site.accessMode === 'email' ? 'Email verification required' : 'Password protected';
      const sub = document.createElement('span');
      sub.className = 'state-sub';
      sub.textContent = 'Open this site directly to pass its access gate.';
      const link = document.createElement('a');
      link.className = 'state-cta';
      link.href = site.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = 'Unlock & open';
      wrap.appendChild(title);
      wrap.appendChild(sub);
      wrap.appendChild(link);
      compareFrame.appendChild(wrap);
      return;
    }

    const iframe = document.createElement('iframe');
    iframe.className = 'compare-iframe';
    iframe.src = site.rawUrl;
    iframe.title = site.label;
    iframe.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-popups');
    compareFrame.appendChild(iframe);
  }

  function selectSite(index, preserveDevice) {
    if (sites.length === 0) return;
    activeIndex = ((index % sites.length) + sites.length) % sites.length;
    const site = sites[activeIndex];

    if (compareCounter) {
      compareCounter.textContent = pad(activeIndex + 1) + ' / ' + pad(sites.length);
    }
    if (compareLabel) {
      compareLabel.textContent = site.label;
    }
    if (compareOpen) {
      if (site.expired) {
        compareOpen.hidden = true;
      } else {
        compareOpen.hidden = false;
        compareOpen.href = site.url;
      }
    }
    if (!preserveDevice) {
      setDevice(defaultDeviceForSite(site));
    }
    renderStrip();
    renderCompareFrame(site);

    if (liveRegion) {
      liveRegion.textContent = 'Showing ' + pad(activeIndex + 1) + ' of ' + pad(sites.length) + ': ' + site.label;
    }
  }

  function setView(mode, startIndex) {
    if (sites.length === 0) return;
    viewMode = mode;
    document.body.setAttribute('data-view', mode);
    if (tabGrid) tabGrid.setAttribute('aria-selected', mode === 'grid' ? 'true' : 'false');
    if (tabCompare) tabCompare.setAttribute('aria-selected', mode === 'compare' ? 'true' : 'false');
    if (gridView) gridView.hidden = mode !== 'grid';
    if (compareView) compareView.hidden = mode !== 'compare';

    if (mode === 'compare') {
      selectSite(typeof startIndex === 'number' ? startIndex : activeIndex, false);
    } else {
      requestAnimationFrame(scaleThumbnails);
    }
  }

  if (tabGrid) tabGrid.addEventListener('click', () => setView('grid'));
  if (tabCompare) tabCompare.addEventListener('click', () => setView('compare'));
  if (comparePrev) comparePrev.addEventListener('click', () => selectSite(activeIndex - 1));
  if (compareNext) compareNext.addEventListener('click', () => selectSite(activeIndex + 1));

  for (const btn of deviceButtons) {
    btn.addEventListener('click', () => {
      const dev = btn.getAttribute('data-device') || 'desktop';
      setDevice(dev);
    });
  }

  for (const hit of document.querySelectorAll('.stage-hit')) {
    hit.addEventListener('click', () => {
      const idx = Number(hit.getAttribute('data-compare-index') || '0');
      setView('compare', idx);
    });
  }

  document.addEventListener('keydown', (event) => {
    if (sites.length === 0) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const target = event.target;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT')) {
      return;
    }

    if (viewMode === 'compare') {
      if (event.key === 'ArrowRight') {
        event.preventDefault();
        selectSite(activeIndex + 1);
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        selectSite(activeIndex - 1);
      } else if (event.key === 'Home') {
        event.preventDefault();
        selectSite(0);
      } else if (event.key === 'End') {
        event.preventDefault();
        selectSite(sites.length - 1);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        setView('grid');
        if (tabGrid) tabGrid.focus();
      } else if (/^[1-9]$/.test(event.key)) {
        const idx = Number(event.key) - 1;
        if (idx < sites.length) {
          event.preventDefault();
          selectSite(idx);
        }
      }
    }
  });

  if (typeof ResizeObserver !== 'undefined') {
    const observer = new ResizeObserver(scaleThumbnails);
    for (const stage of document.querySelectorAll('.stage')) {
      observer.observe(stage);
    }
  }
  window.addEventListener('resize', scaleThumbnails);
  scaleThumbnails();
})();
`;
