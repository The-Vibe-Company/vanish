import { DEVICE_SPECS } from '../../lib/device-frames.js';

/**
 * Presentation: none / mobile / tablet / desktop, saved with
 * PATCH /sites/:id/settings, plus a live preview of the published page inside
 * the chosen device frame. The preview loads `?frame=0` (the page itself, not
 * the showcase shell, and never counted as a visit) in a sandbox without
 * same-origin rights, then scales the device to fit the drawer.
 */

const PREVIEW_SPECS = {
  none: { width: 1280, height: 800 },
  mobile: DEVICE_SPECS.mobile,
  tablet: DEVICE_SPECS.tablet,
  desktop: DEVICE_SPECS.desktop,
};

export const presentationCss = `
.dx-pres { display: grid; grid-template-columns: minmax(0, 16rem) minmax(0, 1fr); gap: 1.4rem; align-items: start; }
.dx-pres-controls { display: flex; flex-direction: column; gap: .75rem; min-width: 0; }
.dx-pres-controls .dx-seg { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); }
.dx-pres-controls .dx-seg button { padding: .3rem .3rem; }
.dx-pv-stage { position: relative; height: 340px; border-radius: var(--radius-sm); background: var(--paper-2); border: 1px solid var(--rule); overflow: hidden; }
.dx-pv-device { position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%) scale(var(--dx-s, .3)); transform-origin: 50% 50%; background: var(--night); }
.dx-pv-screen { position: relative; overflow: hidden; background: #fff; }
.dx-pv-screen iframe { display: block; width: 100%; height: 100%; border: 0; background: #fff; pointer-events: none; }
.dx-pv-device[data-device="mobile"] { padding: 13px; border-radius: 60px; box-shadow: inset 0 0 0 1.5px var(--night-3), 0 12px 28px -10px rgba(60, 40, 20, .35); }
.dx-pv-device[data-device="mobile"] .dx-pv-screen { border-radius: 47px; }
.dx-pv-device[data-device="tablet"] { padding: 22px; border-radius: 44px; box-shadow: inset 0 0 0 1.5px var(--night-3), 0 12px 28px -10px rgba(60, 40, 20, .35); }
.dx-pv-device[data-device="tablet"] .dx-pv-screen { border-radius: 22px; }
.dx-pv-device[data-device="desktop"] { border-radius: 12px; overflow: hidden; background: var(--card); box-shadow: 0 0 0 1px var(--rule-2), 0 12px 28px -10px rgba(60, 40, 20, .3); }
.dx-pv-device[data-device="none"] { background: #fff; box-shadow: 0 0 0 1px var(--rule-2); }
.dx-pv-winbar { display: none; }
.dx-pv-device[data-device="desktop"] .dx-pv-winbar { display: flex; align-items: center; gap: 12px; height: 44px; padding: 0 16px; border-bottom: 1px solid var(--rule); }
.dx-pv-winbar i { width: 12px; height: 12px; border-radius: 50%; background: var(--rule-2); }
.dx-pv-address { flex: 1; max-width: 560px; margin: 0 auto; height: 28px; border-radius: 999px; background: var(--paper-2); color: var(--ink-2); font: 13px var(--mono); display: flex; align-items: center; justify-content: center; overflow: hidden; white-space: nowrap; padding: 0 14px; }
.dx-pv-caption { position: absolute; left: .6rem; bottom: .55rem; font: .72rem var(--mono); color: var(--ink-2); background: var(--card); border: 1px solid var(--rule); border-radius: 999px; padding: .15rem .55rem; }
@media (max-width: 980px) { .dx-pres { grid-template-columns: minmax(0, 1fr); } .dx-pv-stage { height: 300px; } }
`;

export const presentationScript = String.raw`
  var DX_PREVIEW_SPECS = ` + JSON.stringify(PREVIEW_SPECS) + String.raw`;
  var DX_PRESENTATIONS = [
    { id: 'none', label: 'None', hint: 'Visitors open the page directly.' },
    { id: 'mobile', label: 'Mobile', hint: 'Desktop visitors see the page inside a phone.' },
    { id: 'tablet', label: 'Tablet', hint: 'Desktop visitors see the page inside a tablet.' },
    { id: 'desktop', label: 'Desktop', hint: 'Visitors see the page inside a browser window.' }
  ];
  function dxPreviewUrl(url) {
    if (!url) return '';
    return url + (url.indexOf('?') === -1 ? '?' : '&') + 'frame=0';
  }
  function renderPresentationSection(s, entry) {
    var current = (s.settings && s.settings.presentation) || 'none';
    var tierLimits = TIER_LIMITS[state.me.tier] || TIER_LIMITS.free;
    var available = Boolean(tierLimits.presentation);
    var pending = entry.presentationPending;
    var hint = (DX_PRESENTATIONS.find(function(p) { return p.id === (pending || current); }) || DX_PRESENTATIONS[0]).hint;
    var buttons = DX_PRESENTATIONS.map(function(p) {
      var pressed = (pending || current) === p.id;
      return '<button type="button" data-dx="site-presentation" data-id="' + attr(s.id) + '" data-presentation="' + p.id + '"' +
        ' aria-pressed="' + (pressed ? 'true' : 'false') + '"' + (!available || pending ? ' disabled' : '') + '>' + p.label + '</button>';
    }).join('');
    var device = pending || current;
    var spec = DX_PREVIEW_SPECS[device] || DX_PREVIEW_SPECS.none;
    var preview =
      '<div class="dx-pv-stage" data-dx-preview data-key="preview-' + attr(s.id) + '">' +
        '<div class="dx-pv-device" data-device="' + attr(device) + '" data-w="' + spec.width + '" data-h="' + spec.height + '">' +
          '<div class="dx-pv-winbar" aria-hidden="true"><span style="display:flex;gap:8px"><i></i><i></i><i></i></span><span class="dx-pv-address">' + escapeHtml(String(s.url || '').replace(/^https?:\/\//, '')) + '</span></div>' +
          '<div class="dx-pv-screen" style="width:' + spec.width + 'px;height:' + spec.height + 'px">' +
            '<iframe data-dx-preview-site="' + attr(s.id) + '" src="' + attr(dxPreviewUrl(s.url)) + '" title="Preview of ' + attr(s.slug || s.name || s.id) + '" loading="lazy" tabindex="-1" sandbox="allow-scripts" referrerpolicy="no-referrer"></iframe>' +
          '</div>' +
        '</div>' +
        '<span class="dx-pv-caption">' + escapeHtml(device === 'none' ? 'No frame' : device + ' · ' + spec.width + '×' + spec.height) + '</span>' +
      '</div>';
    return '<div class="dx-section-head"><h3>Presentation</h3><span class="dx-section-sub">how visitors on a computer see this site</span></div>' +
      '<div class="dx-pres">' +
        '<div class="dx-pres-controls">' +
          '<div class="dx-seg" role="group" aria-label="Presentation">' + buttons + '</div>' +
          '<div class="dx-note" aria-live="polite">' + (pending ? 'Saving…' : escapeHtml(hint)) + '</div>' +
          (!available ? '<div class="dx-note">Presentation needs a signed-in plan.</div>' : '') +
          (entry.presentationError ? dxErrorBox(entry.presentationError) : '') +
          '<div class="dx-note">CLI: <code>vanish sites present ' + escapeHtml(s.slug || s.id) + ' ' + escapeHtml(pending || current) + '</code></div>' +
        '</div>' +
        preview +
      '</div>';
  }
  function dxFitPreviews() {
    document.querySelectorAll('[data-dx-preview]').forEach(function(stage) {
      var device = stage.querySelector('.dx-pv-device');
      if (!device || !stage.clientWidth) return;
      var w = device.offsetWidth, h = device.offsetHeight;
      if (!w || !h) return;
      var scale = Math.min((stage.clientWidth - 32) / w, (stage.clientHeight - 40) / h, 1);
      device.style.setProperty('--dx-s', String(Math.max(.05, scale)));
    });
  }
  // rerenderMain() patches the stage in place and may drop the inline scale.
  dxAfterRender(dxFitPreviews);
  new MutationObserver(function() { dxFitPreviews(); }).observe(rootEl, { childList: true, subtree: true });
  // Reload one site's preview on purpose (its files changed), and only then.
  function dxReloadPreview(id) {
    var frame = document.querySelector('iframe[data-dx-preview-site="' + id + '"]');
    if (frame) frame.src = frame.getAttribute('src');
  }
  window.addEventListener('resize', dxFitPreviews);

  dxOn('site-presentation', function(el) {
    var id = el.getAttribute('data-id');
    var next = el.getAttribute('data-presentation');
    var site = dxFindSite(id);
    var entry = dxSite(id);
    if (!site || entry.presentationPending) return;
    if (((site.settings && site.settings.presentation) || 'none') === next) return;
    entry.presentationPending = next;
    entry.presentationError = '';
    rerenderMain();
    apiFetch('/sites/' + encodeURIComponent(id) + '/settings', dxJsonOpts('PATCH', { presentation: next })).then(function(r) {
      entry.presentationPending = '';
      if (r && !r.error && r.settings) {
        site.settings = r.settings;
        toast('presentation: ' + next);
      } else {
        entry.presentationError = dxErr(r, 'Unable to change the presentation.');
      }
      rerenderMain();
      dxFocus('[data-dx="site-presentation"][data-id="' + id + '"][aria-pressed="true"]');
    }, function(e) {
      entry.presentationPending = '';
      if (!dxIsUnauthorized(e)) entry.presentationError = dxNetworkError();
      rerenderMain();
    });
  });
`;
