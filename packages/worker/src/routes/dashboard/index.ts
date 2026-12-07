/**
 * Dashboard sections that live outside the main `routes/dashboard.ts` page.
 * The page inlines `dashboardModulesCss` at the end of its <style> and
 * `dashboardModulesScript` inside its client IIFE, then calls the mounted
 * renderers (renderOrgSwitcher, renderSiteDrawer, renderCollectionsPage,
 * renderMembersPage, renderOrgBillingNotice), plan helpers and the in-place
 * patch (patchChildren) that rerenderMain() uses.
 */
import { billingCss, billingScript } from './billing.js';
import { collectionsCss, collectionsScript } from './collections.js';
import { domPatchScript } from './dom-patch.js';
import { expiryCss, expiryScript } from './expiry.js';
import { membersCss, membersScript } from './members.js';
import { orgSwitcherCss, orgSwitcherScript } from './org-switcher.js';
import { plansCss, plansScript } from './plans.js';
import { presentationCss, presentationScript } from './presentation.js';
import { routingCss, routingScript } from './routing.js';
import { sharedCss, sharedScript } from './shared.js';
import { siteDrawerCss, siteDrawerScript } from './site-drawer.js';
import { versionsCss, versionsScript } from './versions.js';
import { visitsCss, visitsScript } from './visits.js';

const modules = [
  { css: sharedCss, script: sharedScript },
  { css: '', script: domPatchScript },
  { css: plansCss, script: plansScript },
  { css: orgSwitcherCss, script: orgSwitcherScript },
  { css: siteDrawerCss, script: siteDrawerScript },
  { css: presentationCss, script: presentationScript },
  { css: versionsCss, script: versionsScript },
  { css: visitsCss, script: visitsScript },
  { css: expiryCss, script: expiryScript },
  { css: routingCss, script: routingScript },
  { css: collectionsCss, script: collectionsScript },
  { css: membersCss, script: membersScript },
  { css: billingCss, script: billingScript },
];

export const dashboardModulesCss = modules.map(m => m.css).join('');
export const dashboardModulesScript = modules.map(m => m.script).join('');

/** Sidebar entries added by these modules (16×16 icon paths). */
export const DASHBOARD_NAV_ICONS = {
  collections: '<path d="M2 3h5v5H2V3zm7 0h5v5H9V3zM2 10h5v3H2v-3zm7 0h5v3H9v-3z"/>',
  members: '<path d="M6 3a2.5 2.5 0 1 1 0 5 2.5 2.5 0 0 1 0-5zm5 1a2 2 0 1 1 0 4 2 2 0 0 1 0-4zM1 13c0-2.2 2.2-4 5-4s5 1.8 5 4v1H1v-1zm11.5 1v-1c0-1.2-.5-2.3-1.3-3.1C13.4 10 15 11.3 15 13v1h-2.5z"/>',
};
