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
/* Modules: Half-life tokens only (see ../../lib/half-life.ts). Paper and ink,
   1px rules, no drop shadows, serif for headings and big numbers. Vermilion
   (--signal*) stays reserved for time and expiry; errors use --danger. */
.dx-section { margin-top: 1.25rem; padding-top: 1.25rem; border-top: 1px solid var(--rule); }
.dx-section:first-child { margin-top: 0; }
.dx-section-head { display: flex; align-items: baseline; justify-content: space-between; gap: .4rem .9rem; margin-bottom: .85rem; flex-wrap: wrap; }
.dx-section-head h3 { font-family: var(--serif); font-size: 1.5rem; font-weight: 400; letter-spacing: -.01em; line-height: 1.1; color: var(--ink); }
.dx-section-sub { color: var(--ink-2); font-size: .78rem; }
.dx-note { color: var(--ink-2); font-size: .8rem; line-height: 1.55; }
.dx-note code, .dx-inline-empty code { background: var(--paper-2); padding: .05rem .4rem; border-radius: 5px; color: var(--ink); overflow-wrap: anywhere; }
.dx-inline-empty { padding: 1rem 1.1rem; border: 1px dashed var(--rule-2); border-radius: var(--radius-sm); color: var(--ink-2); font-size: .82rem; line-height: 1.55; background: transparent; }
.dx-inline-error { display: flex; align-items: center; justify-content: space-between; gap: .75rem; flex-wrap: wrap; padding: .7rem .9rem; border: 1px solid var(--danger-rule); background: var(--danger-soft); border-radius: var(--radius-sm); color: var(--danger); font-size: .82rem; }
.dx-loading { color: var(--ink-2); font-size: .82rem; padding: .4rem 0; }
.dx-seg { display: inline-flex; gap: .15rem; padding: .25rem; background: var(--paper-2); border-radius: 999px; flex-wrap: wrap; }
.dx-seg button { min-height: 32px; padding: .3rem .85rem; border-radius: 999px; font-size: .82rem; font-weight: 500; color: var(--ink-2); text-transform: capitalize; transition: color .2s var(--arrive), background .2s var(--arrive), box-shadow .2s var(--arrive); }
.dx-seg button:hover:not(:disabled) { color: var(--ink); }
.dx-seg button[aria-pressed="true"] { background: var(--card); color: var(--ink); box-shadow: inset 0 0 0 1px var(--rule), 0 1px 2px rgba(40, 30, 15, .06); }
.dx-seg button:disabled { cursor: not-allowed; opacity: .6; }
.dx-table { border: 1px solid var(--rule); border-radius: var(--radius); background: var(--card); overflow: hidden; }
.dx-row { display: grid; gap: .75rem; align-items: center; padding: .65rem 1rem; border-bottom: 1px solid var(--rule); font-size: .85rem; min-width: 0; }
.dx-row:last-child { border-bottom: 0; }
.dx-row > * { min-width: 0; }
.dx-row.revoked { opacity: .55; }
.dx-row-head { color: var(--ink-2); font-size: .78rem; font-weight: 500; border-bottom-color: var(--rule-2); }
.dx-ellipsis { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dx-form { display: flex; gap: .5rem; align-items: flex-end; flex-wrap: wrap; }
.dx-field { display: flex; flex-direction: column; gap: .35rem; min-width: 0; flex: 1 1 160px; }
.dx-field > span { color: var(--ink-2); font-size: .8rem; font-weight: 500; }
.dx-field input, .dx-field select {
  min-height: 36px; padding: .45rem .75rem; border: 1px solid var(--rule-2); border-radius: var(--radius-sm);
  background: var(--card); color: var(--ink); width: 100%; min-width: 0;
  transition: border-color .2s var(--arrive), box-shadow .2s var(--arrive);
}
.dx-field input::placeholder { color: var(--ink-3); }
.dx-select { min-height: 32px; padding: 0 .8rem; border: 1px solid var(--rule-2); border-radius: 999px; background: var(--card); color: var(--ink); font-size: .82rem; max-width: 100%; }
.dx-field input:focus-visible, .dx-field select:focus-visible, .dx-select:focus-visible { outline: none; border-color: var(--ink); box-shadow: var(--ring); }
.dx-field input:disabled, .dx-field select:disabled, .dx-select:disabled { opacity: .6; cursor: not-allowed; }
.dx-secret { display: flex; align-items: center; gap: .55rem; flex-wrap: wrap; padding: 1.1rem 1.25rem; margin-bottom: 1.25rem; background: var(--card); border: 1px solid var(--ink); border-radius: var(--radius); animation: revealIn .35s var(--arrive); }
.dx-secret code { flex: 1 1 260px; min-width: 0; word-break: break-all; font-size: .85rem; background: var(--ink); color: var(--night-text); border-radius: var(--radius-sm); padding: .65rem .9rem; }
.dx-secret-label { width: 100%; font-size: .9rem; font-weight: 600; color: var(--ink); margin-bottom: .25rem; }
@media (max-width: 760px) {
  .dx-form .btn { min-height: 44px; }
  .dx-seg button { min-height: 40px; }
  .dx-select { min-height: 40px; }
}
`;

export const sharedScript = String.raw`
  // — Dashboard modules (routes/dashboard/*) —
  var DX_ACTIONS = {};
  var DX_CHANGES = {};
  var DX_FORMS = {};
  var dx = { sites: {}, collections: null, org: null };
  var DX_AFTER_RENDER = [];
  // Runs after render() and rerenderMain() have updated the DOM.
  function dxAfterRender(fn) { DX_AFTER_RENDER.push(fn); }
  function dxRunAfterRender() { (DX_AFTER_RENDER || []).forEach(function(fn) { fn(); }); }
  function dxOn(name, fn) { DX_ACTIONS[name] = fn; }
  function dxOnChange(name, fn) { DX_CHANGES[name] = fn; }
  function dxOnForm(name, fn) { DX_FORMS[name] = fn; }
  function dxErr(r, fallback) { return (r && r.error) || fallback; }
  function dxNetworkError() { return 'Network error. Check your connection and try again.'; }
  function dxJsonOpts(method, body) {
    return { method: method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) };
  }
  function dxIsUnauthorized(e) { return String(e && e.message || e).indexOf('unauthorized') !== -1; }
  // Plain text only: every part is escaped. An optional command renders as <code>.
  function dxEmpty(text, command, after) {
    return '<div class="dx-inline-empty">' + escapeHtml(text) +
      (command ? ' <code>' + escapeHtml(command) + '</code>' : '') +
      (after ? ' ' + escapeHtml(after) : '') + '</div>';
  }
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
