import { describe, expect, it } from 'vitest';
import worker from '../src/index.js';
import type { Env } from '../src/types.js';
import { TIER_LIMITS } from '../src/types.js';
import { dashboardModulesScript } from '../src/routes/dashboard/index.js';

type Renderers = {
  state: Record<string, any>;
  dx: Record<string, any>;
  renderSiteDrawer(site: Record<string, unknown>): string;
  renderPresentationSection(site: Record<string, unknown>, entry: Record<string, unknown>): string;
  renderVersionsSection(site: Record<string, unknown>, entry: Record<string, unknown>): string;
  renderVisitsSection(site: Record<string, unknown>, entry: Record<string, unknown>): string;
  renderExpirySection(site: Record<string, unknown>, entry: Record<string, unknown>): string;
  renderRoutingSection(site: Record<string, unknown>): string;
  renderCollectionsPage(): string;
  renderMembersPage(): string;
  renderOrgSwitcher(): string;
  renderOrgBillingNotice(): string;
  dxBillingOrgParam(prefix: string): string;
  dxCanManageBilling(): boolean;
  isPaidPlan(tier: string): boolean;
  planLabel(tier: string): string;
  dxSite(id: string): Record<string, unknown>;
  dxEmpty(text: string, command?: string, after?: string): string;
  DX_ACTIONS: Record<string, (el: unknown) => void>;
  DX_FORMS: Record<string, (form: unknown) => void>;
  fetched: string[];
  requests: Array<{ path: string; method: string; body: any }>;
  listeners: Record<string, Array<(e: unknown) => void>>;
};

/**
 * Runs the real module client code (the string the dashboard inlines) with
 * the host page helpers it relies on, then calls its renderers directly.
 */
function loadModules(me: Record<string, unknown>, sites: Array<Record<string, unknown>> = []): Renderers {
  const host = `
    var fetched = [];
    var requests = [];
    var SELF_HOSTED = false;
    var TIER_LIMITS = ${JSON.stringify(TIER_LIMITS)};
    var state = { me: me, sites: sites, section: 'sites', sitesOpen: {} };
    var rootEl = {};
    var listeners = {};
    var document = { addEventListener: function(type, fn) { (listeners[type] = listeners[type] || []).push(fn); }, querySelector: function() { return null; }, querySelectorAll: function() { return []; } };
    var window = { addEventListener: function() {} };
    function MutationObserver() { this.observe = function() {}; }
    function setTimeout(fn) { fn(); }
    function apiFetch(path, opts) {
      fetched.push(path);
      requests.push({ path: path, method: (opts && opts.method) || 'GET', body: opts && opts.body ? JSON.parse(opts.body) : null });
      return new Promise(function() {});
    }
    function siteStatus(s) { return s.hasExpiry && s.expires - Date.now() < 6 * 3600 * 1000 ? 'expiring' : 'live'; }
    function escapeHtml(s) { return s == null ? '' : String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
    function attr(s) { return escapeHtml(s); }
    function fmtBytes(b) { return b + ' B'; }
    function fmtAgo(ts) { return ts == null ? 'never' : 'ago'; }
    function fmtDate(ts) { return ts == null ? '—' : new Date(ts).toISOString().slice(0, 10); }
    function fmtTimeUntil() { return 'soon'; }
    function countdownAttr() { return ''; }
    function parseSqlDate(s) { return s ? Date.parse(String(s).indexOf('T') === -1 ? String(s).replace(' ', 'T') + 'Z' : s) : null; }
    function toast() {}
    function openConfirm() {}
    function rerenderMain() {}
    function render() {}
    function fetchAll() { return Promise.resolve(); }
    function normalizeSite(s) { return s; }
    function refreshTimerBuckets() {}
  `;
  const exported = [
    'state', 'dx', 'renderSiteDrawer', 'renderPresentationSection', 'renderVersionsSection', 'renderVisitsSection',
    'renderExpirySection', 'renderRoutingSection', 'renderCollectionsPage', 'renderMembersPage', 'renderOrgSwitcher',
    'renderOrgBillingNotice', 'dxBillingOrgParam', 'dxCanManageBilling', 'isPaidPlan', 'planLabel', 'dxSite', 'fetched',
    'dxEmpty', 'DX_ACTIONS', 'DX_FORMS', 'requests', 'listeners',
  ];
  const factory = new Function('me', 'sites', host + dashboardModulesScript + `return { ${exported.map(n => `${n}: ${n}`).join(', ')} };`);
  return factory(me, sites) as Renderers;
}

const SITE = {
  id: 'site1',
  name: 'demo',
  slug: 'launch-deck',
  url: 'https://launch-deck.vanish.sh',
  root_path: 'index.html',
  draft: false,
  expired: false,
  hasExpiry: true,
  expires: Date.now() + 5 * 86400000,
  settings: { presentation: 'mobile', cleanUrls: true, spaFallback: true, rewrites: [{ source: '/docs/*', destination: '/index.html' }], notFoundPath: '404.html', keepUntil: null },
};

const PRO_ME = {
  id: 'u1',
  username: 'alice',
  tier: 'pro',
  key_kind: 'personal',
  org: { slug: '~u1', name: 'alice', plan: 'pro', personal: true },
  orgs: [
    { slug: '~u1', name: 'alice', plan: 'pro', personal: true, role: 'owner', current: true },
    { slug: 'tvc', name: 'The Vibe Company', plan: 'unlimited', personal: false, role: 'member', current: false },
  ],
  billing: {
    has_billing_account: true,
    can_manage: true,
    org: '~u1',
    orgs: [
      { slug: '~u1', personal: true, plan: 'pro', can_manage: true, has_billing_account: true, current: true },
      { slug: 'tvc', personal: false, plan: 'unlimited', can_manage: false, has_billing_account: false, current: false },
    ],
  },
};

describe('dashboard modules', () => {
  it('inlines the module script and styles into a dashboard page whose script parses', async () => {
    const html = await fetchDashboardHtml();
    const script = html.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/)?.[1];

    expect(script).toBeDefined();
    expect(() => new Function(script as string)).not.toThrow();
    expect(html).toContain('function renderSiteDrawer(s)');
    expect(html).toContain('.dx-drawer {');
    expect(html).toContain("case 'collections': return renderCollectionsPage();");
    expect(html).toContain("case 'members': return renderMembersPage();");
    expect(html).toContain("{ id: 'collections', label: 'Collections'");
    expect(html).toContain("{ id: 'members', label: 'Members'");
    expect(html).toContain('renderOrgSwitcher() +');
    expect(html).toContain('renderSiteDrawer(s) +');
    expect(html).toContain('renderOrgBillingNotice() +');
    expect(html).not.toContain('${');
  });

  it('styles every module with defined Half-life tokens only', async () => {
    const html = await fetchDashboardHtml();
    const css = html.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? '';
    const defined = new Set([...css.matchAll(/(--[a-z0-9-]+)\s*:/g)].map(m => m[1]));
    const used = new Set([...css.matchAll(/var\((--[a-z0-9-]+)/g)].map(m => m[1]));
    // --dx-s is the preview scale, set inline by the client with a fallback.
    const undefinedTokens = [...used].filter(name => !defined.has(name) && name !== '--dx-s');

    expect(undefinedTokens).toEqual([]);
    expect(css).toContain('--paper: #f3efe7');
    expect(css).not.toMatch(/var\(--(foreground|muted-foreground|border|muted|input|primary|shadow-sm|shadow-md|destructive-text|sidebar-border)\)/);
    // Vermilion stays for time: no visits series reuses an orange.
    expect(html).not.toContain('#eb6834');
  });

  it('bills the org selected in the switcher and hides upgrades on the unlimited plan', async () => {
    const html = await fetchDashboardHtml();

    expect(html).toContain("apiFetch('/billing/checkout?tier=' + encodeURIComponent(targetTier) + dxBillingOrgParam('&')");
    expect(html).toContain("apiFetch('/billing/portal' + dxBillingOrgParam('?')");
    expect(html).toContain("if (SELF_HOSTED || me.tier === 'unlimited') return '';");
    expect(html).toContain('var currentName = planLabel(me.tier);');
    expect(html).toContain('if (isPaidPlan(me.tier)) {');
    expect(html).toContain('var isPro = state.me && isPaidPlan(state.me.tier);');
    expect(html).not.toContain("me.tier === 'pro' ? 'Pro' : me.tier === 'free' ? 'Free' : 'Anonymous'");

    const unlimited = loadModules({ ...PRO_ME, tier: 'unlimited', org: { slug: 'tvc', name: 'The Vibe Company', plan: 'unlimited', personal: false }, billing: { ...PRO_ME.billing, org: 'tvc' } });
    expect(unlimited.isPaidPlan('unlimited')).toBe(true);
    expect(unlimited.planLabel('unlimited')).toBe('Illimité / Unlimited');
    expect(unlimited.dxBillingOrgParam('&')).toBe('&org=tvc');
    expect(unlimited.dxCanManageBilling()).toBe(false);
    expect(unlimited.renderOrgBillingNotice()).toContain('Billing for <strong>The Vibe Company</strong>');
    expect(unlimited.renderOrgBillingNotice()).toContain('Illimité / Unlimited');

    const pro = loadModules(PRO_ME);
    expect(pro.dxCanManageBilling()).toBe(true);
    expect(pro.dxBillingOrgParam('?')).toBe('?org=~u1');
  });

  it('renders the org switcher with every org and the current one selected', () => {
    const m = loadModules(PRO_ME);
    const html = m.renderOrgSwitcher();

    expect(html).toContain('data-dx-change="org-switch"');
    expect(html).toContain('<option value="~u1" selected>Personal · @alice</option>');
    expect(html).toContain('<option value="tvc">The Vibe Company</option>');

    const service = loadModules({ ...PRO_ME, key_kind: 'service', orgs: [] });
    expect(service.renderOrgSwitcher()).not.toContain('<select');
  });

  it('composes the site drawer and lazily loads versions, visits and health', () => {
    const m = loadModules(PRO_ME, [SITE]);
    const html = m.renderSiteDrawer(SITE);

    expect(html).toContain('<h3>Presentation</h3>');
    expect(html).toContain('<h3>Versions</h3>');
    expect(html).toContain('<h3>Visits</h3>');
    expect(html).toContain('<h3>Expiry</h3>');
    expect(html).toContain('<h3>Routing</h3>');
    expect(html).toContain('Loading versions…');
    expect(html).toContain('Loading visits…');
    expect(m.fetched).toEqual(['/sites/site1/versions', '/sites/site1/visits?days=30', '/sites/site1/health']);

    const draft = m.renderSiteDrawer({ ...SITE, draft: true });
    expect(draft).toContain('Publish this draft');
    expect(draft).not.toContain('<h3>Versions</h3>');
  });

  it('marks the saved presentation and previews the raw page in that device frame', () => {
    const m = loadModules(PRO_ME, [SITE]);
    const html = m.renderPresentationSection(SITE, m.dxSite('site1'));

    expect(html).toContain('data-presentation="mobile" aria-pressed="true"');
    expect(html).toContain('data-presentation="desktop" aria-pressed="false"');
    expect(html).toContain('data-device="mobile" data-w="390" data-h="844"');
    expect(html).toContain('src="https://launch-deck.vanish.sh?frame=0"');
    expect(html).toContain('sandbox="allow-scripts"');

    const pending = m.renderPresentationSection(SITE, { ...m.dxSite('site1'), presentationPending: 'tablet' });
    expect(pending).toContain('data-device="tablet"');
    expect(pending).toContain('Saving…');

    const anonymous = loadModules({ ...PRO_ME, tier: 'anonymous' }, [SITE]);
    expect(anonymous.renderPresentationSection(SITE, anonymous.dxSite('site1'))).toContain('data-presentation="mobile" aria-pressed="true" disabled');
  });

  it('lists versions with a rollback action except on the live one, plus empty and error states', () => {
    const m = loadModules(PRO_ME, [SITE]);
    const entry = m.dxSite('site1');
    entry.versions = {
      currentVersion: 2,
      versionsKept: 20,
      versions: [
        { number: 2, rootPath: 'index.html', sizeBytes: 10, fileCount: 1, createdAt: '2026-12-01 10:00:00', label: null, current: true },
        { number: 1, rootPath: 'index.html', sizeBytes: 9, fileCount: 1, createdAt: '2026-11-30 10:00:00', label: null, current: false },
      ],
    };
    const html = m.renderVersionsSection(SITE, entry);
    expect(html).toContain('2 kept · up to 20 on your plan');
    expect(html).toContain('data-dx="site-rollback" data-id="site1" data-number="1"');
    expect(html).not.toContain('data-number="2"');

    entry.versions = { currentVersion: null, versionsKept: 20, versions: [] };
    expect(m.renderVersionsSection(SITE, entry)).toContain('No versions yet.');

    entry.versionsError = 'Site not found';
    const error = m.renderVersionsSection(SITE, entry);
    expect(error).toContain('role="alert"');
    expect(error).toContain('data-dx="site-retry-versions"');
  });

  it('draws one stacked bar per day with totals by device, and an empty state', () => {
    const m = loadModules(PRO_ME, [SITE]);
    const entry = m.dxSite('site1');
    const today = new Date().toISOString().slice(0, 10);
    entry.visits = {
      total: 9,
      lastVisitAt: '2026-12-06T08:00:00.000Z',
      daysApplied: 30,
      byDay: [{ day: today, mobile: 4, tablet: 1, desktop: 3, other: 1 }],
    };
    const html = m.renderVisitsSection(SITE, entry);

    expect(html.match(/class="dx-bar"/g)).toHaveLength(30);
    expect(html).toContain('<div class="dx-visits-total">9</div>');
    expect(html).toContain('Mobile <b>4</b>');
    expect(html).toContain('Desktop <b>3</b>');
    expect(html).toContain('9 visits (4 mobile, 1 tablet, 3 desktop, 1 other)');
    expect(html).toContain('<summary>Show as table</summary>');

    entry.visits = { total: 0, lastVisitAt: null, daysApplied: 7, byDay: [] };
    const empty = m.renderVisitsSection(SITE, entry);
    expect(empty).toContain('No visits yet in the last 7 days');
    expect(empty).toContain('Your plan keeps 7 days of visit history.');
    expect(empty).not.toContain('class="dx-bar"');
  });

  it('offers keep-until within the plan limit and "never" only on unlimited', () => {
    const pro = loadModules(PRO_ME, [SITE]);
    const html = pro.renderExpirySection(SITE, pro.dxSite('site1'));
    expect(html).toContain('data-dx-form="site-extend"');
    expect(html).toMatch(/max="\d{4}-\d{2}-\d{2}"/);
    expect(html).not.toContain('site-keep-forever');

    const unlimited = loadModules({ ...PRO_ME, tier: 'unlimited' }, [SITE]);
    const u = unlimited.renderExpirySection(SITE, unlimited.dxSite('site1'));
    expect(u).toContain('data-dx="site-keep-forever"');
    expect(u).not.toContain(' max="');
    expect(u).toContain('No limit on your plan.');
  });

  it('summarises routing read-only', () => {
    const m = loadModules(PRO_ME, [SITE]);
    const html = m.renderRoutingSection(SITE);
    expect(html).toContain('read-only');
    expect(html).toContain('On · unknown paths serve the root file');
    expect(html).toContain('<code>/docs/*</code> → <code>/index.html</code>');
    expect(html).toContain('<code>404.html</code>');
  });

  it('escapes every part of an inline empty state', () => {
    const m = loadModules(PRO_ME, [SITE]);
    const html = m.dxEmpty('<img src=x onerror=alert(1)>', 'vanish site "<b>"', '& done');
    expect(html).toBe('<div class="dx-inline-empty">&lt;img src=x onerror=alert(1)&gt; <code>vanish site &quot;&lt;b&gt;&quot;</code> &amp; done</div>');

    const entry = m.dxSite('site1');
    entry.versions = { currentVersion: null, versionsKept: 20, versions: [] };
    const hostile = { ...SITE, id: '<script>x</script>' };
    const empty = m.renderVersionsSection(hostile, entry);
    expect(empty).toContain('<code>vanish site ./demo --update &lt;script&gt;x&lt;/script&gt;</code>');
    expect(empty).not.toContain('<script>');
  });

  it('only warns that plan changes reach everyone in a team organization', () => {
    const personal = loadModules(PRO_ME);
    expect(personal.renderOrgBillingNotice()).toBe('');

    const teamMe = {
      ...PRO_ME,
      tier: 'pro',
      org: { slug: 'acme', name: 'Acme', plan: 'pro', personal: false },
      orgs: [...PRO_ME.orgs, { slug: 'acme', name: 'Acme', plan: 'pro', personal: false, role: 'owner', current: true }],
      billing: { ...PRO_ME.billing, org: 'acme', orgs: [...PRO_ME.billing.orgs, { slug: 'acme', personal: false, plan: 'pro', can_manage: true, has_billing_account: true, current: true }] },
    };
    const team = loadModules(teamMe);
    expect(team.renderOrgBillingNotice()).toContain('Billing for <strong>Acme</strong>');
    expect(team.renderOrgBillingNotice()).toContain('Changes here apply to everyone in this organization.');

    const unlimitedPersonal = loadModules({ ...PRO_ME, tier: 'unlimited' });
    expect(unlimitedPersonal.renderOrgBillingNotice()).toContain('This plan is assigned by Vanish.');
    expect(unlimitedPersonal.renderOrgBillingNotice()).not.toContain('everyone in this organization');
  });

  it('reorders collection sites and edits their labels through PATCH /collections/:id', () => {
    const m = loadModules(PRO_ME, [SITE]);
    const col = {
      id: 'col1', slug: 'review', title: 'Review <b>', url: 'https://review.vanish.sh', createdAt: '2026-12-01 10:00:00',
      expiresAt: null, expired: false, siteCount: 3, liveSiteCount: 2,
      sites: [
        { siteId: 's1', slug: 'alpha', name: 'a', label: 'Home page', expired: false, deleted: false },
        { siteId: 's2', slug: 'beta', name: 'b', label: null, expired: false, deleted: false },
        { siteId: 's3', slug: '<img src=x onerror=alert(1)>', name: 'c', label: null, expired: true, deleted: false },
      ],
    };
    m.dx.collections = { loading: false, loaded: true, error: '', list: [col], createPending: false, createError: '', draft: { title: '', sites: [] }, pending: {}, errors: {}, editing: null };
    const html = m.renderCollectionsPage();

    expect(html).toContain('aria-label="Sites in Review &lt;b&gt;, in gallery order"');
    expect(html).toMatch(/data-dx="collection-move" data-dir="up" data-id="col1" data-site="s1" aria-label="Move Home page up" disabled>/);
    expect(html).toMatch(/data-dx="collection-move" data-dir="down" data-id="col1" data-site="s3"[^>]* disabled>/);
    expect(html).toMatch(/data-dx="collection-move" data-dir="up" data-id="col1" data-site="s2" aria-label="Move beta up">/);
    expect(html).toContain('<code>alpha</code>');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('no longer live');
    expect(html).not.toContain('<img');

    const attrs = (values: Record<string, string>) => ({ getAttribute: (name: string) => values[name] ?? null, disabled: false });
    m.DX_ACTIONS['collection-move'](attrs({ 'data-id': 'col1', 'data-site': 's3', 'data-dir': 'up' }));
    expect(m.requests.at(-1)).toEqual({ path: '/collections/col1', method: 'PATCH', body: { reorder: ['s1', 's3', 's2'] } });
    expect(m.dx.collections.pending.col1).toBe(true);
    expect(m.renderCollectionsPage()).toMatch(/data-dx="collection-move" data-dir="down" data-id="col1" data-site="s1"[^>]* disabled>/);

    m.dx.collections.pending = {};
    m.DX_ACTIONS['collection-label-edit'](attrs({ 'data-id': 'col1', 'data-site': 's1' }));
    const editing = m.renderCollectionsPage();
    expect(editing).toContain('data-dx-form="collection-label" data-id="col1" data-site="s1"');
    expect(editing).toContain('placeholder="alpha" value="Home page"');

    const form = (label: string) => ({
      getAttribute: (name: string) => ({ 'data-id': 'col1', 'data-site': 's1' } as Record<string, string>)[name] ?? null,
      querySelector: () => ({ value: label }),
    });
    m.DX_FORMS['collection-label'](form('  Landing  '));
    expect(m.requests.at(-1)).toEqual({ path: '/collections/col1', method: 'PATCH', body: { labels: { s1: 'Landing' } } });

    m.dx.collections.pending = {};
    m.DX_FORMS['collection-label'](form('   '));
    expect(m.requests.at(-1)).toEqual({ path: '/collections/col1', method: 'PATCH', body: { labels: { s1: null } } });

    // Typed text survives a redraw triggered by another collection action.
    m.dx.collections.pending = {};
    m.DX_ACTIONS['collection-label-edit'](attrs({ 'data-id': 'col1', 'data-site': 's2' }));
    const typed = { name: 'label', value: 'Half typed', form: { getAttribute: () => 'collection-label' } };
    m.listeners.input.forEach(fn => fn({ target: typed }));
    expect(m.renderCollectionsPage()).toContain('placeholder="beta" value="Half typed"');
    const title = { name: 'title', value: 'Draft title', form: { getAttribute: () => 'collection-create' } };
    m.listeners.input.forEach(fn => fn({ target: title }));
    expect(m.renderCollectionsPage()).toContain('value="Draft title"');

    m.DX_ACTIONS['collection-label-cancel'](attrs({}));
    expect(m.dx.collections.editing).toBeNull();
  });

  it('keys the drawer and the preview so in-place re-renders keep the iframe', () => {
    const m = loadModules(PRO_ME, [SITE]);
    const html = m.renderSiteDrawer(SITE);
    expect(html).toContain('class="dx-drawer" data-key="drawer-site1"');
    expect(html).toContain('data-dx-preview data-key="preview-site1"');
    expect(html).toContain('<iframe data-dx-preview-site="site1" src="https://launch-deck.vanish.sh?frame=0"');
  });

  it('loads collections for the current org and renders empty, list and error states', () => {
    const m = loadModules(PRO_ME, [SITE]);
    expect(m.renderCollectionsPage()).toContain('loading collections…');

    m.dx.collections = { loading: false, loaded: true, error: '', list: [], createPending: false, createError: 'Slug taken', draft: { title: 'Review', sites: ['site1'] }, pending: {}, errors: {} };
    const empty = m.renderCollectionsPage();
    expect(empty).toContain('no collections yet');
    expect(empty).toContain('value="site1" checked');
    expect(empty).toContain('value="Review"');
    expect(empty).toContain('Slug taken');

    m.dx.collections.list = [{
      id: 'col1', slug: 'review', title: 'Review', url: 'https://review.vanish.sh', createdAt: '2026-12-01 10:00:00',
      expiresAt: null, expired: false, siteCount: 1, liveSiteCount: 1,
      sites: [{ siteId: 'site1', slug: 'launch-deck', name: 'demo', label: null, expired: false }],
    }];
    const list = m.renderCollectionsPage();
    expect(list).toContain('data-dx="collection-remove" data-id="col1" data-site="site1"');
    expect(list).toContain('data-dx="collection-delete" data-id="col1"');
    expect(list).toContain('1 of 1 sites live');

    m.dx.collections.error = 'Authentication required';
    expect(m.renderCollectionsPage()).toContain('data-dx="collections-retry"');
  });

  it('shows the personal-space empty state, and team management for owners only', () => {
    const personal = loadModules(PRO_ME);
    personal.renderMembersPage();
    personal.dx.org.org = { slug: '~u1', name: 'alice', personal: true, role: 'owner' };
    personal.dx.org.loaded = true;
    const solo = personal.renderMembersPage();
    expect(solo).toContain('Your personal space is just you.');
    expect(solo).toContain('data-dx-form="org-create"');

    const teamMe = { ...PRO_ME, org: { slug: 'tvc', name: 'The Vibe Company', plan: 'unlimited', personal: false } };
    const owner = loadModules({ ...teamMe, orgs: [{ ...PRO_ME.orgs[1], role: 'owner' }] });
    owner.renderMembersPage();
    Object.assign(owner.dx.org, {
      loaded: true,
      org: { slug: 'tvc', name: 'The Vibe Company', personal: false, role: 'owner' },
      members: [
        { user_id: 'u1', username: 'alice', role: 'owner', joined_at: '2026-12-01 10:00:00' },
        { user_id: 'u2', username: 'bob', role: 'member', joined_at: '2026-12-01 10:00:00' },
      ],
      invites: [{ id: 'inv1', email: 'carol@example.com', role: 'member', expires_at: '2026-12-13T00:00:00.000Z' }],
      keys: [{ prefix: 'vnsh_abcdefghij', name: 'ci', kind: 'service', revoked: false, last_used_at: null }],
    });
    const team = owner.renderMembersPage();
    expect(team).toContain('data-dx-form="org-invite"');
    expect(team).toContain('data-dx-change="member-role" data-user="u2"');
    expect(team).toContain('data-dx="member-remove" data-user="u1" data-name="alice" data-self="1"');
    expect(team).toContain('data-dx="invite-revoke" data-invite="inv1"');
    expect(team).toContain('data-dx-form="skey-create"');
    expect(team).toContain('data-dx="skey-revoke" data-prefix="vnsh_abcdefghij"');
    expect(team).toContain('<option value="owner">owner</option>');
    owner.dx.org.inviteDraft = { who: 'dave@example.com', role: 'admin' };
    owner.dx.org.inviteError = 'invite failed';
    const retained = owner.renderMembersPage();
    expect(retained).toContain('value="dave@example.com"');
    expect(retained).toContain('<option value="admin" selected>admin</option>');
    expect(retained).toContain('invite failed');
    expect(owner.fetched).toContain('/orgs/tvc');

    const member = loadModules({ ...teamMe });
    member.renderMembersPage();
    Object.assign(member.dx.org, { loaded: true, org: { slug: 'tvc', name: 'The Vibe Company', personal: false, role: 'member' }, members: owner.dx.org.members });
    const readOnly = member.renderMembersPage();
    expect(readOnly).toContain('Owners and admins manage invites');
    expect(readOnly).not.toContain('data-dx-form="org-invite"');
    expect(readOnly).not.toContain('data-dx-change="member-role"');

    member.dx.org.error = 'Org not found';
    expect(member.renderMembersPage()).toContain('data-dx="org-retry"');
  });
});

async function fetchDashboardHtml(): Promise<string> {
  const response = await worker.fetch(new Request('https://vanish.sh/dashboard'), {
    DB: { prepare: () => { throw new Error('DB should not be used'); } } as unknown as D1Database,
    BUCKET: {} as R2Bucket,
    BASE_URL: 'https://vanish.sh',
    SELF_HOSTED: 'false',
    DEFAULT_TIER: 'free',
  } as Env, {
    waitUntil: () => undefined,
    passThroughOnException: () => undefined,
  } as unknown as ExecutionContext);

  expect(response.status).toBe(200);
  return response.text();
}
