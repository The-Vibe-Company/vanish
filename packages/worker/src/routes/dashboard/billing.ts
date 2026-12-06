/**
 * Org billing: the Plan page bills the org selected in the switcher. Checkout
 * and the Stripe portal get `?org=<slug>`, and `/me` billing.orgs[] tells
 * whether the caller may manage that org's billing (owners and admins).
 */

export const billingCss = `
.dx-billing-org { display: flex; align-items: center; justify-content: space-between; gap: .5rem 1rem; flex-wrap: wrap; padding: .9rem 1.15rem; margin-bottom: 1rem; border: 1px solid var(--rule); border-radius: var(--radius); background: var(--card); font-size: .875rem; color: var(--ink); }
.dx-billing-org > div:first-child { display: flex; align-items: center; gap: .5rem; flex-wrap: wrap; min-width: 0; }
.dx-billing-org strong { font-weight: 600; }
`;

export const billingScript = String.raw`
  function dxBillingOrg() {
    var me = state.me;
    var slug = me && me.org && me.org.slug;
    var orgs = (me && me.billing && me.billing.orgs) || [];
    return orgs.find(function(o) { return o.slug === slug; }) || null;
  }
  function dxCanManageBilling() {
    var b = dxBillingOrg();
    if (b) return Boolean(b.can_manage);
    return Boolean(state.me && state.me.billing && state.me.billing.can_manage);
  }
  function dxHasBillingAccount() {
    var b = dxBillingOrg();
    if (b) return Boolean(b.has_billing_account);
    return Boolean(state.me && state.me.billing && state.me.billing.has_billing_account);
  }
  // Query suffix for /billing/checkout?tier=…(&org=) and /billing/portal(?org=).
  function dxBillingOrgParam(prefix) {
    var slug = state.me && state.me.org && state.me.org.slug;
    return slug ? prefix + 'org=' + encodeURIComponent(slug) : '';
  }
  // Mounted at the top of the Plan page.
  function renderOrgBillingNotice() {
    if (SELF_HOSTED) return '';
    var current = dxCurrentOrg();
    if (!current) return '';
    var unlimited = state.me.tier === 'unlimited';
    // A personal space is just you: there is no one else to warn or defer to.
    if (current.personal && !unlimited) return '';
    var text = unlimited
      ? 'This plan is assigned by Vanish. Nothing to pay, no limits to upgrade.'
      : dxCanManageBilling()
        ? 'Changes here apply to everyone in this organization.'
        : 'Only owners and admins of this organization can change its plan.';
    return '<div class="dx-billing-org"><div>Billing for <strong>' + escapeHtml(dxOrgName(current)) + '</strong> · ' + planTag(state.me.tier) + '</div>' +
      '<div class="dx-visits-k">' + escapeHtml(text) + '</div></div>';
  }
`;
