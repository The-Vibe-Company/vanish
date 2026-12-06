/**
 * Plan helpers: the `unlimited` org plan (assigned by ops, never sold) gets
 * every Pro feature, its own label and never an upgrade prompt.
 */

export const plansCss = `
.tier-unlimited { background: var(--primary); color: var(--primary-foreground); border-color: var(--primary); text-transform: none; }
`;

export const plansScript = String.raw`
  function isPaidPlan(tier) { return tier === 'pro' || tier === 'unlimited'; }
  function planLabel(tier) {
    if (tier === 'unlimited') return 'Illimité / Unlimited';
    if (tier === 'pro') return 'Pro';
    if (tier === 'free') return 'Free';
    return 'Anonymous';
  }
  function planTag(tier) {
    return '<span class="tier-tag tier-' + attr(tier) + '">' + escapeHtml(tier === 'unlimited' ? planLabel(tier) : tier) + '</span>';
  }
`;
