import type { Context } from 'hono';
import type { Env, Presentation } from '../types.js';
import { DESKTOP_MIN_WIDTH, DEVICE_FRAME_CSS, DEVICE_SPECS, deviceFrameMarkup, type FramedDevice } from './device-frames.js';
import { qrSvg } from './qr.js';
import { RAW_PARAM, RAW_VALUE, isFramedPresentation, isRawPageRequest, withoutRawParams } from './showcase-params.js';
import { isAutomatedAgent } from './visits.js';
import { pickLocale, type Locale } from './locale.js';

export { pickLocale };

type AppContext = Context<{ Bindings: Env }>;

/** Longer URLs drop their query string in the QR code (keeps it scannable and cheap). */
const MAX_QR_URL_LENGTH = 512;

/**
 * The framed page may run its own scripts, forms, popups and downloads, and a
 * user-clicked `target=_top` link still works, but scripted top navigation
 * (frame-busting `top.location = ...`) is blocked so it cannot loop the shell.
 */
export const SHOWCASE_IFRAME_SANDBOX = [
  'allow-scripts',
  'allow-same-origin',
  'allow-forms',
  'allow-popups',
  'allow-popups-to-escape-sandbox',
  'allow-modals',
  'allow-downloads',
  'allow-top-navigation-by-user-activation',
].join(' ');

const STRINGS: Record<Locale, Record<
  'display' | 'mobile' | 'tablet' | 'desktop' | 'full' | 'exitFull' | 'rotate' | 'phone' | 'scan' | 'close' | 'frameTitle' | 'openPage',
  string
>> = {
  en: {
    display: 'Display',
    mobile: 'Mobile',
    tablet: 'Tablet',
    desktop: 'Desktop',
    full: 'Full screen',
    exitFull: 'Exit full screen',
    rotate: 'Rotate',
    phone: 'Open on my phone',
    scan: 'Scan with your phone camera to open this page.',
    close: 'Close',
    frameTitle: 'Page preview',
    openPage: 'Open the page',
  },
  fr: {
    display: 'Affichage',
    mobile: 'Mobile',
    tablet: 'Tablette',
    desktop: 'Ordinateur',
    full: 'Plein écran',
    exitFull: 'Quitter le plein écran',
    rotate: 'Pivoter',
    phone: 'Ouvrir sur mon téléphone',
    scan: 'Scannez avec l’appareil photo de votre téléphone pour ouvrir cette page.',
    close: 'Fermer',
    frameTitle: 'Aperçu de la page',
    openPage: 'Ouvrir la page',
  },
};

const PHONE_UA = /iPhone|iPod|Android.+Mobile|Mobile.+Firefox|Windows Phone|IEMobile|BlackBerry|BB10|Opera Mini|webOS/i;
const TABLET_UA = /iPad|Android|Tablet|Silk|Kindle|PlayBook/i;

/**
 * Presentation hook for `serveSite`. Called with the site's already-loaded
 * presentation once a 200 file and its stored object are resolved (a missing
 * object is a 404, never a shell). It never reads the database.
 *
 * - Non-HTML files and sites without a presentation are untouched.
 * - HTML of a presented site gets `Vary: Sec-Fetch-Dest`, so a page cached from
 *   the iframe load is never reused for a later top-level navigation.
 * - Top-level document navigations get the showcase shell, which frames the very
 *   same URL; iframe loads, `?frame=0`, bots and link previews, and real
 *   phones/tablets get the page.
 * - A framed page that hides itself (anti-clickjacking `body{display:none}`
 *   until `self === top`) is shown with `?frame=0` for that page view: at once
 *   when an inline frame-busting script is found, else after
 *   HIDDEN_PAGE_FALLBACK_MS still hidden.
 */
export async function serveShowcase(
  c: AppContext,
  presentation: Presentation | string | null | undefined,
  headers: Headers,
): Promise<Response | null> {
  if (!isFramedPresentation(presentation) || !isHtmlContentType(headers.get('Content-Type'))) {
    return null;
  }
  const device = presentation as FramedDevice;

  headers.set('Vary', 'Sec-Fetch-Dest');

  const request = c.req.raw;
  const url = new URL(request.url);
  if (isRawPageRequest(url) || !isDocumentNavigation(request.headers)) {
    return null;
  }
  if (isAutomatedAgent(request.headers.get('User-Agent'))) {
    return null;
  }
  if (handheldSkipsShell(request.headers, device)) {
    return null;
  }

  return renderShowcase({
    url,
    presentation: device,
    locale: pickLocale(request.headers.get('Accept-Language')),
    baseHeaders: headers,
  });
}

export function isDocumentNavigation(headers: Headers): boolean {
  const dest = headers.get('Sec-Fetch-Dest');
  if (dest) {
    return dest.toLowerCase() === 'document';
  }
  return (headers.get('Accept') || '').toLowerCase().includes('text/html');
}

/** A real phone never gets a frame; a tablet only gets the phone frame. */
export function handheldSkipsShell(headers: Headers, presentation: FramedDevice): boolean {
  const device = handheldClass(headers);
  if (device === 'phone') return true;
  if (device === 'tablet') return presentation !== 'mobile';
  return false;
}

function handheldClass(headers: Headers): 'phone' | 'tablet' | null {
  if (headers.get('Sec-CH-UA-Mobile') === '?1') return 'phone';
  const ua = headers.get('User-Agent') || '';
  if (PHONE_UA.test(ua)) return 'phone';
  if (TABLET_UA.test(ua)) return 'tablet';
  return null;
}

function isHtmlContentType(contentType: string | null): boolean {
  const type = (contentType || '').split(';')[0].trim().toLowerCase();
  return type === 'text/html' || type === 'application/xhtml+xml';
}

interface ShowcaseInput {
  url: URL;
  presentation: FramedDevice;
  locale: Locale;
  baseHeaders: Headers;
}

/**
 * A framed page whose <html>/<body> is still hidden this long after load is
 * shown without the frame. A page that is hidden at load and has an inline
 * frame-busting script (the classic anti-clickjacking snippet) falls back at once.
 */
export const HIDDEN_PAGE_FALLBACK_MS = 4000;
/** Inline frame-busting checks: `top.location = ...`, `self !== top`, `window.top != window.self`... */
export const FRAME_BUST_PATTERN = /\btop\.location\b|\bparent\.location\b|\b(?:window\.)?(?:self|top)\s*[!=]==?\s*(?:window\.)?(?:self|top|window)\b|\bwindow\s*[!=]==?\s*(?:window\.)?top\b/;

export function renderShowcase({ url, presentation, locale, baseHeaders }: ShowcaseInput): Response {
  const t = STRINGS[locale];
  const nonce = randomNonce();
  const cleanUrl = withoutRawParams(url);
  const qrCode = safeQrSvg(qrTargetUrl(cleanUrl));
  // Relative, so no platform host is printed in the markup.
  const rawHref = `${cleanUrl.pathname}${cleanUrl.search ? `${cleanUrl.search}&` : '?'}${RAW_PARAM}=${RAW_VALUE}`;
  // The desktop frame's address field reads like a real browser: host + path.
  const address = `${cleanUrl.host}${cleanUrl.pathname}${cleanUrl.search}`;

  const config = {
    mode: presentation,
    rawParam: RAW_PARAM,
    rawValue: RAW_VALUE,
    hiddenMs: HIDDEN_PAGE_FALLBACK_MS,
    bustPattern: FRAME_BUST_PATTERN.source,
    userNavKey: USER_NAV_KEY,
    desktopMin: DESKTOP_MIN_WIDTH,
    specs: DEVICE_SPECS,
  };

  const iframe = `<iframe id="vs-frame" title="${escapeHtml(t.frameTitle)}" sandbox="${SHOWCASE_IFRAME_SANDBOX}" allow="fullscreen; clipboard-read; clipboard-write; autoplay; encrypted-media; picture-in-picture; web-share" allowfullscreen></iframe>`;
  const modeButton = (mode: FramedDevice | 'full', label: string) =>
    `<button type="button" class="seg-btn" data-vs-mode="${mode}" aria-pressed="${mode === presentation}" title="${escapeHtml(label)}">${ICONS[mode]}<span class="label">${escapeHtml(label)}</span></button>`;

  const html = `<!doctype html>
<html lang="${locale}" data-mode="${presentation}" data-vanish-showcase>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex, nofollow, noarchive">
<meta name="referrer" content="no-referrer">
<meta name="color-scheme" content="light dark">
<title>${escapeHtml(t.frameTitle)}</title>
<script nonce="${nonce}">${guardScript()}</script>
<style nonce="${nonce}">${SHELL_CSS}${DEVICE_FRAME_CSS}</style>
</head>
<body>
<div class="bar" id="vs-bar">
  <div class="seg" role="group" aria-label="${escapeHtml(t.display)}">
    ${modeButton('mobile', t.mobile)}${modeButton('tablet', t.tablet)}${modeButton('desktop', t.desktop)}${modeButton('full', t.full)}
  </div>
  <button type="button" class="tool" id="vs-rotate" aria-pressed="false" title="${escapeHtml(t.rotate)}" aria-label="${escapeHtml(t.rotate)}">${ICONS.rotate}</button>
${qrCode ? `  <span class="sep" aria-hidden="true"></span>
  <button type="button" class="tool tool-qr" id="vs-qr-btn" aria-haspopup="dialog" aria-expanded="false" aria-controls="vs-qr" title="${escapeHtml(t.phone)}">${ICONS.qr}<span class="label">${escapeHtml(t.phone)}</span></button>
` : ''}</div>
${qrCode ? `<dialog class="qr" id="vs-qr" aria-labelledby="vs-qr-title">
  <div class="qr-body">
    <p class="qr-title" id="vs-qr-title">${escapeHtml(t.phone)}</p>
    <div class="qr-code">${qrCode}</div>
    <p class="qr-text">${escapeHtml(t.scan)}</p>
    <button type="button" class="qr-close" id="vs-qr-close">${escapeHtml(t.close)}</button>
  </div>
</dialog>
` : ''}
<button type="button" class="exit" id="vs-exit" title="${escapeHtml(t.exitFull)}" aria-label="${escapeHtml(t.exitFull)}">${ICONS.exit}</button>
<main class="stage">
${deviceFrameMarkup(iframe, escapeHtml(address), url.protocol === 'https:')}
</main>
<noscript><p class="noscript"><a href="${escapeHtml(rawHref)}">${escapeHtml(t.openPage)}</a></p></noscript>
<script type="application/json" id="vs-config">${jsonForScript(config)}</script>
<script nonce="${nonce}">${SHELL_SCRIPT}</script>
</body>
</html>`;

  const headers = new Headers();
  headers.set('Content-Type', 'text/html; charset=utf-8');
  for (const name of ['X-Content-Type-Options', 'X-Robots-Tag', 'Referrer-Policy', 'Access-Control-Allow-Origin', 'Link']) {
    const value = baseHeaders.get(name);
    if (value) headers.set(name, value);
  }
  headers.set('Cache-Control', 'private, no-store');
  headers.set('Vary', 'Sec-Fetch-Dest, Accept-Language, User-Agent');
  headers.set('Content-Security-Policy', `script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; object-src 'none'; base-uri 'none'; form-action 'none'`);
  headers.set('X-Vanish-Presentation', presentation);
  return new Response(html, { status: 200, headers });
}

/** Set by the shell when the visitor clicks or presses Enter in the framed page; read once by the next shell load. */
const USER_NAV_KEY = 'vs-user-nav';

/**
 * Runs first in <head>:
 * - a shell nested in our own shell (browsers without Sec-Fetch) shows the page;
 * - loop guard: a third scripted navigation to a shell within 3 seconds in this
 *   tab (e.g. a frame-busting page in a browser that ignores the sandbox) shows
 *   the page itself for that navigation only. Loads that follow a click or Enter
 *   in the framed page (`target=_top` links), user reloads and history moves are
 *   not counted. Nothing is remembered beyond the 3-second window.
 */
function guardScript(): string {
  const param = JSON.stringify(RAW_PARAM);
  const value = JSON.stringify(RAW_VALUE);
  return `(function(){
function raw(){var u=new URL(location.href);if(u.searchParams.getAll(${param}).indexOf(${value})<0)u.searchParams.append(${param},${value});location.replace(u.href);}
try{if(window.parent!==window&&window.parent.document.documentElement.hasAttribute('data-vanish-showcase')){raw();return;}}catch(e){}
try{
var now=Date.now(),act=Number(sessionStorage.getItem(${JSON.stringify(USER_NAV_KEY)}))||0;
sessionStorage.removeItem(${JSON.stringify(USER_NAV_KEY)});
var nav=performance.getEntriesByType&&performance.getEntriesByType('navigation')[0];
if(nav&&nav.type!=='navigate')return;
if(now-act>=0&&now-act<3000)return;
var key='vs-shell-loads',loads=JSON.parse(sessionStorage.getItem(key)||'[]').filter(function(t){return typeof t==='number'&&now-t>=0&&now-t<3000;});
loads.push(now);
if(loads.length>=3){sessionStorage.removeItem(key);raw();return;}
sessionStorage.setItem(key,JSON.stringify(loads));
}catch(e){}
})();`;
}

/** Clean URL encoded in the QR code; long visitor query strings are dropped. A phone gets the page anyway. */
function qrTargetUrl(cleanUrl: URL): string {
  const full = new URL(cleanUrl.toString());
  full.hash = '';
  if (full.toString().length <= MAX_QR_URL_LENGTH) {
    return full.toString();
  }
  return new URL(cleanUrl.origin + cleanUrl.pathname).toString();
}

function safeQrSvg(text: string): string | null {
  try {
    return qrSvg(text);
  } catch {
    // Too long to encode: the shell still renders, without the QR button.
    return null;
  }
}

function randomNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes));
}

function jsonForScript(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const svg = (body: string) =>
  `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

const ICONS: Record<FramedDevice | 'full' | 'exit' | 'rotate' | 'qr', string> = {
  mobile: svg('<rect x="4.25" y="1.25" width="7.5" height="13.5" rx="2"/><path d="M7 12.25h2"/>'),
  tablet: svg('<rect x="2.25" y="1.25" width="11.5" height="13.5" rx="1.75"/><path d="M7 12.25h2"/>'),
  desktop: svg('<rect x="1.25" y="2.25" width="13.5" height="9" rx="1.5"/><path d="M5.5 14.25h5M8 11.25v3"/>'),
  full: svg('<path d="M2 5.75V2h3.75M10.25 2H14v3.75M14 10.25V14h-3.75M5.75 14H2v-3.75"/>'),
  exit: svg('<path d="M5.75 2v3.75H2M14 5.75h-3.75V2M10.25 14v-3.75H14M2 10.25h3.75V14"/>'),
  rotate: svg('<path d="M13.25 8.5a5.25 5.25 0 1 1-1.54-4.21"/><path d="M13.25 1.75v3h-3"/>'),
  qr: svg('<rect x="1.75" y="1.75" width="4.5" height="4.5" rx=".75"/><rect x="9.75" y="1.75" width="4.5" height="4.5" rx=".75"/><rect x="1.75" y="9.75" width="4.5" height="4.5" rx=".75"/><path d="M9.75 9.75h1.5v1.5M14.25 9.75v1.5M9.75 14.25h4.5v-1.5"/>'),
};

const SHELL_CSS = `
:root{
  --bg-a:oklch(96.5% .004 85);--bg-b:oklch(91.5% .006 85);
  --ink:oklch(27% .006 85);--ink-soft:oklch(46% .006 85);
  --bar:oklch(99.5% .002 85);--bar-edge:oklch(20% .01 85 / .1);--chip:oklch(25% .006 85);--chip-ink:oklch(98.5% .002 85);--hover:oklch(20% .01 85 / .06);
  --focus:oklch(57% .17 255);
  --hw-body:#0b0b0c;--hw-rim:#4a4a4f;--hw-edge:rgba(0,0,0,.55);--hw-key-a:#2e2e32;--hw-key-b:#151517;
  --screen-bg:#fff;
  --win-bar:oklch(96% .003 85);--win-edge:oklch(20% .01 85 / .12);--win-dot:oklch(83% .004 85);--win-field:oklch(100% 0 0);--win-text:oklch(42% .006 85);
  --device-shadow:0 1px 2px rgba(20,18,12,.10),0 12px 28px -10px rgba(20,18,12,.28),0 44px 90px -28px rgba(20,18,12,.38);
}
@media (prefers-color-scheme:dark){:root{
  --bg-a:oklch(22% .004 85);--bg-b:oklch(14.5% .003 85);
  --ink:oklch(93% .004 85);--ink-soft:oklch(74% .005 85);
  --bar:oklch(24.5% .004 85);--bar-edge:oklch(100% 0 0 / .09);--chip:oklch(93% .004 85);--chip-ink:oklch(20% .004 85);--hover:oklch(100% 0 0 / .07);
  --focus:oklch(72% .14 255);
  --hw-rim:#55555b;--hw-edge:rgba(255,255,255,.16);
  --win-bar:oklch(27% .004 85);--win-edge:oklch(100% 0 0 / .1);--win-dot:oklch(42% .004 85);--win-field:oklch(20% .004 85);--win-text:oklch(78% .005 85);
  --device-shadow:0 1px 2px rgba(0,0,0,.5),0 14px 30px -10px rgba(0,0,0,.6),0 48px 100px -28px rgba(0,0,0,.75);
}}
*,*::before,*::after{box-sizing:border-box}
html,body{margin:0;height:100%;overflow:hidden}
body{background:radial-gradient(120% 90% at 50% 40%,var(--bg-a) 0,var(--bg-b) 100%) fixed;color:var(--ink);font:500 13px/1.2 system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;-webkit-font-smoothing:antialiased}
.stage{position:fixed;inset:0}
button{font:inherit;color:inherit;margin:0;border:0;background:none;cursor:pointer}
button:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
.bar{position:fixed;left:50%;bottom:20px;transform:translateX(-50%);display:flex;align-items:center;gap:4px;padding:4px;border-radius:12px;background:var(--bar);box-shadow:0 0 0 1px var(--bar-edge),0 6px 20px -8px rgba(0,0,0,.25);white-space:nowrap;z-index:10}
.seg{display:flex;gap:2px}
.seg-btn,.tool{display:inline-flex;align-items:center;gap:7px;height:32px;padding:0 11px;border-radius:8px;color:var(--ink-soft);transition:background-color .15s ease-out,color .15s ease-out}
.tool{padding:0 9px}
.seg-btn:hover,.tool:hover{background:var(--hover);color:var(--ink)}
.seg-btn[aria-pressed=true]{background:var(--chip);color:var(--chip-ink)}
.tool[aria-pressed=true],.tool[aria-expanded=true]{background:var(--hover);color:var(--ink);box-shadow:inset 0 0 0 1.5px var(--ink-soft)}
#vs-rotate svg{transition:transform .2s ease-out}
#vs-rotate[aria-pressed=true] svg{transform:rotate(90deg)}
.seg-btn svg,.tool svg{flex:none}
.sep{width:1px;height:18px;margin:0 4px;background:var(--bar-edge)}
#vs-rotate{display:none}
[data-mode=tablet] #vs-rotate{display:inline-flex}
.qr{width:min(300px,calc(100vw - 32px));max-height:calc(100dvh - 32px);padding:0;border:0;border-radius:16px;background:var(--bar);color:var(--ink);box-shadow:0 0 0 1px var(--bar-edge),0 24px 60px -16px rgba(0,0,0,.45);overflow:auto}
.qr::backdrop{background:rgba(12,12,10,.42)}
.qr-body{display:flex;flex-direction:column;align-items:center;gap:12px;padding:22px 22px 16px;text-align:center}
.qr-title{margin:0;font-size:15px;font-weight:600;color:var(--ink)}
.qr-code{width:200px;height:200px;padding:8px;border-radius:10px;background:#fff;color:#111}
.qr-code svg{display:block;width:100%;height:100%}
.qr-text{margin:0;color:var(--ink-soft);font-weight:400;line-height:1.45}
.qr-close{align-self:stretch;height:36px;margin-top:4px;border-radius:9px;background:var(--hover);color:var(--ink);font-weight:500}
.qr-close:hover{background:var(--bar-edge)}
.exit{display:none;position:fixed;right:16px;bottom:16px;z-index:10;width:36px;height:36px;align-items:center;justify-content:center;border-radius:10px;background:var(--bar);color:var(--ink);box-shadow:0 0 0 1px var(--bar-edge),0 6px 20px -8px rgba(0,0,0,.3);opacity:.55;transition:opacity .15s ease-out}
.exit:hover,.exit:focus-visible{opacity:1}
[data-mode=full] .bar,[data-mode=bare] .bar{display:none}
[data-mode=full] .exit{display:inline-flex}
[data-mode=full] .bezel,[data-mode=bare] .bezel{background:none}
.noscript{position:fixed;left:0;right:0;top:12px;text-align:center}
@media (max-width:760px){.seg-btn .label,.tool .label{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}}
@media (prefers-reduced-motion:reduce){*,*::before,*::after{transition:none!important;animation:none!important}}
`;

// Runs once at the end of <body>, before first paint, so the frame never jumps.
const SHELL_SCRIPT = `(function(){
var cfg=JSON.parse(document.getElementById('vs-config').textContent);
var root=document.documentElement,dev=document.getElementById('vs-device'),frame=document.getElementById('vs-frame');
var addr=document.getElementById('vs-address'),qrBtn=document.getElementById('vs-qr-btn'),qr=document.getElementById('vs-qr'),qrClose=document.getElementById('vs-qr-close');
var rotateBtn=document.getElementById('vs-rotate'),exitBtn=document.getElementById('vs-exit');
var modeBtns=[].slice.call(document.querySelectorAll('[data-vs-mode]'));
var SIDE=32,TOP=32,BOTTOM=88;
var selected=cfg.mode,lastDevice=cfg.mode,rotated=false,viaApi=false,defaultTitle=frame.title;
function tooSmall(mode){
  var w=innerWidth,h=innerHeight,shortSide=Math.min(w,h);
  if(shortSide<=500)return true;
  if(mode==='mobile'||mode==='full')return false;
  var touch=matchMedia('(hover: none) and (pointer: coarse)').matches;
  if(touch&&shortSide<=1100)return true;
  return mode==='tablet'&&w<=cfg.specs.tablet.width;
}
function layout(){
  var mode=tooSmall(selected)?'bare':selected;
  root.setAttribute('data-mode',mode);
  if(mode==='tablet'&&rotated)root.setAttribute('data-rotated','');else root.removeAttribute('data-rotated');
  modeBtns.forEach(function(b){b.setAttribute('aria-pressed',String(b.getAttribute('data-vs-mode')===selected));});
  rotateBtn.setAttribute('aria-pressed',String(rotated));
  if(mode==='full'||mode==='bare'){closeQr();return;}
  var availW=Math.max(1,innerWidth-SIDE*2),availH=Math.max(1,innerHeight-TOP-BOTTOM),w,h,s=cfg.specs[mode];
  if(mode==='desktop'){w=availW>=s.width?s.width:cfg.desktopMin;h=Math.round(w*s.height/s.width);}
  else if(mode==='tablet'&&rotated){w=s.height;h=s.width;}
  else{w=s.width;h=s.height;}
  dev.style.setProperty('--sw',w+'px');dev.style.setProperty('--sh',h+'px');
  var scale=Math.min(1,availW/dev.offsetWidth,availH/dev.offsetHeight);
  dev.style.setProperty('--vs-s',String(Math.max(.1,scale)));
  dev.style.setProperty('--vs-cy',(TOP+availH/2)+'px');
}
function choose(mode){
  if(mode==='full'){
    if(selected!=='full')lastDevice=selected;
    selected='full';layout();
    var el=document.documentElement;
    if(el.requestFullscreen&&!document.fullscreenElement){el.requestFullscreen().then(function(){viaApi=true;},function(){});}
    exitBtn.focus();
    return;
  }
  selected=mode;lastDevice=mode;
  if(document.fullscreenElement&&document.exitFullscreen){viaApi=false;document.exitFullscreen().catch(function(){});}
  layout();
}
modeBtns.forEach(function(b){b.addEventListener('click',function(){choose(b.getAttribute('data-vs-mode'));});});
exitBtn.addEventListener('click',function(){choose(lastDevice);var b=document.querySelector('[data-vs-mode="'+lastDevice+'"]');if(b)b.focus();});
rotateBtn.addEventListener('click',function(){rotated=!rotated;layout();});
document.addEventListener('fullscreenchange',function(){if(!document.fullscreenElement&&viaApi){viaApi=false;if(selected==='full'){selected=lastDevice;layout();}}});
function closeQr(){if(qr&&qr.open)qr.close();}
if(qr&&qrBtn&&qr.showModal){
qrBtn.addEventListener('click',function(){qr.showModal();qrBtn.setAttribute('aria-expanded','true');});
qr.addEventListener('close',function(){qrBtn.setAttribute('aria-expanded','false');qrBtn.focus();});
qrClose.addEventListener('click',closeQr);
qr.addEventListener('click',function(e){if(e.target===qr)closeQr();});
}else if(qrBtn){qrBtn.hidden=true;}
var pending=0;
addEventListener('resize',function(){if(!pending)pending=requestAnimationFrame(function(){pending=0;layout();});});
function here(){return location.pathname+location.search+location.hash;}
function sync(){
  try{
    var w=frame.contentWindow,loc=w.location;
    if(loc.protocol==='about:'||loc.origin!==location.origin)return;
    var u=new URL(loc.href);
    if(u.searchParams.getAll(cfg.rawParam).indexOf(cfg.rawValue)>=0){var kept=new URLSearchParams();u.searchParams.forEach(function(v,k){if(!(k===cfg.rawParam&&v===cfg.rawValue))kept.append(k,v);});u.search=kept.toString();}
    var next=u.pathname+u.search+u.hash;
    if(next!==here())history.replaceState(history.state,'',next);
    addr.textContent=location.host+u.pathname+u.search;
    var title=w.document.title;
    document.title=title||defaultTitle;
    frame.title=title||defaultTitle;
    var icon=w.document.querySelector('link[rel~="icon"]');
    if(icon&&icon.href){var own=document.querySelector('link[rel~="icon"]')||document.head.appendChild(document.createElement('link'));own.rel='icon';own.href=icon.href;}
  }catch(e){}
}
function hook(){
  try{
    var w=frame.contentWindow;
    if(w.location.protocol==='about:')return;
    w.addEventListener('hashchange',sync);
    w.addEventListener('popstate',sync);
    ['pushState','replaceState'].forEach(function(k){var orig=w.history[k];w.history[k]=function(){var r=orig.apply(this,arguments);sync();return r;};});
  }catch(e){}
}
addEventListener('hashchange',function(){try{var w=frame.contentWindow;if(w.location.hash!==location.hash)w.location.hash=location.hash;}catch(e){}});
function hidden(w){
  var d=w.document;
  if(!d.body)return false;
  return [d.documentElement,d.body].some(function(el){var s=w.getComputedStyle(el);return s.display==='none'||s.visibility==='hidden';});
}
var bust=new RegExp(cfg.bustPattern);
function bustsFrames(d){return [].some.call(d.querySelectorAll('script:not([src])'),function(s){return bust.test(s.textContent||'');});}
var hideTimer=0;
// Only this page view leaves the frame: the next navigation gets the shell again.
function watchHidden(){
  clearInterval(hideTimer);
  var start=Date.now(),busting=null;
  function check(){
    try{
      var w=frame.contentWindow;
      if(w.location.protocol==='about:'||!hidden(w)){clearInterval(hideTimer);return;}
      if(busting===null)busting=bustsFrames(w.document);
      if(!busting&&Date.now()-start<cfg.hiddenMs)return;
      clearInterval(hideTimer);
      var u=new URL(w.location.href);
      if(u.searchParams.getAll(cfg.rawParam).indexOf(cfg.rawValue)<0)u.searchParams.append(cfg.rawParam,cfg.rawValue);
      location.replace(u.href);
    }catch(e){clearInterval(hideTimer);}
  }
  hideTimer=setInterval(check,100);
  check();
}
// A click or Enter in the framed page may be a target=_top link: tell the next shell load it was the visitor.
var watchedDoc=null;
function markUser(e){if(e.type==='click'||e.key==='Enter'){try{sessionStorage.setItem(cfg.userNavKey,String(Date.now()));}catch(x){}}}
setInterval(function(){
  try{
    var d=frame.contentDocument;
    if(!d||d===watchedDoc||frame.contentWindow.location.protocol==='about:')return;
    watchedDoc=d;
    d.addEventListener('click',markUser,true);
    d.addEventListener('keydown',markUser,true);
  }catch(e){}
},50);
frame.addEventListener('load',function(){hook();sync();watchHidden();});
layout();
frame.src=location.href;
})();`;
