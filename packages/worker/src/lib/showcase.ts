import type { Context } from 'hono';
import type { Env, Presentation } from '../types.js';
import { DESKTOP_MIN_WIDTH, DEVICE_FRAME_CSS, DEVICE_SPECS, deviceFrameMarkup, type FramedDevice } from './device-frames.js';
import { FRAME_SWITCH_VALUES, RAW_PARAM, RAW_VALUE, isFramedPresentation, requestedFrame, withoutFrameParams } from './showcase-params.js';
import { isAutomatedAgent } from './visits.js';
import { pickLocale, type Locale } from './locale.js';

export { pickLocale };

type AppContext = Context<{ Bindings: Env }>;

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

const STRINGS: Record<Locale, Record<'frameTitle' | 'openPage', string>> = {
  en: {
    frameTitle: 'Page preview',
    openPage: 'Open the page',
  },
  fr: {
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
 * - The frame is strictly opt-in: the site's stored presentation, or the link's
 *   `?frame=mobile|tablet|desktop` (which wins over the stored setting). A site
 *   without either, `?frame=0` and non-HTML files are untouched.
 * - HTML that may be framed gets `Vary: Sec-Fetch-Dest`, so a page cached from
 *   the iframe load is never reused for a later top-level navigation.
 * - Top-level document navigations get the showcase shell, which frames the very
 *   same URL (without our `frame` switch); iframe loads, bots and link previews,
 *   and real phones/tablets get the page.
 * - A framed page that hides itself (anti-clickjacking `body{display:none}`
 *   until `self === top`) is shown with `?frame=0` for that page view: at once
 *   when an inline frame-busting script is found, else after
 *   HIDDEN_PAGE_FALLBACK_MS still hidden.
 */
export async function serveShowcase(
  c: AppContext,
  presentation: Presentation | string | null | undefined,
  headers: Headers,
  options: { linkFrames?: boolean } = {},
): Promise<Response | null> {
  if (!isHtmlContentType(headers.get('Content-Type'))) {
    return null;
  }
  const request = c.req.raw;
  const url = new URL(request.url);
  const asked = requestedFrame(url);
  // A keyless site cannot store a presentation, so a link cannot give it one either.
  const requested = options.linkFrames === false && asked !== 'raw' ? null : asked;
  const stored = isFramedPresentation(presentation) ? presentation as FramedDevice : null;
  if (stored || (requested && requested !== 'raw')) {
    headers.set('Vary', 'Sec-Fetch-Dest');
  }
  const device = requested === 'raw' ? null : requested ?? stored;
  if (!device || !isDocumentNavigation(request.headers)) {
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
    fromLink: requested === device,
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
  /** The device came from the link's `?frame=<device>`: the address bar keeps it while the visitor browses. */
  fromLink?: boolean;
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

export function renderShowcase({ url, presentation, fromLink = false, locale, baseHeaders }: ShowcaseInput): Response {
  const t = STRINGS[locale];
  const nonce = randomNonce();
  const cleanUrl = withoutFrameParams(url);
  // Relative, so no platform host is printed in the markup.
  const rawHref = `${cleanUrl.pathname}${cleanUrl.search ? `${cleanUrl.search}&` : '?'}${RAW_PARAM}=${RAW_VALUE}`;
  // The desktop frame's address field reads like a real browser: host + path.
  const address = `${cleanUrl.host}${cleanUrl.pathname}${cleanUrl.search}`;

  const config = {
    mode: presentation,
    linkMode: fromLink ? presentation : null,
    rawParam: RAW_PARAM,
    rawValue: RAW_VALUE,
    hiddenMs: HIDDEN_PAGE_FALLBACK_MS,
    bustPattern: FRAME_BUST_PATTERN.source,
    userNavKey: USER_NAV_KEY,
    desktopMin: DESKTOP_MIN_WIDTH,
    specs: DEVICE_SPECS,
  };

  const iframe = `<iframe id="vs-frame" title="${escapeHtml(t.frameTitle)}" sandbox="${SHOWCASE_IFRAME_SANDBOX}" allow="fullscreen; clipboard-read; clipboard-write; autoplay; encrypted-media; picture-in-picture; web-share" allowfullscreen></iframe>`;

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

/**
 * Client twin of `withoutFrameParams`, shared by both inline scripts: removes
 * our `frame` switches so they never reach the framed page (the page's own
 * `frame` values and other parameters are kept as-is).
 */
const STRIP_SCRIPT = `var P=${JSON.stringify(RAW_PARAM)},SW=${JSON.stringify(FRAME_SWITCH_VALUES)};
function dec(s){try{return decodeURIComponent(s.replace(/\\+/g,' '));}catch(e){return null;}}
function strip(u){var parts=u.search.slice(1).split('&').filter(Boolean),kept=parts.filter(function(s){var i=s.indexOf('=');return !(i>=0&&dec(s.slice(0,i))===P&&SW.indexOf(dec(s.slice(i+1)))>=0);});if(kept.length!==parts.length)u.search=kept.length?'?'+kept.join('&'):'';return u;}
function add(u,v){u.search=(u.search.length>1?u.search+'&':'?')+P+'='+v;return u;}`;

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
  return `(function(){
${STRIP_SCRIPT}
function raw(){location.replace(add(strip(new URL(location.href)),${JSON.stringify(RAW_VALUE)}).href);}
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

const SHELL_CSS = `
:root{
  --bg-a:oklch(96.5% .004 85);--bg-b:oklch(91.5% .006 85);--ink:oklch(27% .006 85);
  --hw-body:#0b0b0c;--hw-rim:#4a4a4f;--hw-edge:rgba(0,0,0,.55);--hw-key-a:#2e2e32;--hw-key-b:#151517;
  --screen-bg:#fff;
  --win-bar:oklch(96% .003 85);--win-edge:oklch(20% .01 85 / .12);--win-dot:oklch(83% .004 85);--win-field:oklch(100% 0 0);--win-text:oklch(42% .006 85);
  --device-shadow:0 1px 2px rgba(20,18,12,.10),0 12px 28px -10px rgba(20,18,12,.28),0 44px 90px -28px rgba(20,18,12,.38);
}
@media (prefers-color-scheme:dark){:root{
  --bg-a:oklch(22% .004 85);--bg-b:oklch(14.5% .003 85);--ink:oklch(93% .004 85);
  --hw-rim:#55555b;--hw-edge:rgba(255,255,255,.16);
  --win-bar:oklch(27% .004 85);--win-edge:oklch(100% 0 0 / .1);--win-dot:oklch(42% .004 85);--win-field:oklch(20% .004 85);--win-text:oklch(78% .005 85);
  --device-shadow:0 1px 2px rgba(0,0,0,.5),0 14px 30px -10px rgba(0,0,0,.6),0 48px 100px -28px rgba(0,0,0,.75);
}}
*,*::before,*::after{box-sizing:border-box}
html,body{margin:0;height:100%;overflow:hidden}
body{background:radial-gradient(120% 90% at 50% 40%,var(--bg-a) 0,var(--bg-b) 100%) fixed;color:var(--ink);font:500 13px/1.2 system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;-webkit-font-smoothing:antialiased}
.stage{position:fixed;inset:0}
[data-mode=bare] .bezel{background:none}
.noscript{position:fixed;left:0;right:0;top:12px;text-align:center}
.noscript a{color:inherit}
`;

// Runs once at the end of <body>, before first paint, so the frame never jumps.
// No controls: the shell shows only the device with the page, on a neutral background.
const SHELL_SCRIPT = `(function(){
var cfg=JSON.parse(document.getElementById('vs-config').textContent);
var root=document.documentElement,dev=document.getElementById('vs-device'),frame=document.getElementById('vs-frame');
var addr=document.getElementById('vs-address');
var MARGIN=32,mode=cfg.mode,defaultTitle=frame.title;
function tooSmall(){
  var w=innerWidth,h=innerHeight,shortSide=Math.min(w,h);
  if(shortSide<=500)return true;
  if(mode==='mobile')return false;
  var touch=matchMedia('(hover: none) and (pointer: coarse)').matches;
  if(touch&&shortSide<=1100)return true;
  return mode==='tablet'&&w<=cfg.specs.tablet.width;
}
function layout(){
  var shown=tooSmall()?'bare':mode;
  root.setAttribute('data-mode',shown);
  if(shown==='bare')return;
  var availW=Math.max(1,innerWidth-MARGIN*2),availH=Math.max(1,innerHeight-MARGIN*2),w,h,s=cfg.specs[shown];
  if(shown==='desktop'){w=availW>=s.width?s.width:cfg.desktopMin;h=Math.round(w*s.height/s.width);}
  else{w=s.width;h=s.height;}
  dev.style.setProperty('--sw',w+'px');dev.style.setProperty('--sh',h+'px');
  var scale=Math.min(1,availW/dev.offsetWidth,availH/dev.offsetHeight);
  dev.style.setProperty('--vs-s',String(Math.max(.1,scale)));
  dev.style.setProperty('--vs-cy',(MARGIN+availH/2)+'px');
}
var pending=0;
addEventListener('resize',function(){if(!pending)pending=requestAnimationFrame(function(){pending=0;layout();});});
// Our frame switches never reach the framed page, so the page's own query string is untouched.
${STRIP_SCRIPT}
function here(){return location.pathname+location.search+location.hash;}
function sync(){
  try{
    var w=frame.contentWindow,loc=w.location;
    if(loc.protocol==='about:'||loc.origin!==location.origin)return;
    var u=strip(new URL(loc.href));
    addr.textContent=location.host+u.pathname+u.search;
    // A frame asked for by the link stays in the address bar while the visitor browses.
    if(cfg.linkMode)add(u,cfg.linkMode);
    var next=u.pathname+u.search+u.hash;
    if(next!==here())history.replaceState(history.state,'',next);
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
      location.replace(add(strip(new URL(w.location.href)),cfg.rawValue).href);
    }catch(e){clearInterval(hideTimer);}
  }
  hideTimer=setInterval(check,100);
  check();
}
// A click or Enter in the framed page may be a target=_top link: tell the next shell load it was the visitor.
var watchedDoc=null;
function markUser(e){
  if(e.type!=='click'&&e.key!=='Enter')return;
  try{sessionStorage.setItem(cfg.userNavKey,String(Date.now()));}catch(x){}
  // A frame asked for by the link also follows a same-site target=_top link (unless it names its own frame switch).
  if(e.type!=='click'||!cfg.linkMode)return;
  try{
    var a=e.target&&e.target.closest&&e.target.closest('a[href]');
    if(!a||!/^_(top|parent)$/i.test(a.target||''))return;
    var u=new URL(a.href,location.href);
    if(u.origin!==location.origin||strip(new URL(u.href)).href!==u.href)return;
    a.href=add(u,cfg.linkMode).href;
  }catch(x){}
}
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
frame.src=strip(new URL(location.href)).href;
})();`;
