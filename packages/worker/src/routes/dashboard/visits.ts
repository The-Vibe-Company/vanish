/**
 * Visits: a 30-day stacked bar chart by device from
 * GET /sites/:id/visits?days=30, with legend, per-day hover/focus tooltip,
 * a table view and the last time the site was opened.
 *
 * Series colors are the first four slots of the validated categorical palette
 * (fixed order, adjacent-pair CVD safe). Two slots sit under 3:1 on white, so
 * the legend carries totals and a table view is always available.
 */

const DEVICES = [
  { id: 'mobile', label: 'Mobile', color: '#2a78d6' },
  { id: 'tablet', label: 'Tablet', color: '#eb6834' },
  { id: 'desktop', label: 'Desktop', color: '#1baf7a' },
  { id: 'other', label: 'Other', color: '#eda100' },
];

export const visitsCss = `
.dx-visits-top { display: flex; align-items: baseline; gap: 1.25rem; flex-wrap: wrap; margin-bottom: .75rem; }
.dx-visits-total { font-size: 1.35rem; font-weight: 600; letter-spacing: -.02em; font-variant-numeric: tabular-nums; color: var(--foreground); }
.dx-visits-k { color: var(--muted-foreground); font-size: .78rem; }
.dx-chart { position: relative; display: grid; grid-template-columns: repeat(30, minmax(0, 1fr)); gap: 2px; align-items: end; height: 120px; padding-bottom: 1px; border-bottom: 1px solid var(--border-2); }
.dx-bar { position: relative; height: 100%; display: flex; flex-direction: column-reverse; gap: 2px; outline: none; cursor: default; }
.dx-bar:hover, .dx-bar:focus-visible { background: var(--muted); border-radius: 4px 4px 0 0; }
.dx-bar:focus-visible { box-shadow: 0 0 0 2px var(--ring); }
.dx-seg-fill { width: 100%; flex: none; }
.dx-seg-fill.dx-top { border-radius: 4px 4px 0 0; }
.dx-tip { position: absolute; bottom: calc(100% + 6px); left: 50%; transform: translateX(-50%); z-index: 5; min-width: 8.5rem; padding: .45rem .6rem; border-radius: var(--radius-sm); background: var(--card); border: 1px solid var(--border); box-shadow: var(--shadow-md); font-size: .75rem; color: var(--foreground); white-space: nowrap; pointer-events: none; opacity: 0; visibility: hidden; }
.dx-bar:nth-child(-n+4) .dx-tip { left: 0; transform: none; }
.dx-bar:nth-last-child(-n+4) .dx-tip { left: auto; right: 0; transform: none; }
.dx-bar:hover .dx-tip, .dx-bar:focus-visible .dx-tip { opacity: 1; visibility: visible; }
.dx-tip b { display: block; margin-bottom: .2rem; font-weight: 600; }
.dx-tip span { display: flex; justify-content: space-between; gap: .75rem; color: var(--muted-foreground); }
.dx-axis { display: flex; justify-content: space-between; color: var(--muted-foreground); font-size: .72rem; margin-top: .3rem; font-variant-numeric: tabular-nums; }
.dx-legend { display: flex; flex-wrap: wrap; gap: .35rem 1rem; margin-top: .7rem; font-size: .78rem; color: var(--muted-foreground); }
.dx-legend span { display: inline-flex; align-items: center; gap: .35rem; }
.dx-legend b { color: var(--foreground); font-weight: 600; font-variant-numeric: tabular-nums; }
.dx-swatch { width: 10px; height: 10px; border-radius: 3px; flex: none; }
.dx-visits-table { margin-top: .6rem; font-size: .78rem; }
.dx-visits-table summary { cursor: pointer; color: var(--muted-foreground); }
.dx-visits-table table { width: 100%; border-collapse: collapse; margin-top: .4rem; font-variant-numeric: tabular-nums; }
.dx-visits-table th, .dx-visits-table td { text-align: right; padding: .25rem .4rem; border-bottom: 1px solid var(--border); }
.dx-visits-table th:first-child, .dx-visits-table td:first-child { text-align: left; }
.dx-visits-table th { color: var(--muted-foreground); font-weight: 500; }
`;

export const visitsScript = String.raw`
  var DX_DEVICES = ` + JSON.stringify(DEVICES) + String.raw`;
  function dxVisitDays(report) {
    var days = Math.max(1, Math.min(30, report.daysApplied || 30));
    var byDay = {};
    (report.byDay || []).forEach(function(d) { byDay[d.day] = d; });
    var out = [];
    for (var i = days - 1; i >= 0; i--) {
      var key = dxDay(i);
      var d = byDay[key] || { day: key, mobile: 0, tablet: 0, desktop: 0, other: 0 };
      out.push({ day: key, mobile: d.mobile || 0, tablet: d.tablet || 0, desktop: d.desktop || 0, other: d.other || 0 });
    }
    return out;
  }
  function dxDayLabel(key) {
    var months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    var parts = key.split('-');
    return months[Number(parts[1]) - 1] + ' ' + Number(parts[2]);
  }
  function renderVisitsSection(s, entry) {
    var head = '<div class="dx-section-head"><h3>Visits</h3><span class="dx-section-sub">last 30 days · people only, no bots or previews</span></div>';
    if (entry.visitsError) return head + dxErrorBox(entry.visitsError, 'site-retry-visits', ' data-id="' + attr(s.id) + '"');
    if (!entry.visits) return head + '<div class="dx-loading">Loading visits…</div>';
    var report = entry.visits;
    var days = dxVisitDays(report);
    var totals = { mobile: 0, tablet: 0, desktop: 0, other: 0 };
    var max = 0;
    days.forEach(function(d) {
      var sum = d.mobile + d.tablet + d.desktop + d.other;
      d.total = sum;
      if (sum > max) max = sum;
      DX_DEVICES.forEach(function(dev) { totals[dev.id] += d[dev.id]; });
    });
    var total = days.reduce(function(a, d) { return a + d.total; }, 0);
    var lastAt = parseSqlDate(report.lastVisitAt);
    var limited = report.daysApplied && report.daysApplied < 30;
    var top = '<div class="dx-visits-top">' +
      '<div><div class="dx-visits-total">' + total.toLocaleString('en-US') + '</div><div class="dx-visits-k">visits</div></div>' +
      '<div><div class="dx-ver-label">' + (lastAt ? fmtAgo(lastAt) : 'never') + '</div><div class="dx-visits-k">last opened</div></div>' +
    '</div>';
    var note = limited ? '<div class="dx-note" style="margin-top:.5rem">Your plan keeps ' + report.daysApplied + ' days of visit history.' +
      (state.me.tier === 'free' && !SELF_HOSTED ? ' Pro keeps 400 days.' : '') + '</div>' : '';
    if (!total) {
      return head + top + dxEmpty('No visits yet' + (limited ? ' in the last ' + report.daysApplied + ' days' : ' in the last 30 days') + '. Share the link and visits show up here within a minute.') + note;
    }
    var bars = days.map(function(d) {
      var present = DX_DEVICES.filter(function(dev) { return d[dev.id] > 0; });
      var segs = present.map(function(dev, i) {
        var pct = (d[dev.id] / max) * 100;
        return '<span class="dx-seg-fill' + (i === present.length - 1 ? ' dx-top' : '') + '" style="height:calc(' + pct.toFixed(2) + '% - 2px);background:' + dev.color + '"></span>';
      }).join('');
      var label = dxDayLabel(d.day) + ': ' + d.total + ' visits' + (d.total ? ' (' + present.map(function(dev) { return d[dev.id] + ' ' + dev.label.toLowerCase(); }).join(', ') + ')' : '');
      return '<div class="dx-bar" tabindex="0" role="listitem" aria-label="' + attr(label) + '">' + segs +
        '<div class="dx-tip" aria-hidden="true"><b>' + escapeHtml(dxDayLabel(d.day)) + ' · ' + d.total + '</b>' +
          DX_DEVICES.map(function(dev) { return '<span><em style="font-style:normal">' + dev.label + '</em>' + d[dev.id] + '</span>'; }).join('') +
        '</div>' +
      '</div>';
    }).join('');
    var legend = '<div class="dx-legend">' + DX_DEVICES.map(function(dev) {
      return '<span><i class="dx-swatch" style="background:' + dev.color + '"></i>' + dev.label + ' <b>' + totals[dev.id] + '</b></span>';
    }).join('') + '</div>';
    var tableRows = days.filter(function(d) { return d.total > 0; }).reverse().map(function(d) {
      return '<tr><td>' + escapeHtml(dxDayLabel(d.day)) + '</td><td>' + d.mobile + '</td><td>' + d.tablet + '</td><td>' + d.desktop + '</td><td>' + d.other + '</td><td>' + d.total + '</td></tr>';
    }).join('');
    return head + top +
      '<div class="dx-chart" role="list" aria-label="Daily visits by device" style="grid-template-columns:repeat(' + days.length + ', minmax(0, 1fr))">' + bars + '</div>' +
      '<div class="dx-axis"><span>' + escapeHtml(dxDayLabel(days[0].day)) + '</span><span>today</span></div>' +
      legend +
      '<details class="dx-visits-table"><summary>Show as table</summary><table><thead><tr><th>Day</th><th>Mobile</th><th>Tablet</th><th>Desktop</th><th>Other</th><th>Total</th></tr></thead><tbody>' + tableRows + '</tbody></table></details>' +
      note;
  }
`;
