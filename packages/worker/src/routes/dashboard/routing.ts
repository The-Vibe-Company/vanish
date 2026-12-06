/**
 * Routing summary (read-only): root file, clean URLs, SPA fallback, custom
 * 404 and rewrites, as stored in the site settings. Changed from the CLI.
 */

export const routingCss = `
.dx-kv { display: grid; grid-template-columns: minmax(0, 8rem) minmax(0, 1fr); gap: .5rem .9rem; font-size: .85rem; }
.dx-kv dt { color: var(--ink-2); }
.dx-kv dd { color: var(--ink); min-width: 0; overflow-wrap: anywhere; }
.dx-kv code { color: var(--ink); }
.dx-rewrites { list-style: none; display: flex; flex-direction: column; gap: .25rem; }
.dx-rewrites code { font-size: .78rem; }
`;

export const routingScript = String.raw`
  function renderRoutingSection(s) {
    var st = s.settings || {};
    var rewrites = st.rewrites || [];
    var shown = rewrites.slice(0, 5).map(function(r) {
      return '<li><code>' + escapeHtml(r.source) + '</code> → <code>' + escapeHtml(r.destination) + '</code></li>';
    }).join('');
    var more = rewrites.length > 5 ? '<li class="dx-visits-k">and ' + (rewrites.length - 5) + ' more</li>' : '';
    return '<div class="dx-section-head"><h3>Routing</h3><span class="dx-section-sub">read-only · set from the CLI</span></div>' +
      '<dl class="dx-kv">' +
        '<dt>Root file</dt><dd><code>' + escapeHtml(s.root_path) + '</code></dd>' +
        '<dt>Clean URLs</dt><dd>' + (st.cleanUrls === false ? 'Off' : 'On · /about serves about.html') + '</dd>' +
        '<dt>SPA fallback</dt><dd>' + (st.spaFallback ? 'On · unknown paths serve the root file' : 'Off') + '</dd>' +
        '<dt>Not found page</dt><dd>' + (st.notFoundPath ? '<code>' + escapeHtml(st.notFoundPath) + '</code>' : 'Default 404') + '</dd>' +
        '<dt>Rewrites</dt><dd>' + (rewrites.length ? '<ul class="dx-rewrites">' + shown + more + '</ul>' : 'None') + '</dd>' +
      '</dl>';
  }
`;
