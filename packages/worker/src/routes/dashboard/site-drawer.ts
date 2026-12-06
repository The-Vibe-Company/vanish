/**
 * Site drawer: the sections shown under an opened Sites row. Lazily loads the
 * per-site data (versions, visits, public health) the first time a row opens
 * and composes the section renderers from the sibling modules.
 */

export const siteDrawerCss = `
.dx-drawer { margin: .25rem 0 1.1rem; display: grid; gap: 1rem; }
.dx-drawer-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 1rem; }
.dx-panel { background: var(--card); border: 1px solid var(--rule); border-radius: var(--radius); padding: 1.15rem 1.25rem 1.25rem; min-width: 0; }
@media (max-width: 980px) { .dx-drawer-grid { grid-template-columns: minmax(0, 1fr); } }
@media (max-width: 520px) { .dx-panel { padding: .95rem; } }
`;

export const siteDrawerScript = String.raw`
  function dxSite(id) {
    if (!dx.sites[id]) {
      dx.sites[id] = {
        loading: false, loaded: false,
        versions: null, versionsError: '', rollbackPending: 0, rollbackError: '',
        visits: null, visitsError: '',
        health: null, healthError: '',
        presentationPending: '', presentationError: '',
        expiryPending: false, expiryError: '', expiryDraft: ''
      };
    }
    return dx.sites[id];
  }
  function dxFindSite(id) {
    return state.sites.find(function(s) { return s.id === id; }) || null;
  }
  function dxLoadVersions(id) {
    var entry = dxSite(id);
    entry.versionsError = '';
    return apiFetch('/sites/' + encodeURIComponent(id) + '/versions').then(function(r) {
      if (r && !r.error && Array.isArray(r.versions)) entry.versions = r;
      else entry.versionsError = dxErr(r, 'Unable to load versions.');
    }, function(e) { if (!dxIsUnauthorized(e)) entry.versionsError = dxNetworkError(); });
  }
  function dxLoadVisits(id) {
    var entry = dxSite(id);
    entry.visitsError = '';
    return apiFetch('/sites/' + encodeURIComponent(id) + '/visits?days=30').then(function(r) {
      if (r && !r.error && Array.isArray(r.byDay)) entry.visits = r;
      else entry.visitsError = dxErr(r, 'Unable to load visits.');
    }, function(e) { if (!dxIsUnauthorized(e)) entry.visitsError = dxNetworkError(); });
  }
  function dxLoadHealth(id) {
    var entry = dxSite(id);
    entry.healthError = '';
    return apiFetch('/sites/' + encodeURIComponent(id) + '/health').then(function(r) {
      if (r && r.status && !r.error) entry.health = r;
      else entry.healthError = dxErr(r, 'Unable to check the public URL.');
    }, function(e) { if (!dxIsUnauthorized(e)) entry.healthError = dxNetworkError(); });
  }
  function dxLoadSite(id) {
    var entry = dxSite(id);
    if (entry.loading) return;
    entry.loading = true;
    Promise.all([dxLoadVersions(id), dxLoadVisits(id), dxLoadHealth(id)]).then(function() {
      entry.loading = false;
      entry.loaded = true;
      if (state.section === 'sites') rerenderMain();
    });
  }
  function dxReloadSiteSection(id, loader) {
    loader(id).then(function() { if (state.section === 'sites') rerenderMain(); });
  }

  // Mounted by renderSiteRow() for an opened row.
  function renderSiteDrawer(s) {
    if (s.draft || s.expired) {
      return '<div class="dx-drawer"><div class="dx-note">' +
        (s.draft ? 'Publish this draft to choose a presentation, see versions and visits, and set how long it stays online.'
                 : 'This site has expired. Its versions and visit stats are no longer available.') +
      '</div></div>';
    }
    var entry = dxSite(s.id);
    if (!entry.loaded && !entry.loading) setTimeout(function() { dxLoadSite(s.id); }, 0);
    return '<div class="dx-drawer" data-key="drawer-' + attr(s.id) + '">' +
      '<div class="dx-panel" data-key="presentation-' + attr(s.id) + '">' + renderPresentationSection(s, entry) + '</div>' +
      '<div class="dx-drawer-grid">' +
        '<div class="dx-panel">' + renderVisitsSection(s, entry) + '</div>' +
        '<div class="dx-panel">' + renderVersionsSection(s, entry) + '</div>' +
        '<div class="dx-panel">' + renderExpirySection(s, entry) + '</div>' +
        '<div class="dx-panel">' + renderRoutingSection(s) + '</div>' +
      '</div>' +
    '</div>';
  }
  dxOn('site-retry-versions', function(el) { dxReloadSiteSection(el.getAttribute('data-id'), dxLoadVersions); });
  dxOn('site-retry-visits', function(el) { dxReloadSiteSection(el.getAttribute('data-id'), dxLoadVisits); });
  dxOn('site-retry-health', function(el) { dxReloadSiteSection(el.getAttribute('data-id'), dxLoadHealth); });
`;
