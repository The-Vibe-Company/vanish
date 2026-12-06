/**
 * Org switcher in the sidebar. Switching calls POST /me/org, which moves the
 * dashboard (web) session to that org, then reloads every list so sites,
 * files, keys, collections and billing all follow the selected org.
 * Keys created outside the browser stay bound to their own org; the switcher
 * says so instead of pretending to switch.
 */

export const orgSwitcherCss = `
.sb-org { display: flex; flex-direction: column; gap: .3rem; padding: 0 .5rem .9rem; margin-bottom: .5rem; border-bottom: 1px solid var(--sidebar-border); }
.sb-org-label { color: var(--muted-foreground); font-size: .75rem; font-weight: 500; }
.sb-org-row { display: flex; gap: .35rem; align-items: center; }
.sb-org select { flex: 1; min-width: 0; min-height: 34px; padding: .3rem .5rem; border: 1px solid var(--input); border-radius: var(--radius-sm); background: var(--card); color: var(--foreground); font-weight: 500; box-shadow: var(--shadow-sm); }
.sb-org select:disabled { opacity: .6; }
.sb-org-static { font-weight: 500; color: var(--foreground); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
@media (max-width: 760px) {
  .sb-org { flex-direction: row; align-items: center; padding: 0 0 .5rem; margin-bottom: .4rem; }
  .sb-org-label { display: none; }
  .sb-org-row { flex: 1; min-width: 0; }
  .sb-org select { min-height: 40px; }
}
`;

export const orgSwitcherScript = String.raw`
  dx.switchingOrg = false;
  function dxOrgName(o) {
    if (!o) return '';
    if (o.personal) return 'Personal' + (state.me && state.me.username ? ' · @' + state.me.username : '');
    return o.name || o.slug;
  }
  // Mounted by renderSidebar() under the logo.
  function renderOrgSwitcher() {
    var me = state.me;
    var current = dxCurrentOrg();
    var orgs = me.orgs || [];
    if (!current) return '';
    if (me.key_kind === 'service' || orgs.length === 0) {
      return '<div class="sb-org"><span class="sb-org-label">Organization</span><div class="sb-org-static" title="' + attr(dxOrgName(current)) + '">' + escapeHtml(dxOrgName(current)) + '</div></div>';
    }
    var options = orgs.map(function(o) {
      return '<option value="' + attr(o.slug) + '"' + (o.slug === current.slug ? ' selected' : '') + '>' + escapeHtml(dxOrgName(o)) + (isPaidPlan(o.plan) ? ' (' + escapeHtml(planLabel(o.plan)) + ')' : '') + '</option>';
    }).join('');
    return '<div class="sb-org">' +
      '<label class="sb-org-label" for="dx-org-select">Organization</label>' +
      '<div class="sb-org-row">' +
        '<select id="dx-org-select" data-dx-change="org-switch" aria-label="Switch organization"' + (dx.switchingOrg ? ' disabled aria-busy="true"' : '') + '>' + options + '</select>' +
      '</div>' +
    '</div>';
  }
  function dxResetOrgCaches() {
    dx.sites = {};
    dx.collections = null;
    dx.org = null;
    state.sitesOpen = {};
    state.revealKey = null;
  }
  dxOnChange('org-switch', function(el) {
    var slug = el.value;
    var current = dxCurrentOrg();
    if (!slug || (current && current.slug === slug) || dx.switchingOrg) return;
    dx.switchingOrg = true;
    el.disabled = true;
    apiFetch('/me/org', dxJsonOpts('POST', { org: slug })).then(function(r) {
      if (!r || r.error) {
        dx.switchingOrg = false;
        toast('error: ' + dxErr(r, 'could not switch organization'));
        render();
        return;
      }
      dxResetOrgCaches();
      return fetchAll().then(function() {
        dx.switchingOrg = false;
        var now = dxCurrentOrg();
        if (now && now.slug !== slug) {
          toast('This API key stays on ' + dxOrgName(now) + '. Sign in with GitHub to switch.');
        } else {
          toast('switched to ' + dxOrgName(now));
        }
        render();
        dxFocus('#dx-org-select');
      });
    }).catch(function(e) {
      dx.switchingOrg = false;
      if (!dxIsUnauthorized(e)) { toast('network error'); render(); }
    });
  });
`;
