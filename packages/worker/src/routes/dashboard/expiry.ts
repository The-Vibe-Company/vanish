/**
 * Expiry: when the site vanishes, the keep-until date, an extend form
 * (PATCH /sites/:id { until: YYYY-MM-DD }, or "never" on the unlimited plan)
 * and the public status reported by GET /sites/:id/health.
 */

export const expiryCss = `
.dx-expiry-now { display: flex; gap: 1.5rem; flex-wrap: wrap; margin-bottom: 1rem; }
.dx-expiry-now > div { min-width: 0; }
.dx-expiry-now .dx-ver-label { font-family: var(--mono); font-size: .875rem; font-variant-numeric: tabular-nums; }
.dx-expiry-soon { color: var(--signal-ink); font-weight: 600; }
.dx-health { display: inline-flex; align-items: center; gap: .45rem; font-family: var(--sans); }
`;

export const expiryScript = String.raw`
  function dxMaxKeepUntil(tier) {
    var lim = TIER_LIMITS[tier] || TIER_LIMITS.free;
    if (lim.maxExpiryHours === null) return '';
    var maxMs = lim.customTtl ? lim.maxCustomExpiryDays * 86400000 : lim.maxExpiryHours * 3600000;
    return new Date(Date.now() + maxMs - 86400000 + 1).toISOString().slice(0, 10);
  }
  function dxHealthLabel(h) {
    if (!h) return '';
    var tone = h.ok ? 'green' : 'red';
    var text = h.status === 'protected' ? 'live · protected' : h.status;
    return '<span class="dx-health"><span class="dot dot-' + tone + '"></span>' + escapeHtml(text) + '</span>';
  }
  function renderExpirySection(s, entry) {
    var tier = state.me.tier;
    var keepUntil = s.settings && s.settings.keepUntil;
    var head = '<div class="dx-section-head"><h3>Expiry</h3><span class="dx-section-sub">' +
      (keepUntil ? (keepUntil === 'never' ? 'kept forever' : 'kept until ' + escapeHtml(keepUntil)) : 'default retention for your plan') + '</span></div>';
    var when = s.hasExpiry
      ? '<div class="dx-ver-label">' + fmtDate(s.expires) + '</div><div class="dx-visits-k">vanishes in <span' + (siteStatus(s) === 'expiring' ? ' class="dx-expiry-soon"' : '') + countdownAttr(s.expires, 'until') + '>' + fmtTimeUntil(s.expires - Date.now()) + '</span></div>'
      : '<div class="dx-ver-label">Never</div><div class="dx-visits-k">no expiry date</div>';
    var health = entry.healthError
      ? '<div class="dx-visits-k">' + escapeHtml(entry.healthError) + ' <button class="ov-link" data-dx="site-retry-health" data-id="' + attr(s.id) + '">retry</button></div>'
      : (entry.health ? '<div class="dx-ver-label">' + dxHealthLabel(entry.health) + '</div><div class="dx-visits-k">public URL status</div>' : '<div class="dx-loading">Checking…</div>');
    var min = dxDay(-1);
    var max = dxMaxKeepUntil(tier);
    var pending = entry.expiryPending;
    var form = '<form class="dx-form" data-dx-form="site-extend" data-id="' + attr(s.id) + '">' +
      '<label class="dx-field"><span>Keep until (UTC)</span><input type="date" name="until" required min="' + min + '"' + (max ? ' max="' + max + '"' : '') +
        ' value="' + attr(entry.expiryDraft || (keepUntil && keepUntil !== 'never' ? keepUntil : '')) + '"' + (pending ? ' disabled' : '') + '></label>' +
      '<button class="btn solid btn-sm" type="submit"' + (pending ? ' disabled aria-busy="true"' : '') + '>' + (pending ? 'Saving…' : 'Keep until') + '</button>' +
      (tier === 'unlimited' && s.hasExpiry ? '<button class="btn ghost btn-sm" type="button" data-dx="site-keep-forever" data-id="' + attr(s.id) + '"' + (pending ? ' disabled' : '') + '>Never expire</button>' : '') +
    '</form>';
    var hint = max ? 'Latest date on your plan: ' + max + '.' : 'No limit on your plan.';
    if (tier === 'free' && !SELF_HOSTED) hint += ' Pro keeps sites up to 365 days.';
    return head +
      '<div class="dx-expiry-now"><div>' + when + '</div><div>' + health + '</div></div>' +
      form +
      '<div class="dx-note" style="margin-top:.5rem">' + escapeHtml(hint) + '</div>' +
      (entry.expiryError ? '<div style="margin-top:.5rem">' + dxErrorBox(entry.expiryError) + '</div>' : '');
  }
  function dxSaveExpiry(id, until) {
    var site = dxFindSite(id);
    var entry = dxSite(id);
    if (!site || entry.expiryPending) return;
    entry.expiryPending = true;
    entry.expiryError = '';
    entry.expiryDraft = until === 'never' ? '' : until;
    rerenderMain();
    apiFetch('/sites/' + encodeURIComponent(id), dxJsonOpts('PATCH', { until: until })).then(function(r) {
      entry.expiryPending = false;
      if (r && !r.error && r.id) {
        var next = normalizeSite(r);
        next.visits = site.visits;
        next.access_mode = site.access_mode;
        state.sites = state.sites.map(function(x) { return x.id === id ? next : x; });
        entry.expiryDraft = '';
        refreshTimerBuckets();
        toast(until === 'never' ? 'site kept forever' : 'kept until ' + until);
        dxReloadSiteSection(id, dxLoadHealth);
      } else {
        entry.expiryError = dxErr(r, 'Unable to change the expiry date.');
      }
      rerenderMain();
    }, function(e) {
      entry.expiryPending = false;
      if (!dxIsUnauthorized(e)) entry.expiryError = dxNetworkError();
      rerenderMain();
    });
  }
  dxOnForm('site-extend', function(form) {
    var input = form.querySelector('input[name="until"]');
    var value = input ? input.value : '';
    var id = form.getAttribute('data-id');
    if (!value) {
      dxSite(id).expiryError = 'Pick a date.';
      rerenderMain();
      return;
    }
    dxSaveExpiry(id, value);
  });
  dxOn('site-keep-forever', function(el) {
    var id = el.getAttribute('data-id');
    openConfirm({
      title: 'Keep this site forever?',
      body: 'It will stay online until you delete it. You can set a date again at any time.',
      confirmLabel: 'Never expire',
      destructive: false,
      onConfirm: function() { dxSaveExpiry(id, 'never'); }
    });
  });
`;
