import type { Context } from 'hono';
import type { ActiveOrg, ApiKeyKind, Env, Org, OrgPlan, OrgRole, User } from '../types.js';

export const PERSONAL_ORG_PREFIX = 'porg_';
export const ORG_ROLES: readonly OrgRole[] = ['owner', 'admin', 'member'];
export const ORG_SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/;

const RESERVED_ORG_SLUGS = new Set([
  'admin', 'api', 'app', 'billing', 'dashboard', 'invites', 'me', 'new', 'org', 'orgs',
  'personal', 'root', 'settings', 'support', 'system', 'vanish', 'www',
]);

/** Personal org ids are derived from the user id so legacy rows can always be attributed. */
export function personalOrgId(userId: string): string {
  return `${PERSONAL_ORG_PREFIX}${userId}`;
}

export function personalOrgSlug(userId: string): string {
  return `~${userId}`;
}

export function isOrgRole(value: unknown): value is OrgRole {
  return typeof value === 'string' && (ORG_ROLES as readonly string[]).includes(value);
}

/** Owners and admins manage members, keys and billing. */
export function canManageOrg(role: OrgRole | null | undefined): boolean {
  return role === 'owner' || role === 'admin';
}

export function normalizeOrgSlug(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const slug = input.trim().toLowerCase();
  if (!ORG_SLUG_PATTERN.test(slug) || RESERVED_ORG_SLUGS.has(slug)) return null;
  return slug;
}

export function unlimitedOrgSlugs(env: Pick<Env, 'UNLIMITED_ORG_SLUGS'>): Set<string> {
  return new Set(
    (env.UNLIMITED_ORG_SLUGS ?? '')
      .split(',')
      .map(slug => slug.trim().toLowerCase())
      .filter(Boolean),
  );
}

/**
 * The plan an org is billed on, with UNLIMITED_ORG_SLUGS applied so a Stripe
 * webhook (or any other write) can never downgrade those orgs.
 */
export function effectiveOrgPlan(env: Pick<Env, 'UNLIMITED_ORG_SLUGS'>, org: { slug: string; plan: string | null }): OrgPlan {
  if (unlimitedOrgSlugs(env).has(org.slug.toLowerCase())) return 'unlimited';
  return toOrgPlan(org.plan);
}

export function toOrgPlan(value: string | null | undefined): OrgPlan {
  return value === 'pro' || value === 'unlimited' ? value : 'free';
}

/**
 * Org that owns a row. Rows written before orgs existed (org_id NULL) belong
 * to their creator's personal org; anonymous rows belong to nobody.
 */
export function resourceOrgId(row: { user_id: string | null; org_id?: string | null }): string | null {
  if (row.org_id) return row.org_id;
  return row.user_id ? personalOrgId(row.user_id) : null;
}

/** Any member of the owning org may read, update and delete the resource. */
export function orgOwnsResource(
  org: Pick<ActiveOrg, 'id'> | null | undefined,
  row: { user_id: string | null; org_id?: string | null },
): boolean {
  if (!org) return false;
  return resourceOrgId(row) === org.id;
}

/** Org id the current request acts for (null for anonymous requests). */
export function requestOrgId(c: Context): string | null {
  return c.get('org')?.id ?? null;
}

export function orgToJson(org: Pick<ActiveOrg, 'slug' | 'name' | 'plan' | 'personal'> & { role?: OrgRole | null }) {
  return {
    slug: org.slug,
    name: org.name,
    plan: org.plan,
    personal: org.personal,
    ...(org.role ? { role: org.role } : {}),
  };
}

interface ApiKeyLookupRow extends User {
  key_source?: string | null;
  key_kind?: string | null;
  key_org_id?: string | null;
  current_org_id?: string | null;
  org_id?: string | null;
  org_slug?: string | null;
  org_name?: string | null;
  org_plan?: string | null;
  org_personal?: number | null;
  org_role?: string | null;
}

export interface ResolvedApiKey {
  user: User;
  org: ActiveOrg;
  /** Plan as stored, before UNLIMITED_ORG_SLUGS; used to persist forced plans. */
  storedPlan: OrgPlan;
  keyKind: ApiKeyKind;
}

/**
 * Resolve an API key hash to (user, org, role).
 *
 * - Web (dashboard) keys follow users.current_org_id, defaulting to the
 *   personal org; if the user left that org they fall back to personal.
 * - Other keys are bound to api_keys.org_id (personal org when unset).
 *   A personal key bound to an org its user no longer belongs to stops
 *   working; a service key keeps working with the `member` role.
 */
export async function resolveApiKey(env: Env, keyHash: string): Promise<ResolvedApiKey | null> {
  const row = await env.DB.prepare(`
    SELECT u.id, u.github_id, u.email, u.github_username, u.tier,
           u.stripe_customer_id, u.stripe_subscription_id, u.created_at, u.updated_at,
           ak.source AS key_source, ak.kind AS key_kind, ak.org_id AS key_org_id,
           u.current_org_id AS current_org_id,
           o.id AS org_id, o.slug AS org_slug, o.name AS org_name, o.plan AS org_plan,
           o.personal AS org_personal, m.role AS org_role
    FROM api_keys ak JOIN users u ON ak.user_id = u.id
    LEFT JOIN orgs o ON o.id = CASE
      WHEN ak.source = 'web' THEN COALESCE(u.current_org_id, '${PERSONAL_ORG_PREFIX}' || u.id)
      ELSE COALESCE(ak.org_id, '${PERSONAL_ORG_PREFIX}' || u.id)
    END
    LEFT JOIN org_members m ON m.org_id = o.id AND m.user_id = u.id
    WHERE ak.key_hash = ? AND ak.revoked_at IS NULL
  `).bind(keyHash).first<ApiKeyLookupRow>();

  if (!row) return null;

  const user: User = {
    id: row.id,
    github_id: row.github_id,
    email: row.email,
    github_username: row.github_username,
    tier: row.tier,
    stripe_customer_id: row.stripe_customer_id,
    stripe_subscription_id: row.stripe_subscription_id,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
  const keyKind: ApiKeyKind = row.key_kind === 'service' ? 'service' : 'personal';
  const personalId = personalOrgId(user.id);
  const isWebKey = row.key_source === 'web';

  if (!row.org_id) {
    const boundElsewhere = !isWebKey && row.key_org_id && row.key_org_id !== personalId;
    if (boundElsewhere) return null; // bound org no longer exists
    return { user, org: syntheticPersonalOrg(user), storedPlan: toOrgPlan(user.tier), keyKind };
  }

  let role: OrgRole | null = isOrgRole(row.org_role) ? row.org_role : null;
  if (keyKind === 'service') {
    role = 'member';
  } else if (!role) {
    if (!isWebKey) return null;
    const personal = await getPersonalOrg(env, user);
    return { user, org: personal.org, storedPlan: personal.storedPlan, keyKind };
  }

  const storedPlan = toOrgPlan(row.org_plan);
  return {
    user,
    org: {
      id: row.org_id,
      slug: row.org_slug || row.org_id,
      name: row.org_name || row.org_slug || row.org_id,
      plan: effectiveOrgPlan(env, { slug: row.org_slug || '', plan: storedPlan }),
      personal: row.org_personal === 1,
      role,
    },
    storedPlan,
    keyKind,
  };
}

async function getPersonalOrg(env: Env, user: User): Promise<{ org: ActiveOrg; storedPlan: OrgPlan }> {
  const org = await env.DB.prepare(`
    SELECT id, slug, name, plan, personal FROM orgs WHERE id = ?
  `).bind(personalOrgId(user.id)).first<Pick<Org, 'id' | 'slug' | 'name' | 'plan' | 'personal'>>();
  if (!org) {
    return { org: syntheticPersonalOrg(user), storedPlan: toOrgPlan(user.tier) };
  }
  return {
    org: {
      id: org.id,
      slug: org.slug,
      name: org.name,
      plan: effectiveOrgPlan(env, org),
      personal: true,
      role: 'owner',
    },
    storedPlan: toOrgPlan(org.plan),
  };
}

/**
 * Personal org view built from the user row. Used when the personal org row
 * is not readable (it is created by migration/trigger for every user).
 */
function syntheticPersonalOrg(user: User): ActiveOrg {
  return {
    id: personalOrgId(user.id),
    slug: personalOrgSlug(user.id),
    name: user.github_username || user.email || 'Personal',
    plan: toOrgPlan(user.tier),
    personal: true,
    role: 'owner',
  };
}

/** Membership row for a user in an org addressed by slug ("personal" = own personal org). */
export async function findOrgForMember(
  env: Env,
  userId: string,
  slugOrAlias: string,
): Promise<(Org & { role: OrgRole }) | null> {
  const slug = slugOrAlias.trim();
  const byPersonalAlias = slug.toLowerCase() === 'personal';
  return env.DB.prepare(`
    SELECT o.id, o.slug, o.name, o.plan, o.personal, o.stripe_customer_id, o.stripe_subscription_id,
           o.created_at, o.updated_at, m.role
    FROM orgs o
    JOIN org_members m ON m.org_id = o.id AND m.user_id = ?
    WHERE ${byPersonalAlias ? 'o.id = ?' : 'o.slug = ?'}
  `).bind(userId, byPersonalAlias ? personalOrgId(userId) : slug).first<Org & { role: OrgRole }>();
}

/**
 * site_channels keeps its (user_id, channel) primary key for backward
 * compatibility, so one user cannot hold the same channel name in two orgs.
 * Returns true when writing (userId, orgId, channel) would silently replace
 * the user's live mapping in another org. Mappings whose site expired or was
 * deleted do not count (they are replaced).
 */
export async function channelClaimedInOtherOrg(
  env: Env,
  userId: string,
  orgId: string,
  channel: string,
): Promise<boolean> {
  const row = await env.DB.prepare(`
    SELECT 1 AS claimed
    FROM site_channels sc
    JOIN sites s ON s.id = sc.site_id
    WHERE sc.user_id = ? AND sc.channel = ?
      AND COALESCE(sc.org_id, '${PERSONAL_ORG_PREFIX}' || sc.user_id) != ?
      AND s.deleted_at IS NULL
      AND (s.expires_at IS NULL OR datetime(s.expires_at) > datetime('now'))
    LIMIT 1
  `).bind(userId, channel, orgId).first<{ claimed: number }>();
  return Boolean(row);
}
