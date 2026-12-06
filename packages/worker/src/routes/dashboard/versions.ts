/**
 * Versions: the deploy history from GET /sites/:id/versions with a confirmed
 * rollback (POST /sites/:id/versions/:n/rollback). A rollback publishes the
 * old files as a new version, so history is never rewritten.
 */

export const versionsCss = `
.dx-versions .dx-row { grid-template-columns: 3.2rem minmax(0, 1fr) auto; }
.dx-ver-num { font: 500 .8rem var(--mono); color: var(--ink); font-variant-numeric: tabular-nums; }
.dx-ver-meta { color: var(--ink-2); font-size: .78rem; }
.dx-ver-label { color: var(--ink); font-weight: 500; }
.dx-versions { max-height: 18rem; overflow-y: auto; }
`;

export const versionsScript = String.raw`
  function renderVersionsSection(s, entry) {
    var head = '<div class="dx-section-head"><h3>Versions</h3>' +
      (entry.versions ? '<span class="dx-section-sub">' + entry.versions.versions.length + ' kept · up to ' + entry.versions.versionsKept + ' on your plan</span>' : '') +
    '</div>';
    if (entry.versionsError) return head + dxErrorBox(entry.versionsError, 'site-retry-versions', ' data-id="' + attr(s.id) + '"');
    if (!entry.versions) return head + '<div class="dx-loading">Loading versions…</div>';
    var list = entry.versions.versions;
    if (!list.length) {
      return head + dxEmpty('No versions yet. Each publish with', 'vanish site ./demo --update ' + s.id, 'keeps a version you can roll back to.');
    }
    var rows = list.map(function(v) {
      var created = parseSqlDate(v.createdAt);
      var busy = entry.rollbackPending === v.number;
      return '<div class="dx-row">' +
        '<div class="dx-ver-num">v' + v.number + '</div>' +
        '<div class="dx-ellipsis"><div class="dx-ver-label dx-ellipsis">' + escapeHtml(v.label || v.rootPath) + '</div>' +
          '<div class="dx-ver-meta">' + v.fileCount + ' files · ' + fmtBytes(v.sizeBytes) + ' · ' + fmtAgo(created) + '</div></div>' +
        '<div>' + (v.current
          ? '<span class="pill"><span class="dot dot-green"></span>live</span>'
          : '<button class="btn ghost btn-xs" data-dx="site-rollback" data-id="' + attr(s.id) + '" data-number="' + v.number + '"' +
              (entry.rollbackPending ? ' disabled' : '') + (busy ? ' aria-busy="true"' : '') + '>' + (busy ? 'Rolling back…' : 'Roll back') + '</button>') +
        '</div>' +
      '</div>';
    }).join('');
    return head +
      (entry.rollbackError ? dxErrorBox(entry.rollbackError) : '') +
      '<div class="dx-table dx-versions">' + rows + '</div>';
  }
  dxOn('site-rollback', function(el) {
    var id = el.getAttribute('data-id');
    var number = Number(el.getAttribute('data-number'));
    var site = dxFindSite(id);
    var entry = dxSite(id);
    if (!site || entry.rollbackPending) return;
    openConfirm({
      title: 'Roll back to version ' + number + '?',
      body: 'Visitors will see the files from v' + number + ' right away. The current files stay in the history as an older version.',
      confirmLabel: 'Roll back to v' + number,
      onConfirm: function() {
        entry.rollbackPending = number;
        entry.rollbackError = '';
        rerenderMain();
        apiFetch('/sites/' + encodeURIComponent(id) + '/versions/' + number + '/rollback', { method: 'POST' }).then(function(r) {
          entry.rollbackPending = 0;
          if (r && r.ok) {
            site.root_path = r.rootPath || site.root_path;
            site.size_bytes = r.size != null ? r.size : site.size_bytes;
            site.file_count = r.fileCount != null ? r.fileCount : site.file_count;
            toast('rolled back to v' + number);
            dxReloadPreview(id);
            return dxLoadVersions(id).then(function() { rerenderMain(); });
          }
          entry.rollbackError = dxErr(r, 'Unable to roll back.');
          rerenderMain();
        }, function(e) {
          entry.rollbackPending = 0;
          if (!dxIsUnauthorized(e)) entry.rollbackError = dxNetworkError();
          rerenderMain();
        });
      }
    });
  });
`;
