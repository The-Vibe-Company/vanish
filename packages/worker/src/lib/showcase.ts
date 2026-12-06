import type { Context } from 'hono';
import type { Env, Presentation, SiteSettings } from '../types.js';
import { getSiteSettings } from './site-settings.js';
import { DESKTOP_MIN_WIDTH, DEVICE_FRAME_CSS, DEVICE_SPECS, deviceFrameMarkup, type FramedDevice } from './device-frames.js';
import { qrSvg } from './qr.js';

type AppContext = Context<{ Bindings: Env }>;

/** Query parameter that always bypasses the showcase shell. */
export const RAW_PARAM = 'vanish-raw';

/** Longer raw URLs drop their query string in the QR code (keeps it scannable and cheap). */
const MAX_QR_URL_LENGTH = 512;

type Locale = 'en' | 'fr';

const STRINGS: Record<Locale, Record<
  'display' | 'mobile' | 'tablet' | 'desktop' | 'full' | 'exitFull' | 'rotate' | 'phone' | 'scan' | 'frameTitle',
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
    frameTitle: 'Page preview',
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
    frameTitle: 'Aperçu de la page',
  },
};

const PHONE_UA = /iPhone|iPod|Android.+Mobile|Mobile.+Firefox|Windows Phone|IEMobile|BlackBerry|BB10|Opera Mini|webOS/i;
const TABLET_UA = /iPad|Android|Tablet|Silk|Kindle|PlayBook/i;
// Link unfurlers and crawlers read the page itself (title, Open Graph tags).
const PREVIEW_BOT_UA = /bot\b|bot\/|crawler|spider|facebookexternalhit|Slack|Discord|WhatsApp|Telegram|LinkedIn|Embedly|Iframely|SkypeUriPreview|MicrosoftPreview|Teams|vkShare|redditbot|Pinterest|Google-InspectionTool|HeadlessChrome\/.*Lighthouse/i;

/**
 * Presentation hook for `serveSite`. Called once the file is resolved and its
 * response headers are built, before the object body is fetched.
 *
 * - Non-HTML files and sites without a presentation are untouched.
 * - HTML of a presented site gets `Vary: Sec-Fetch-Dest`, so a page cached from
 *   the iframe load is never reused for a later top-level navigation.
 * - Top-level document navigations get the showcase shell, which frames the very
 *   same URL; iframe loads, `?vanish-raw=1`, and real phones/tablets get the page.
 */
export async function serveShowcase(
  c: AppContext,
  siteId: string,
  headers: Headers,
  settings?: Pick<SiteSettings, 'presentation'>,
): Promise<Response | null> {
  if (!isHtmlContentType(headers.get('Content-Type'))) {
    return null;
  }

  const presentation = settings ? settings.presentation : await loadPresentation(c.env, siteId);
  if (presentation === 'none') {
    return null;
  }

  headers.set('Vary', 'Sec-Fetch-Dest');

  const request = c.req.raw;
  const url = new URL(request.url);
  if (url.searchParams.has(RAW_PARAM) || !isDocumentNavigation(request.headers)) {
    return null;
  }
  if (PREVIEW_BOT_UA.test(request.headers.get('User-Agent') || '')) {
    return null;
  }
  if (handheldSkipsShell(request.headers, presentation)) {
    return null;
  }

  return renderShowcase({
    url,
    presentation,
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

export function pickLocale(acceptLanguage: string | null | undefined): Locale {
  if (!acceptLanguage) return 'en';
  const ranked = acceptLanguage
    .split(',')
    .map((part, index) => {
      const [tag, ...params] = part.trim().split(';');
      const qParam = params.map(p => p.trim()).find(p => p.startsWith('q='));
      const q = qParam ? Number(qParam.slice(2)) : 1;
      return { lang: tag.trim().toLowerCase().split('-')[0], q: Number.isFinite(q) ? q : 0, index };
    })
    .filter(entry => entry.q > 0 && (entry.lang === 'fr' || entry.lang === 'en'))
    .sort((a, b) => b.q - a.q || a.index - b.index);
  return ranked[0]?.lang === 'fr' ? 'fr' : 'en';
}

function isHtmlContentType(contentType: string | null): boolean {
  const type = (contentType || '').split(';')[0].trim().toLowerCase();
  return type === 'text/html' || type === 'application/xhtml+xml';
}

async function loadPresentation(env: Env, siteId: string): Promise<Presentation> {
  try {
    return (await getSiteSettings(env.DB, siteId)).presentation;
  } catch {
    // A database without site_settings (unmigrated self-hosted) serves pages as before.
    return 'none';
  }
}

interface ShowcaseInput {
  url: URL;
  presentation: FramedDevice;
  locale: Locale;
  baseHeaders: Headers;
}

export function renderShowcase({ url, presentation, locale, baseHeaders }: ShowcaseInput): Response {
  const t = STRINGS[locale];
  const nonce = randomNonce();
  const rawUrl = qrTargetUrl(url);
  const qrCode = safeQrSvg(rawUrl);
  const address = `${url.host}${url.pathname}${url.search}`;

  const config = {
    mode: presentation,
    raw: RAW_PARAM,
    desktopMin: DESKTOP_MIN_WIDTH,
    specs: DEVICE_SPECS,
  };

  const iframe = `<iframe id="vs-frame" title="${escapeHtml(t.frameTitle)}" allow="fullscreen; clipboard-read; clipboard-write; autoplay; encrypted-media; picture-in-picture; web-share" allowfullscreen></iframe>`;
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
<title>${escapeHtml(url.host)}</title>
<script nonce="${nonce}">(function(){try{if(window.parent!==window&&window.parent.document.documentElement.hasAttribute('data-vanish-showcase')){var u=new URL(location.href);u.searchParams.set(${JSON.stringify(RAW_PARAM)},'1');location.replace(u.href);}}catch(e){}})();</script>
<style nonce="${nonce}">${SHELL_CSS}${DEVICE_FRAME_CSS}</style>
</head>
<body>
<div class="bar" id="vs-bar">
  <div class="seg" role="group" aria-label="${escapeHtml(t.display)}">
    ${modeButton('mobile', t.mobile)}${modeButton('tablet', t.tablet)}${modeButton('desktop', t.desktop)}${modeButton('full', t.full)}
  </div>
  <button type="button" class="tool" id="vs-rotate" aria-pressed="false" title="${escapeHtml(t.rotate)}" aria-label="${escapeHtml(t.rotate)}">${ICONS.rotate}</button>
${qrCode ? `  <span class="sep" aria-hidden="true"></span>
  <button type="button" class="tool tool-qr" id="vs-qr-btn" aria-expanded="false" aria-controls="vs-qr" title="${escapeHtml(t.phone)}">${ICONS.qr}<span class="label">${escapeHtml(t.phone)}</span></button>
` : ''}</div>
${qrCode ? `<div class="qr" id="vs-qr" role="dialog" aria-label="${escapeHtml(t.phone)}" tabindex="-1" hidden>
  <div class="qr-code">${qrCode}</div>
  <p class="qr-text">${escapeHtml(t.scan)}</p>
  <p class="qr-url" id="vs-qr-url">${escapeHtml(rawUrl)}</p>
</div>
` : ''}
<button type="button" class="exit" id="vs-exit" title="${escapeHtml(t.exitFull)}" aria-label="${escapeHtml(t.exitFull)}">${ICONS.exit}</button>
<main class="stage">
${deviceFrameMarkup(iframe, escapeHtml(address), url.protocol === 'https:')}
</main>
<noscript><p class="noscript"><a href="${escapeHtml(rawUrl)}">${escapeHtml(url.toString())}</a></p></noscript>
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

/** Raw URL encoded in the QR code; long visitor query strings are dropped. */
function qrTargetUrl(url: URL): string {
  const full = new URL(url.toString());
  full.hash = '';
  full.searchParams.set(RAW_PARAM, '1');
  if (full.toString().length <= MAX_QR_URL_LENGTH) {
    return full.toString();
  }
  const bare = new URL(url.origin + url.pathname);
  bare.searchParams.set(RAW_PARAM, '1');
  return bare.toString();
}

function safeQrSvg(text: string): string | null {
  try {
    return qrSvg(text, { title: text });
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
.seg-btn[aria-pressed=true],.tool[aria-pressed=true],.tool[aria-expanded=true]{background:var(--chip);color:var(--chip-ink)}
.seg-btn svg,.tool svg{flex:none}
.sep{width:1px;height:18px;margin:0 4px;background:var(--bar-edge)}
#vs-rotate{display:none}
[data-mode=tablet] #vs-rotate{display:inline-flex}
.qr{position:fixed;left:50%;bottom:76px;transform:translateX(-50%);width:248px;padding:18px 18px 14px;border-radius:14px;background:var(--bar);box-shadow:0 0 0 1px var(--bar-edge),0 18px 40px -12px rgba(0,0,0,.35);text-align:center;z-index:11}
.qr[hidden]{display:none}
.qr:focus{outline:none}
.qr-code{width:180px;height:180px;margin:0 auto;padding:6px;border-radius:8px;background:#fff;color:#111}
.qr-code svg{display:block;width:100%;height:100%}
.qr-text{margin:12px 0 6px;color:var(--ink);font-weight:500;line-height:1.4}
.qr-url{margin:0;color:var(--ink-soft);font:400 11px/1.4 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;overflow-wrap:anywhere}
.exit{display:none;position:fixed;right:16px;bottom:16px;z-index:10;width:36px;height:36px;align-items:center;justify-content:center;border-radius:10px;background:var(--bar);color:var(--ink);box-shadow:0 0 0 1px var(--bar-edge),0 6px 20px -8px rgba(0,0,0,.3);opacity:.55;transition:opacity .15s ease-out}
.exit:hover,.exit:focus-visible{opacity:1}
[data-mode=full] .bar,[data-mode=bare] .bar,[data-mode=full] .qr,[data-mode=bare] .qr{display:none}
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
var addr=document.getElementById('vs-address'),qrBtn=document.getElementById('vs-qr-btn'),qr=document.getElementById('vs-qr');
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
  if(mode==='full'||mode==='bare'){if(mode==='bare')setQr(false);return;}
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
function setQr(open){if(!qr)return;qr.hidden=!open;qrBtn.setAttribute('aria-expanded',String(open));if(!open)return;var r=qrBtn.getBoundingClientRect(),half=qr.offsetWidth/2;qr.style.left=Math.min(innerWidth-12-half,Math.max(12+half,r.left+r.width/2))+'px';qr.focus();}
if(qr&&qrBtn){
qrBtn.addEventListener('click',function(){setQr(qr.hidden);});
document.addEventListener('keydown',function(e){if(e.key==='Escape'&&!qr.hidden){setQr(false);qrBtn.focus();}});
document.addEventListener('pointerdown',function(e){if(!qr.hidden&&!qr.contains(e.target)&&!qrBtn.contains(e.target))setQr(false);});
addEventListener('blur',function(){if(document.activeElement===frame&&!qr.hidden)setQr(false);});
}
var pending=0;
addEventListener('resize',function(){if(!pending)pending=requestAnimationFrame(function(){pending=0;layout();});});
function here(){return location.pathname+location.search+location.hash;}
function sync(){
  try{
    var w=frame.contentWindow,loc=w.location;
    if(loc.protocol==='about:'||loc.origin!==location.origin)return;
    var u=new URL(loc.href);
    if(u.searchParams.has(cfg.raw))u.searchParams.delete(cfg.raw);
    var next=u.pathname+u.search+u.hash;
    if(next!==here())history.replaceState(history.state,'',next);
    addr.textContent=location.host+next;
    var title=w.document.title;
    document.title=title||location.host;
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
frame.addEventListener('load',function(){hook();sync();});
layout();
frame.src=location.href;
})();`;
