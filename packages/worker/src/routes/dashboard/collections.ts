/**
 * Collections page: one public gallery URL for several published sites.
 * Uses GET/POST /collections, PATCH /collections/:id { add | remove } and
 * DELETE /collections/:id for the org selected in the switcher.
 */

export const collectionsCss = `
.dx-cols { display: flex; flex-direction: column; gap: .75rem; }
.dx-col { background: var(--card); border: 1px solid var(--border); border-radius: var(--radius); box-shadow: var(--shadow-sm); padding: 1rem 1.1rem; min-width: 0; }
.dx-col.expired { opacity: .65; }
.dx-col-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 1rem; flex-wrap: wrap; }
.dx-col-title { font-size: .95rem; font-weight: 600; color: var(--foreground); }
.dx-col-actions { display: flex; gap: .4rem; flex-wrap: wrap; }
.dx-col-sites { list-style: none; display: flex; flex-wrap: wrap; gap: .4rem; margin: .8rem 0; }
.dx-chip { display: inline-flex; align-items: center; gap: .35rem; max-width: 100%; padding: .2rem .25rem .2rem .6rem; border: 1px solid var(--border); border-radius: 999px; background: var(--muted); font-size: .8rem; color: var(--foreground); }
.dx-chip.gone { color: var(--muted-foreground); text-decoration: line-through; }
.dx-chip span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dx-chip button { width: 22px; height: 22px; border-radius: 999px; color: var(--muted-foreground); display: inline-flex; align-items: center; justify-content: center; flex: none; }
.dx-chip button:hover { background: var(--muted-2); color: var(--destructive-text); }
.dx-pick { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 14rem), 1fr)); gap: .35rem .9rem; max-height: 12rem; overflow-y: auto; padding: .2rem 0; width: 100%; }
.dx-pick label { display: flex; align-items: center; gap: .45rem; font-size: .82rem; min-width: 0; }
.dx-pick label span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
form[data-dx-form="collection-create"] .dx-field { flex: none; }
@media (pointer: coarse) { .dx-chip button { width: 36px; height: 36px; } }
`;

export const collectionsScript = String.raw`
  function dxCols() {
    if (!dx.collections) {
      dx.collections = { loading: false, loaded: false, error: '', list: [], createPending: false, createError: '', draft: { title: '', sites: [] }, pending: {}, errors: {} };
    }
    return dx.collections;
  }
  function dxLoadCollections() {
    var c = dxCols();
    if (c.loading) return;
    c.loading = true;
    c.error = '';
    apiFetch('/collections?limit=100').then(function(r) {
      if (r && !r.error && Array.isArray(r.collections)) c.list = r.collections;
      else c.error = dxErr(r, 'Unable to load collections.');
    }, function(e) {
      if (!dxIsUnauthorized(e)) c.error = dxNetworkError();
    }).then(function() {
      c.loading = false;
      c.loaded = true;
      if (state.section === 'collections') rerenderMain();
    });
  }
  function dxPublishedSites() {
    return state.sites.filter(function(s) { return !s.draft && !s.expired; });
  }
  function renderCollectionsPage() {
    var c = dxCols();
    if (!c.loaded && !c.loading) setTimeout(dxLoadCollections, 0);
    var published = dxPublishedSites();
    var head = '<header class="page-head"><div><h1 class="page-title">Collections</h1>' +
      '<p class="page-sub">one public link for several mini-sites' + (c.loaded && !c.error ? ' · ' + c.list.length + ' active' : '') + '</p></div></header>';
    var pick = published.length
      ? '<div class="dx-pick" role="group" aria-label="Sites to include">' + published.map(function(s) {
          return '<label><input type="checkbox" name="site" value="' + attr(s.id) + '"' + (c.draft.sites.indexOf(s.id) !== -1 ? ' checked' : '') + (c.createPending ? ' disabled' : '') + '><span>' + escapeHtml(s.slug || s.name || s.id) + '</span></label>';
        }).join('') + '</div>'
      : '<div class="dx-note">No published sites yet. Publish one with <code>vanish site ./demo</code>, then add it here.</div>';
    var create = '<section class="set-section"><h2>New collection</h2><div class="dx-org-panel">' +
      '<form class="dx-form" data-dx-form="collection-create" style="flex-direction:column;align-items:stretch">' +
        '<label class="dx-field"><span>Title</span><input name="title" required maxlength="120" placeholder="Client review · March" autocomplete="off" value="' + attr(c.draft.title) + '"' + (c.createPending ? ' disabled' : '') + '></label>' +
        pick +
        '<div><button class="btn solid btn-sm" type="submit"' + (c.createPending ? ' disabled aria-busy="true"' : '') + '>' + (c.createPending ? 'Creating…' : 'Create collection') + '</button></div>' +
      '</form>' + (c.createError ? '<div style="margin-top:.6rem">' + dxErrorBox(c.createError) + '</div>' : '') +
    '</div></section>';
    var body;
    if (c.error) body = dxErrorBox(c.error, 'collections-retry');
    else if (!c.loaded) body = '<div class="loading">loading collections…</div>';
    else if (!c.list.length) body = '<div class="empty subtle"><span class="empty-mark">∅</span>no collections yet. group published sites into one link below, or run <code>vanish collection create "Review" site-a site-b</code></div>';
    else body = '<div class="dx-cols">' + c.list.map(function(col) { return dxRenderCollection(col, published); }).join('') + '</div>';
    return '<div class="page page-collections">' + head + '<section class="set-section">' + body + '</section>' + create + '</div>';
  }
  function dxRenderCollection(col, published) {
    var c = dxCols();
    var busy = Boolean(c.pending[col.id]);
    var memberIds = {};
    col.sites.forEach(function(m) { memberIds[m.siteId] = true; });
    var addable = published.filter(function(s) { return !memberIds[s.id]; });
    var expires = parseSqlDate(col.expiresAt);
    var chips = col.sites.length ? '<ul class="dx-col-sites">' + col.sites.map(function(m) {
      var label = m.label || m.slug || m.name || m.siteId;
      return '<li class="dx-chip' + (m.expired ? ' gone' : '') + '" title="' + attr(m.expired ? label + ' (no longer live)' : label) + '"><span>' + escapeHtml(label) + '</span>' +
        '<button type="button" data-dx="collection-remove" data-id="' + attr(col.id) + '" data-site="' + attr(m.siteId) + '" data-name="' + attr(label) + '" aria-label="Remove ' + attr(label) + ' from ' + attr(col.title) + '"' + (busy ? ' disabled' : '') + '>×</button></li>';
    }).join('') + '</ul>' : '<div class="dx-note" style="margin:.8rem 0">No sites in this collection. An empty collection vanishes after a day.</div>';
    var add = addable.length
      ? '<form class="dx-form" data-dx-form="collection-add" data-id="' + attr(col.id) + '">' +
          '<label class="dx-field" style="flex:0 1 18rem"><span>Add a site</span><select name="site"' + (busy ? ' disabled' : '') + '>' +
            addable.map(function(s) { return '<option value="' + attr(s.id) + '">' + escapeHtml(s.slug || s.name || s.id) + '</option>'; }).join('') +
          '</select></label>' +
          '<button class="btn ghost btn-sm" type="submit"' + (busy ? ' disabled' : '') + '>Add</button>' +
        '</form>'
      : '';
    return '<article class="dx-col' + (col.expired ? ' expired' : '') + '">' +
      '<div class="dx-col-head"><div style="min-width:0">' +
        '<div class="dx-col-title">' + escapeHtml(col.title) + '</div>' +
        '<div class="dx-visits-k">' + col.liveSiteCount + ' of ' + col.siteCount + ' sites live · ' +
          (expires ? 'vanishes ' + fmtDate(expires) : 'no expiry') + '</div>' +
        '<button class="sd-url" data-action="copy" data-text="' + attr(col.url) + '" data-msg="URL copied" style="margin-top:.3rem">' + escapeHtml(col.url) + '</button>' +
      '</div>' +
      '<div class="dx-col-actions">' +
        '<a class="btn ghost btn-sm" href="' + attr(col.url) + '" target="_blank" rel="noopener">Open ↗</a>' +
        '<button class="btn danger-ghost btn-sm" data-dx="collection-delete" data-id="' + attr(col.id) + '" data-name="' + attr(col.title) + '"' + (busy ? ' disabled' : '') + '>Delete</button>' +
      '</div></div>' +
      chips + add +
      (c.errors[col.id] ? '<div style="margin-top:.6rem">' + dxErrorBox(c.errors[col.id]) + '</div>' : '') +
    '</article>';
  }
  function dxPatchCollection(id, body, okMessage) {
    var c = dxCols();
    c.pending[id] = true;
    delete c.errors[id];
    rerenderMain();
    apiFetch('/collections/' + encodeURIComponent(id), dxJsonOpts('PATCH', body)).then(function(r) {
      delete c.pending[id];
      if (r && !r.error && r.id) {
        c.list = c.list.map(function(col) { return col.id === id ? r : col; });
        toast(okMessage);
      } else {
        c.errors[id] = dxErr(r, 'Unable to update the collection.');
      }
      rerenderMain();
    }, function(e) {
      delete c.pending[id];
      if (!dxIsUnauthorized(e)) c.errors[id] = dxNetworkError();
      rerenderMain();
    });
  }
  dxOn('collections-retry', function() { dxCols().loaded = false; dxLoadCollections(); });
  dxOnForm('collection-add', function(form) {
    var site = form.querySelector('[name="site"]').value;
    if (site) dxPatchCollection(form.getAttribute('data-id'), { add: [site] }, 'site added');
  });
  dxOn('collection-remove', function(el) {
    var id = el.getAttribute('data-id');
    var site = el.getAttribute('data-site');
    openConfirm({
      title: 'Remove ' + el.getAttribute('data-name') + ' from this collection?',
      body: 'The site itself stays online. Only the collection page stops listing it.',
      confirmLabel: 'Remove from collection',
      onConfirm: function() { dxPatchCollection(id, { remove: [site] }, 'site removed'); }
    });
  });
  dxOn('collection-delete', function(el) {
    var c = dxCols();
    var id = el.getAttribute('data-id');
    openConfirm({
      title: 'Delete "' + el.getAttribute('data-name') + '"?',
      body: 'The collection link will return 404. The sites in it are not deleted.',
      confirmLabel: 'Delete collection',
      onConfirm: function() {
        c.pending[id] = true;
        rerenderMain();
        apiFetch('/collections/' + encodeURIComponent(id), { method: 'DELETE' }).then(function(r) {
          delete c.pending[id];
          if (r && r.ok) {
            c.list = c.list.filter(function(col) { return col.id !== id; });
            toast('collection deleted');
          } else {
            c.errors[id] = dxErr(r, 'Unable to delete the collection.');
          }
          rerenderMain();
        }, function(e) {
          delete c.pending[id];
          if (!dxIsUnauthorized(e)) c.errors[id] = dxNetworkError();
          rerenderMain();
        });
      }
    });
  });
  dxOnForm('collection-create', function(form) {
    var c = dxCols();
    if (c.createPending) return;
    var title = String(form.querySelector('[name="title"]').value || '').trim();
    var sites = Array.from(form.querySelectorAll('input[name="site"]:checked')).map(function(i) { return i.value; });
    c.draft = { title: title, sites: sites };
    if (!title) { c.createError = 'Give the collection a title.'; rerenderMain(); return; }
    c.createPending = true;
    c.createError = '';
    rerenderMain();
    apiFetch('/collections', dxJsonOpts('POST', { title: title, sites: sites })).then(function(r) {
      c.createPending = false;
      if (r && !r.error && r.id) {
        c.list = [r].concat(c.list);
        c.draft = { title: '', sites: [] };
        toast('collection created');
      } else {
        c.createError = dxErr(r, 'Unable to create the collection.');
      }
      rerenderMain();
    }, function(e) {
      c.createPending = false;
      if (!dxIsUnauthorized(e)) c.createError = dxNetworkError();
      rerenderMain();
    });
  });
`;
