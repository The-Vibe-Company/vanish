/**
 * Collections page: one public gallery URL for several published sites.
 * Uses GET/POST /collections, PATCH /collections/:id { add | remove |
 * reorder | labels } and DELETE /collections/:id for the org selected in the
 * switcher. Sites are listed in gallery order with move up/down and an
 * optional per-site label (an empty label falls back to the site slug).
 */

export const collectionsCss = `
.dx-cols { display: flex; flex-direction: column; gap: 1rem; }
.dx-col { background: var(--card); border: 1px solid var(--rule); border-radius: var(--radius); padding: 1.25rem 1.35rem; min-width: 0; }
.dx-col.expired { opacity: .65; }
.dx-col-head { display: flex; align-items: flex-start; justify-content: space-between; gap: .75rem 1rem; flex-wrap: wrap; }
.dx-col-head > div:first-child { min-width: 0; flex: 1 1 16rem; }
.dx-col-title { font-family: var(--serif); font-size: 1.75rem; font-weight: 400; letter-spacing: -.01em; line-height: 1.1; color: var(--ink); overflow-wrap: anywhere; }
.dx-col-meta { color: var(--ink-2); font-size: .8rem; margin-top: .35rem; }
.dx-col-head .sd-url { margin-top: .45rem; }
.dx-col-actions { display: flex; gap: .4rem; flex-wrap: wrap; }
.dx-col-sites { list-style: none; margin: 1.1rem 0 1rem; border-top: 1px solid var(--rule); }
.dx-col-site { display: grid; grid-template-columns: 1.6rem minmax(0, 1fr) auto; gap: .75rem; align-items: center; padding: .6rem 0; border-bottom: 1px solid var(--rule); min-width: 0; }
.dx-col-pos { font: 500 .78rem var(--mono); color: var(--ink-3); font-variant-numeric: tabular-nums; text-align: right; }
.dx-col-name { color: var(--ink); font-size: .875rem; font-weight: 500; }
.dx-col-site.gone .dx-col-name { color: var(--ink-2); text-decoration: line-through; }
.dx-col-sub { color: var(--ink-2); font-size: .75rem; margin-top: .1rem; }
.dx-col-sub code { font-size: .75rem; }
.dx-col-tools { display: flex; align-items: center; gap: .3rem; }
.dx-col-tools .iconbtn:disabled { opacity: .35; cursor: not-allowed; }
.dx-col-label-form { grid-column: 2 / -1; display: flex; gap: .4rem; align-items: center; flex-wrap: wrap; }
.dx-col-label-form input { flex: 1 1 12rem; min-width: 0; min-height: 34px; padding: .35rem .75rem; border: 1px solid var(--rule-2); border-radius: var(--radius-sm); background: var(--card); color: var(--ink); }
.dx-col-label-form input::placeholder { color: var(--ink-3); }
.dx-col-label-form input:focus-visible { outline: none; border-color: var(--ink); box-shadow: var(--ring); }
.dx-pick { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 14rem), 1fr)); gap: .45rem .9rem; max-height: 12rem; overflow-y: auto; padding: .2rem 0; width: 100%; }
.dx-pick label { display: flex; align-items: center; gap: .5rem; font-size: .85rem; color: var(--ink); min-width: 0; min-height: 28px; }
.dx-pick label span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dx-pick input { accent-color: var(--ink); width: 16px; height: 16px; flex: none; }
form[data-dx-form="collection-create"] .dx-field { flex: none; }
@media (max-width: 520px) {
  .dx-col { padding: 1rem; }
  .dx-col-site { grid-template-columns: 1.3rem minmax(0, 1fr); }
  .dx-col-tools { grid-column: 2; flex-wrap: wrap; }
  .dx-col-label-form { grid-column: 1 / -1; }
}
@media (pointer: coarse) { .dx-pick label { min-height: 44px; } .dx-col-label-form input { min-height: 44px; } }
`;

export const collectionsScript = String.raw`
  function dxCols() {
    if (!dx.collections) {
      dx.collections = { loading: false, loaded: false, error: '', list: [], createPending: false, createError: '', draft: { title: '', sites: [] }, pending: {}, errors: {}, editing: null };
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
          return '<label><input type="checkbox" name="site" data-dx-change="collection-pick" value="' + attr(s.id) + '"' + (c.draft.sites.indexOf(s.id) !== -1 ? ' checked' : '') + (c.createPending ? ' disabled' : '') + '><span>' + escapeHtml(s.slug || s.name || s.id) + '</span></label>';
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
  function dxColSiteName(m) { return m.slug || m.name || m.siteId; }
  function dxRenderCollectionSite(col, m, index, busy) {
    var c = dxCols();
    var name = dxColSiteName(m);
    var label = m.label || name;
    var count = col.sites.length;
    var editing = c.editing && c.editing.id === col.id && c.editing.site === m.siteId;
    var ids = ' data-id="' + attr(col.id) + '" data-site="' + attr(m.siteId) + '"';
    var sub = (m.label ? '<code>' + escapeHtml(name) + '</code>' : '') +
      (m.expired ? (m.label ? ' · ' : '') + (m.deleted ? 'deleted' : 'no longer live') : '');
    var tools = '<div class="dx-col-tools">' +
      '<button type="button" class="iconbtn" data-dx="collection-move" data-dir="up"' + ids + ' aria-label="Move ' + attr(label) + ' up"' + (busy || index === 0 ? ' disabled' : '') + '>↑</button>' +
      '<button type="button" class="iconbtn" data-dx="collection-move" data-dir="down"' + ids + ' aria-label="Move ' + attr(label) + ' down"' + (busy || index === count - 1 ? ' disabled' : '') + '>↓</button>' +
      '<button type="button" class="btn ghost btn-xs" data-dx="collection-label-edit"' + ids + ' aria-label="Edit the label of ' + attr(label) + '"' + (busy ? ' disabled' : '') + '>Label</button>' +
      '<button type="button" class="iconbtn iconbtn-danger" data-dx="collection-remove"' + ids + ' data-name="' + attr(label) + '" aria-label="Remove ' + attr(label) + ' from ' + attr(col.title) + '"' + (busy ? ' disabled' : '') + '>×</button>' +
    '</div>';
    var main = editing
      ? '<form class="dx-col-label-form" data-dx-form="collection-label"' + ids + '>' +
          '<input name="label" maxlength="120" autocomplete="off" aria-label="Label for ' + attr(name) + '" placeholder="' + attr(name) + '" value="' + attr(c.editing.draft) + '"' + (busy ? ' disabled' : '') + '>' +
          '<button class="btn solid btn-xs" type="submit"' + (busy ? ' disabled aria-busy="true"' : '') + '>' + (busy ? 'Saving…' : 'Save') + '</button>' +
          '<button class="btn ghost btn-xs" type="button" data-dx="collection-label-cancel"' + (busy ? ' disabled' : '') + '>Cancel</button>' +
        '</form>'
      : '<div class="dx-ellipsis"><div class="dx-col-name dx-ellipsis" title="' + attr(label) + '">' + escapeHtml(label) + '</div>' +
          (sub ? '<div class="dx-col-sub dx-ellipsis">' + sub + '</div>' : '') + '</div>' + tools;
    return '<li class="dx-col-site' + (m.expired ? ' gone' : '') + '">' +
      '<span class="dx-col-pos" aria-hidden="true">' + (index + 1) + '</span>' + main + '</li>';
  }
  function dxRenderCollection(col, published) {
    var c = dxCols();
    var busy = Boolean(c.pending[col.id]);
    var memberIds = {};
    col.sites.forEach(function(m) { memberIds[m.siteId] = true; });
    var addable = published.filter(function(s) { return !memberIds[s.id]; });
    var expires = parseSqlDate(col.expiresAt);
    var list = col.sites.length
      ? '<ol class="dx-col-sites" aria-label="Sites in ' + attr(col.title) + ', in gallery order">' +
          col.sites.map(function(m, i) { return dxRenderCollectionSite(col, m, i, busy); }).join('') + '</ol>'
      : '<div class="dx-note" style="margin:1rem 0">No sites in this collection. An empty collection vanishes after a day.</div>';
    var add = addable.length
      ? '<form class="dx-form" data-dx-form="collection-add" data-id="' + attr(col.id) + '">' +
          '<label class="dx-field" style="flex:0 1 18rem"><span>Add a site</span><select name="site"' + (busy ? ' disabled' : '') + '>' +
            addable.map(function(s) { return '<option value="' + attr(s.id) + '">' + escapeHtml(s.slug || s.name || s.id) + '</option>'; }).join('') +
          '</select></label>' +
          '<button class="btn ghost btn-sm" type="submit"' + (busy ? ' disabled' : '') + '>Add</button>' +
        '</form>'
      : '';
    return '<article class="dx-col' + (col.expired ? ' expired' : '') + '" data-key="collection-' + attr(col.id) + '">' +
      '<div class="dx-col-head"><div>' +
        '<h3 class="dx-col-title">' + escapeHtml(col.title) + '</h3>' +
        '<div class="dx-col-meta">' + col.liveSiteCount + ' of ' + col.siteCount + ' sites live · ' +
          (expires ? 'vanishes ' + fmtDate(expires) : 'no expiry') + '</div>' +
        '<button class="sd-url" data-action="copy" data-text="' + attr(col.url) + '" data-msg="URL copied">' + escapeHtml(col.url) + '</button>' +
      '</div>' +
      '<div class="dx-col-actions">' +
        '<a class="btn ghost btn-sm" href="' + attr(col.url) + '" target="_blank" rel="noopener">Open ↗</a>' +
        '<button class="btn danger-ghost btn-sm" data-dx="collection-delete" data-id="' + attr(col.id) + '" data-name="' + attr(col.title) + '"' + (busy ? ' disabled' : '') + '>Delete</button>' +
      '</div></div>' +
      list + add +
      (c.errors[col.id] ? '<div style="margin-top:.6rem">' + dxErrorBox(c.errors[col.id]) + '</div>' : '') +
    '</article>';
  }
  function dxPatchCollection(id, body, okMessage, onDone) {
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
      if (onDone) onDone(Boolean(r && !r.error && r.id));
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
  function dxFindCollection(id) {
    return dxCols().list.find(function(col) { return col.id === id; }) || null;
  }
  dxOn('collection-move', function(el) {
    var id = el.getAttribute('data-id');
    var site = el.getAttribute('data-site');
    var dir = el.getAttribute('data-dir');
    var col = dxFindCollection(id);
    if (!col || dxCols().pending[id]) return;
    var order = col.sites.map(function(m) { return m.siteId; });
    var from = order.indexOf(site);
    var to = dir === 'up' ? from - 1 : from + 1;
    if (from === -1 || to < 0 || to >= order.length) return;
    order.splice(to, 0, order.splice(from, 1)[0]);
    dxPatchCollection(id, { reorder: order }, 'order saved', function() {
      // Keep focus on the moved site; at an end, use the arrow that still works.
      var base = '[data-dx="collection-move"][data-id="' + id + '"][data-site="' + site + '"]';
      var same = document.querySelector(base + '[data-dir="' + dir + '"]');
      if (same && !same.disabled) same.focus();
      else dxFocus(base + '[data-dir="' + (dir === 'up' ? 'down' : 'up') + '"]');
    });
  });
  dxOn('collection-label-edit', function(el) {
    var id = el.getAttribute('data-id');
    var site = el.getAttribute('data-site');
    var col = dxFindCollection(id);
    var member = col && col.sites.find(function(m) { return m.siteId === site; });
    if (!member) return;
    dxCols().editing = { id: id, site: site, draft: member.label || '' };
    rerenderMain();
    var input = document.querySelector('form[data-dx-form="collection-label"] input[name="label"]');
    if (input) { input.focus(); input.select(); }
  });
  dxOn('collection-label-cancel', function() {
    var editing = dxCols().editing;
    dxCols().editing = null;
    rerenderMain();
    if (editing) dxFocus('[data-dx="collection-label-edit"][data-id="' + editing.id + '"][data-site="' + editing.site + '"]');
  });
  document.addEventListener('keydown', function(e) {
    var el = e.target;
    var form = el && el.form;
    if (e.key !== 'Escape' || e.isComposing || !form || form.getAttribute('data-dx-form') !== 'collection-label') return;
    var c = dx.collections;
    var editing = c && c.editing;
    if (!editing || c.pending[editing.id]) return;
    e.preventDefault();
    c.editing = null;
    rerenderMain();
    dxFocus('[data-dx="collection-label-edit"][data-id="' + editing.id + '"][data-site="' + editing.site + '"]');
  });
  dxOnForm('collection-label', function(form) {
    var c = dxCols();
    var id = form.getAttribute('data-id');
    var site = form.getAttribute('data-site');
    if (c.pending[id]) return;
    var value = String(form.querySelector('[name="label"]').value || '').trim();
    var labels = {};
    labels[site] = value || null;
    c.editing = { id: id, site: site, draft: value };
    dxPatchCollection(id, { labels: labels }, value ? 'label saved' : 'label cleared', function(ok) {
      if (!ok) return;
      c.editing = null;
      rerenderMain();
      dxFocus('[data-dx="collection-label-edit"][data-id="' + id + '"][data-site="' + site + '"]');
    });
  });
  // Keep unsaved text in state: any redraw (another collection's PATCH, a
  // reorder) rebuilds form controls from it.
  document.addEventListener('input', function(e) {
    var el = e.target;
    var form = el && el.form;
    var name = form && form.getAttribute('data-dx-form');
    var c = dx.collections;
    if (!c) return;
    if (name === 'collection-label' && c.editing && el.name === 'label') c.editing.draft = el.value;
    if (name === 'collection-create' && el.name === 'title') c.draft.title = el.value;
  });
  dxOnChange('collection-pick', function(el) {
    var c = dxCols();
    var sites = c.draft.sites.filter(function(id) { return id !== el.value; });
    if (el.checked) sites.push(el.value);
    c.draft.sites = sites;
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
