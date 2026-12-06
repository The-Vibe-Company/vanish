/**
 * Shared client plumbing for the dashboard modules in this folder.
 *
 * Every module exports a CSS string and a client script string. The scripts
 * run inside the dashboard IIFE (see `../dashboard.ts`), so they can use its
 * `state`, `apiFetch`, `escapeHtml`, `attr`, `toast`, `openConfirm`,
 * `rerenderMain` and formatting helpers. Client code is ES5 to match the host
 * page and never uses template literals, so `${` never reaches the browser.
 *
 * Module actions use `data-dx="<name>"` (clicks), `data-dx-change="<name>"`
 * (select/radio changes) and `data-dx-form="<name>"` (form submits) so they
 * never collide with the host page's `data-action` dispatcher.
 */

export const sharedCss = `
.dx-section { margin-top: 1rem; padding-top: 1rem; border-top: 1px solid var(--border); }
.dx-section:first-child { margin-top: 0; }
.dx-section-head { display: flex; align-items: baseline; justify-content: space-between; gap: .75rem; margin-bottom: .7rem; flex-wrap: wrap; }
.dx-section-head h3 { font-size: .9rem; font-weight: 600; color: var(--foreground); letter-spacing: -.005em; }
.dx-section-sub { color: var(--muted-foreground); font-size: .78rem; }
.dx-note { color: var(--muted-foreground); font-size: .8rem; line-height: 1.5; }
.dx-note code { background: var(--muted-2); padding: .05rem .35rem; border-radius: 4px; color: var(--foreground); }
.dx-inline-empty { padding: .9rem 1rem; border: 1px dashed var(--border-2); border-radius: var(--radius-sm); color: var(--muted-foreground); font-size: .82rem; background: var(--card); }
.dx-inline-error { display: flex; align-items: center; justify-content: space-between; gap: .75rem; flex-wrap: wrap; padding: .7rem .9rem; border: 1px solid #fecaca; background: #fef2f2; border-radius: var(--radius-sm); color: var(--destructive-text); font-size: .82rem; }
.dx-loading { color: var(--muted-foreground); font-size: .82rem; padding: .4rem 0; }
.dx-seg { display: inline-flex; gap: .15rem; padding: .2rem; background: var(--muted); border-radius: var(--radius-sm); flex-wrap: wrap; }
.dx-seg button { min-height: 30px; padding: .25rem .7rem; border-radius: 4px; font-size: .8rem; font-weight: 500; color: var(--muted-foreground); text-transform: capitalize; }
.dx-seg button:hover:not(:disabled) { color: var(--foreground); }
.dx-seg button[aria-pressed="true"] { background: var(--card); color: var(--foreground); box-shadow: var(--shadow-sm); }
.dx-seg button:disabled { cursor: not-allowed; opacity: .6; }
.dx-table { border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--card); overflow: hidden; }
.dx-row { display: grid; gap: .75rem; align-items: center; padding: .55rem .8rem; border-bottom: 1px solid var(--border); font-size: .82rem; min-width: 0; }
.dx-row:last-child { border-bottom: 0; }
.dx-row > * { min-width: 0; }
.dx-row-head { background: var(--muted); color: var(--muted-foreground); font-size: .75rem; font-weight: 500; }
.dx-ellipsis { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dx-form { display: flex; gap: .5rem; align-items: flex-end; flex-wrap: wrap; }
.dx-field { display: flex; flex-direction: column; gap: .3rem; min-width: 0; flex: 1 1 160px; }
.dx-field > span { color: var(--muted-foreground); font-size: .78rem; font-weight: 500; }
.dx-field input, .dx-field select, .dx-select {
  min-height: 36px; padding: .4rem .6rem; border: 1px solid var(--input); border-radius: var(--radius-sm);
  background: var(--card); color: var(--foreground); width: 100%; min-width: 0; box-shadow: var(--shadow-sm);
}
.dx-field input:focus-visible, .dx-field select:focus-visible, .dx-select:focus-visible { outline: none; border-color: var(--ring); box-shadow: 0 0 0 3px rgba(24, 24, 27, .12); }
.dx-secret { display: flex; align-items: center; gap: .5rem; flex-wrap: wrap; padding: .8rem 1rem; margin-bottom: 1rem; background: #fffbeb; border: 1px solid #fde68a; border-radius: var(--radius); }
.dx-secret code { flex: 1 1 260px; min-width: 0; word-break: break-all; font-size: .8rem; background: var(--card); border: 1px solid var(--border); border-radius: var(--radius-sm); padding: .45rem .6rem; }
.dx-secret-label { width: 100%; font-size: .8rem; font-weight: 600; color: var(--foreground); }
@media (max-width: 760px) {
  .dx-form .btn { min-height: 44px; }
  .dx-seg button { min-height: 40px; }
}
`;

export const sharedScript = String.raw`
  // — Dashboard modules (routes/dashboard/*) —
  var DX_ACTIONS = {};
  var DX_CHANGES = {};
  var DX_FORMS = {};
  var dx = { sites: {}, collections: null, org: null };
  function dxOn(name, fn) { DX_ACTIONS[name] = fn; }
  function dxOnChange(name, fn) { DX_CHANGES[name] = fn; }
  function dxOnForm(name, fn) { DX_FORMS[name] = fn; }
  function dxErr(r, fallback) { return (r && r.error) || fallback; }
  function dxNetworkError() { return 'Network error. Check your connection and try again.'; }
  function dxJsonOpts(method, body) {
    return { method: method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) };
  }
  function dxIsUnauthorized(e) { return String(e && e.message || e).indexOf('unauthorized') !== -1; }
  function dxEmpty(text) { return '<div class="dx-inline-empty">' + text + '</div>'; }
  function dxErrorBox(message, retryAction, retryAttrs) {
    return '<div class="dx-inline-error" role="alert"><span>' + escapeHtml(message) + '</span>' +
      (retryAction ? '<button class="btn ghost btn-xs" data-dx="' + attr(retryAction) + '"' + (retryAttrs || '') + '>Retry</button>' : '') +
    '</div>';
  }
  function dxDay(offset) {
    var d = new Date(Date.now() - offset * 86400000);
    return d.toISOString().slice(0, 10);
  }
  function dxCurrentOrg() {
    var me = state.me || {};
    var slug = me.org && me.org.slug;
    var match = (me.orgs || []).find(function(o) { return o.slug === slug; });
    return match || me.org || null;
  }
  function dxCurrentRole() {
    var org = dxCurrentOrg();
    return (org && org.role) || null;
  }
  function dxCanManageOrg() {
    var role = dxCurrentRole();
    return role === 'owner' || role === 'admin';
  }
  // Keeps focus where the user was after a rerender.
  function dxFocus(selector) {
    var node = document.querySelector(selector);
    if (node && node.focus) node.focus();
  }

  document.addEventListener('click', function(e) {
    var el = e.target && e.target.closest ? e.target.closest('[data-dx]') : null;
    if (!el || el.disabled) return;
    var fn = DX_ACTIONS[el.getAttribute('data-dx')];
    if (!fn) return;
    e.preventDefault();
    fn(el, e);
  });
  document.addEventListener('change', function(e) {
    var el = e.target;
    var name = el && el.getAttribute && el.getAttribute('data-dx-change');
    if (name && DX_CHANGES[name]) DX_CHANGES[name](el, e);
  });
  document.addEventListener('submit', function(e) {
    var form = e.target;
    var name = form && form.getAttribute && form.getAttribute('data-dx-form');
    if (!name || !DX_FORMS[name]) return;
    e.preventDefault();
    DX_FORMS[name](form, e);
  });
`;
