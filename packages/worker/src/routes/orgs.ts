import { Hono } from 'hono';
import type { Context } from 'hono';
import { nanoid } from 'nanoid';
import type { Env, Org, OrgRole, User } from '../types.js';
import { hashApiKey } from '../lib/api-key.js';
import { structuredError } from '../lib/api-response.js';
import {
  canManageOrg,
  effectiveOrgPlan,
  findOrgForMember,
  isOrgRole,
  normalizeOrgSlug,
  orgToJson,
  unlimitedOrgSlugs,
} from '../lib/orgs.js';

const INVITE_TOKEN_PREFIX = 'vnsi_';
const INVITE_DEFAULT_DAYS = 7;
const INVITE_MAX_DAYS = 30;
const MAX_OWNED_TEAM_ORGS = 10;

const orgs = new Hono<{ Bindings: Env }>();
type AppContext = Context<{ Bindings: Env }>;
type MemberOrg = Org & { role: OrgRole };

interface MemberRow {
  user_id: string;
  github_username: string | null;
  email: string | null;
  role: OrgRole;
  created_at: string;
}

interface InviteRow {
  id: string;
  org_id: string;
  email: string | null;
  github_username: string | null;
  role: OrgRole;
  invited_by: string | null;
  expires_at: string;
  accepted_at: string | null;
  /** Current role of the inviter in the org (null once they left). */
  inviter_role?: OrgRole | null;
}

/**
 * Org management needs a person behind the key: service keys act for the org
 * as a plain member and cannot manage orgs, members, invites or keys.
 */
export function requirePersonalCaller(c: AppContext):
  | { ok: true; user: User }
  | { ok: false; response: Response } {
  const user = c.get('user');
  if (!user) {
    return { ok: false, response: c.json(structuredError('auth_required', 'Authentication required', 401, { hint: 'Run: vanish login' }), 401) };
  }
  if (c.get('apiKeyKind') === 'service') {
    return { ok: false, response: c.json(structuredError('service_key_forbidden', 'Service keys cannot manage orgs or keys', 403), 403) };
  }
  return { ok: true, user };
}

/** GET /orgs — orgs the caller belongs to. */
orgs.get('/orgs', async (c) => {
  const caller = requirePersonalCaller(c);
  if (!caller.ok) return caller.response;

  return c.json({
    orgs: await listMemberOrgsJson(c.env, caller.user.id, c.get('org')?.id ?? null),
    current: c.get('org')?.slug ?? null,
  });
});

/** POST /orgs — create a team org; the caller becomes its owner. */
orgs.post('/orgs', async (c) => {
  const caller = requirePersonalCaller(c);
  if (!caller.ok) return caller.response;

  const payload = await readJsonObject(c.req.raw);
  if (!payload) return c.json(structuredError('invalid_json', 'Invalid JSON body', 400), 400);

  const slug = normalizeOrgSlug(payload.slug);
  if (!slug) {
    return c.json(structuredError(
      'invalid_org_slug',
      'Org slug must be 1-39 lowercase letters, numbers or hyphens and not a reserved name',
      400,
    ), 400);
  }
  if (unlimitedOrgSlugs(c.env).has(slug)) {
    return c.json(structuredError('org_slug_taken', `Org "${slug}" already exists`, 409), 409);
  }
  const name = typeof payload.name === 'string' && payload.name.trim()
    ? payload.name.trim().slice(0, 80)
    : slug;

  const owned = await c.env.DB.prepare(`
    SELECT COUNT(*) AS count FROM org_members m JOIN orgs o ON o.id = m.org_id
    WHERE m.user_id = ? AND m.role = 'owner' AND o.personal = 0
  `).bind(caller.user.id).first<{ count: number }>();
  if ((owned?.count ?? 0) >= MAX_OWNED_TEAM_ORGS) {
    return c.json(structuredError('org_limit_exceeded', `You can own at most ${MAX_OWNED_TEAM_ORGS} orgs`, 409), 409);
  }

  const id = `org_${nanoid(16)}`;
  try {
    await c.env.DB.batch([
      c.env.DB.prepare(`
        INSERT INTO orgs (id, slug, name, plan, personal) VALUES (?, ?, ?, 'free', 0)
      `).bind(id, slug, name),
      c.env.DB.prepare(`
        INSERT INTO org_members (org_id, user_id, role) VALUES (?, ?, 'owner')
      `).bind(id, caller.user.id),
    ]);
  } catch (error) {
    if (error instanceof Error && /UNIQUE/i.test(error.message)) {
      return c.json(structuredError('org_slug_taken', `Org "${slug}" already exists`, 409), 409);
    }
    throw error;
  }

  const org = await findOrgForMember(c.env, caller.user.id, slug);
  return c.json({ org: org ? memberOrgJson(c.env, org) : { slug, name, plan: 'free', personal: false, role: 'owner' } }, 201);
});

/** POST /orgs/invites/accept — join an org with an invite token. */
orgs.post('/orgs/invites/accept', async (c) => {
  const caller = requirePersonalCaller(c);
  if (!caller.ok) return caller.response;

  const payload = await readJsonObject(c.req.raw);
  const token = typeof payload?.token === 'string' ? payload.token.trim() : '';
  if (!token.startsWith(INVITE_TOKEN_PREFIX)) {
    return c.json(structuredError('invalid_invite', 'A valid invite token is required', 400), 400);
  }

  const invite = await c.env.DB.prepare(`
    SELECT i.id, i.org_id, i.email, i.github_username, i.role, i.invited_by, i.expires_at, i.accepted_at,
           m.role AS inviter_role
    FROM org_invites i
    LEFT JOIN org_members m ON m.org_id = i.org_id AND m.user_id = i.invited_by
    WHERE i.token_hash = ?
  `).bind(await hashApiKey(token)).first<InviteRow>();
  if (!invite) {
    return c.json(structuredError('invite_not_found', 'Invite not found', 404), 404);
  }
  if (invite.accepted_at) {
    return c.json(structuredError('invite_already_used', 'This invite has already been used', 409), 409);
  }
  if (new Date(invite.expires_at).getTime() <= Date.now()) {
    return c.json(structuredError('invite_expired', 'This invite has expired', 410), 410);
  }
  // An invite is only as good as its issuer's current rights.
  const inviterStillAllowed = canManageOrg(invite.inviter_role)
    && (invite.role !== 'owner' || invite.inviter_role === 'owner');
  if (!inviterStillAllowed) {
    return c.json(structuredError('invite_revoked', 'This invite is no longer valid', 410), 410);
  }
  if (!inviteMatchesUser(invite, caller.user)) {
    return c.json(structuredError('invite_not_for_you', 'This invite was issued to another account', 403), 403);
  }

  const claimed = await c.env.DB.prepare(`
    UPDATE org_invites SET accepted_at = datetime('now'), accepted_by = ?
    WHERE id = ? AND accepted_at IS NULL
  `).bind(caller.user.id, invite.id).run();
  if (claimed.meta.changes !== 1) {
    return c.json(structuredError('invite_already_used', 'This invite has already been used', 409), 409);
  }
  // An existing membership keeps its role.
  await c.env.DB.prepare(`
    INSERT OR IGNORE INTO org_members (org_id, user_id, role) VALUES (?, ?, ?)
  `).bind(invite.org_id, caller.user.id, invite.role).run();

  const org = await c.env.DB.prepare(`
    SELECT o.id, o.slug, o.name, o.plan, o.personal, o.stripe_customer_id, o.stripe_subscription_id,
           o.created_at, o.updated_at, m.role
    FROM orgs o JOIN org_members m ON m.org_id = o.id AND m.user_id = ?
    WHERE o.id = ?
  `).bind(caller.user.id, invite.org_id).first<MemberOrg>();
  if (!org) {
    return c.json(structuredError('org_not_found', 'Org not found', 404), 404);
  }
  return c.json({ org: memberOrgJson(c.env, org) });
});

/** GET /orgs/:slug — org details and members (members only). */
orgs.get('/orgs/:slug', async (c) => {
  const access = await loadMemberOrg(c);
  if (!access.ok) return access.response;

  const members = await listMembers(c.env, access.org.id);
  return c.json({
    org: memberOrgJson(c.env, access.org),
    members: members.map(member => memberJson(member, canManageOrg(access.org.role))),
  });
});

/** GET /orgs/:slug/members */
orgs.get('/orgs/:slug/members', async (c) => {
  const access = await loadMemberOrg(c);
  if (!access.ok) return access.response;

  const members = await listMembers(c.env, access.org.id);
  return c.json({ members: members.map(member => memberJson(member, canManageOrg(access.org.role))) });
});

/** POST /orgs/:slug/invites — owners and admins invite by email, GitHub username, or open link. */
orgs.post('/orgs/:slug/invites', async (c) => {
  const access = await loadMemberOrg(c);
  if (!access.ok) return access.response;
  const { org, user } = access;

  if (!canManageOrg(org.role)) {
    return c.json(structuredError('org_admin_required', 'Only org owners and admins can invite members', 403), 403);
  }
  if (org.personal) {
    return c.json(structuredError('personal_org', 'Personal orgs cannot have other members. Create a team org first.', 400), 400);
  }

  const payload = (await readJsonObject(c.req.raw)) ?? {};
  const role = payload.role === undefined ? 'member' : payload.role;
  if (!isOrgRole(role)) {
    return c.json(structuredError('invalid_role', 'role must be owner, admin or member', 400), 400);
  }
  if (role === 'owner' && org.role !== 'owner') {
    return c.json(structuredError('org_owner_required', 'Only owners can invite owners', 403), 403);
  }
  const email = typeof payload.email === 'string' && payload.email.trim() ? payload.email.trim().toLowerCase() : null;
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return c.json(structuredError('invalid_email', 'email must be a valid address', 400), 400);
  }
  const githubUsername = typeof payload.github_username === 'string' && payload.github_username.trim()
    ? payload.github_username.trim().replace(/^@/, '')
    : null;
  if (githubUsername && !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(githubUsername)) {
    return c.json(structuredError('invalid_github_username', 'github_username is not a valid GitHub login', 400), 400);
  }
  const days = payload.expiresInDays === undefined ? INVITE_DEFAULT_DAYS : Number(payload.expiresInDays);
  if (!Number.isInteger(days) || days < 1 || days > INVITE_MAX_DAYS) {
    return c.json(structuredError('invalid_expiry', `expiresInDays must be an integer between 1 and ${INVITE_MAX_DAYS}`, 400), 400);
  }

  const id = `inv_${nanoid(16)}`;
  const token = INVITE_TOKEN_PREFIX + nanoid(32);
  const expiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
  await c.env.DB.prepare(`
    INSERT INTO org_invites (id, org_id, email, github_username, role, token_hash, invited_by, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(id, org.id, email, githubUsername, role, await hashApiKey(token), user.id, expiresAt).run();

  return c.json({
    invite: { id, org: org.slug, role, email, github_username: githubUsername, expires_at: expiresAt },
    token,
    accept: { method: 'POST', path: '/orgs/invites/accept', body: { token } },
    message: 'Share this token with the invitee — it will not be shown again.',
  }, 201);
});

/** GET /orgs/:slug/invites — pending invites (owners and admins). */
orgs.get('/orgs/:slug/invites', async (c) => {
  const access = await loadMemberOrg(c);
  if (!access.ok) return access.response;
  if (!canManageOrg(access.org.role)) {
    return c.json(structuredError('org_admin_required', 'Only org owners and admins can list invites', 403), 403);
  }
  const result = await c.env.DB.prepare(`
    SELECT i.id, i.email, i.github_username, i.role, i.expires_at, i.created_at, u.github_username AS invited_by
    FROM org_invites i LEFT JOIN users u ON u.id = i.invited_by
    WHERE i.org_id = ? AND i.accepted_at IS NULL AND datetime(i.expires_at) > datetime('now')
    ORDER BY i.created_at DESC
  `).bind(access.org.id).all();
  return c.json({ invites: result.results || [] });
});

/** DELETE /orgs/:slug/invites/:id — revoke a pending invite (owners and admins). */
orgs.delete('/orgs/:slug/invites/:id', async (c) => {
  const access = await loadMemberOrg(c);
  if (!access.ok) return access.response;
  if (!canManageOrg(access.org.role)) {
    return c.json(structuredError('org_admin_required', 'Only org owners and admins can revoke invites', 403), 403);
  }
  const deleted = await c.env.DB.prepare(`
    DELETE FROM org_invites WHERE id = ? AND org_id = ? AND accepted_at IS NULL
  `).bind(c.req.param('id'), access.org.id).run();
  if (deleted.meta.changes !== 1) {
    return c.json(structuredError('invite_not_found', 'Invite not found', 404), 404);
  }
  return c.json({ ok: true });
});

/** PATCH /orgs/:slug/members/:userId — change a member's role. */
orgs.patch('/orgs/:slug/members/:userId', async (c) => {
  const access = await loadMemberOrg(c);
  if (!access.ok) return access.response;
  const { org } = access;

  if (!canManageOrg(org.role)) {
    return c.json(structuredError('org_admin_required', 'Only org owners and admins can change roles', 403), 403);
  }
  const payload = await readJsonObject(c.req.raw);
  const role = payload?.role;
  if (!isOrgRole(role)) {
    return c.json(structuredError('invalid_role', 'role must be owner, admin or member', 400), 400);
  }

  const target = await getMember(c.env, org.id, c.req.param('userId'));
  if (!target) return c.json(structuredError('member_not_found', 'Member not found', 404), 404);
  if (org.role !== 'owner' && (target.role === 'owner' || role === 'owner')) {
    return c.json(structuredError('org_owner_required', 'Only owners can grant or change the owner role', 403), 403);
  }
  // Atomic guard: never demote the last owner even under concurrent requests.
  const updated = await c.env.DB.prepare(`
    UPDATE org_members
    SET role = ?
    WHERE org_id = ? AND user_id = ?
      AND (
        role != 'owner'
        OR ? = 'owner'
        OR EXISTS (
          SELECT 1 FROM org_members other
          WHERE other.org_id = org_members.org_id
            AND other.role = 'owner'
            AND other.user_id != org_members.user_id
        )
      )
  `).bind(role, org.id, target.user_id, role).run();

  if ((updated.meta?.changes ?? 0) === 0) {
    const stillMember = await getMember(c.env, org.id, target.user_id);
    if (!stillMember) {
      return c.json(structuredError('member_not_found', 'Member not found', 404), 404);
    }
    return c.json(structuredError('last_owner', 'An org must keep at least one owner', 409), 409);
  }
  return c.json({ member: memberJson({ ...target, role }, true) });
});

/** DELETE /orgs/:slug/members/:userId — remove a member, or leave (own user id). */
orgs.delete('/orgs/:slug/members/:userId', async (c) => {
  const access = await loadMemberOrg(c);
  if (!access.ok) return access.response;
  const { org, user } = access;

  const target = await getMember(c.env, org.id, c.req.param('userId'));
  if (!target) return c.json(structuredError('member_not_found', 'Member not found', 404), 404);

  const leaving = target.user_id === user.id;
  if (!leaving) {
    if (!canManageOrg(org.role)) {
      return c.json(structuredError('org_admin_required', 'Only org owners and admins can remove members', 403), 403);
    }
    if (target.role === 'owner' && org.role !== 'owner') {
      return c.json(structuredError('org_owner_required', 'Only owners can remove an owner', 403), 403);
    }
  }
  if (org.personal) {
    return c.json(structuredError('personal_org', 'You cannot leave your personal org', 400), 400);
  }
  // Atomic guard: delete only when the target is not the last remaining owner,
  // and only clean up keys/sessions/invites/channel holders when removed.
  const results = await c.env.DB.batch([
    c.env.DB.prepare(`
      DELETE FROM org_members
      WHERE org_id = ? AND user_id = ?
        AND (
          role != 'owner'
          OR EXISTS (
            SELECT 1 FROM org_members other
            WHERE other.org_id = org_members.org_id
              AND other.role = 'owner'
              AND other.user_id != org_members.user_id
          )
        )
    `).bind(org.id, target.user_id),
    // Their personal keys bound to this org stop working; service keys they
    // created belong to the org and keep working.
    c.env.DB.prepare(`
      UPDATE api_keys SET revoked_at = datetime('now')
      WHERE user_id = ? AND org_id = ? AND kind = 'personal' AND source != 'web' AND revoked_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM org_members WHERE org_id = ? AND user_id = ?)
    `).bind(target.user_id, org.id, org.id, target.user_id),
    c.env.DB.prepare(`
      UPDATE users SET current_org_id = NULL, updated_at = datetime('now')
      WHERE id = ? AND current_org_id = ?
        AND NOT EXISTS (SELECT 1 FROM org_members WHERE org_id = ? AND user_id = ?)
    `).bind(target.user_id, org.id, org.id, target.user_id),
    // Pending invites they issued die with their membership.
    c.env.DB.prepare(`
      DELETE FROM org_invites
      WHERE org_id = ? AND invited_by = ? AND accepted_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM org_members WHERE org_id = ? AND user_id = ?)
    `).bind(org.id, target.user_id, org.id, target.user_id),
    // Transfer any org channel rows held under the departing user's id to a
    // remaining member so the former member cannot collide with or discover
    // this org's channels later.
    c.env.DB.prepare(`
      UPDATE site_channels
      SET user_id = (
        SELECT m.user_id FROM org_members m
        WHERE m.org_id = site_channels.org_id
          AND NOT EXISTS (
            SELECT 1 FROM site_channels other
            WHERE other.user_id = m.user_id AND other.channel = site_channels.channel
          )
        ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, m.created_at ASC
        LIMIT 1
      )
      WHERE org_id = ? AND user_id = ?
        AND NOT EXISTS (SELECT 1 FROM org_members WHERE org_id = ? AND user_id = ?)
        AND EXISTS (
          SELECT 1 FROM org_members m
          WHERE m.org_id = site_channels.org_id
            AND NOT EXISTS (
              SELECT 1 FROM site_channels other
              WHERE other.user_id = m.user_id AND other.channel = site_channels.channel
            )
        )
    `).bind(org.id, target.user_id, org.id, target.user_id),
  ]);

  if ((results[0]?.meta?.changes ?? 0) === 0) {
    const stillMember = await getMember(c.env, org.id, target.user_id);
    if (!stillMember) {
      return c.json(structuredError('member_not_found', 'Member not found', 404), 404);
    }
    return c.json(structuredError('last_owner', 'The last owner cannot leave. Transfer ownership first.', 409), 409);
  }

  return c.json({ ok: true, org: org.slug, user_id: target.user_id });
});

/** POST /me/org — switch the org used by dashboard/web sessions. Body: { org: slug | "personal" }. */
orgs.post('/me/org', async (c) => {
  const caller = requirePersonalCaller(c);
  if (!caller.ok) return caller.response;

  const payload = await readJsonObject(c.req.raw);
  const slug = typeof payload?.org === 'string' ? payload.org : '';
  const org = slug ? await findOrgForMember(c.env, caller.user.id, slug) : null;
  if (!org) {
    return c.json(structuredError('org_not_found', 'Org not found', 404), 404);
  }

  await c.env.DB.prepare(`
    UPDATE users SET current_org_id = ?, updated_at = datetime('now') WHERE id = ?
  `).bind(org.personal ? null : org.id, caller.user.id).run();
  return c.json({
    org: memberOrgJson(c.env, org),
    note: 'Web sessions now use this org. CLI and manual keys stay bound to the org they were created for; create one with POST /keys {"org": "<slug>"}.',
  });
});

export default orgs;

async function loadMemberOrg(c: AppContext): Promise<
  | { ok: true; org: MemberOrg; user: User }
  | { ok: false; response: Response }
> {
  const caller = requirePersonalCaller(c);
  if (!caller.ok) return caller;
  const org = await findOrgForMember(c.env, caller.user.id, c.req.param('slug') || '');
  if (!org) {
    return { ok: false, response: c.json(structuredError('org_not_found', 'Org not found', 404), 404) };
  }
  return { ok: true, org, user: caller.user };
}

async function listMemberOrgs(env: Env, userId: string): Promise<MemberOrg[]> {
  const result = await env.DB.prepare(`
    SELECT o.id, o.slug, o.name, o.plan, o.personal, o.stripe_customer_id, o.stripe_subscription_id,
           o.created_at, o.updated_at, m.role
    FROM org_members m JOIN orgs o ON o.id = m.org_id
    WHERE m.user_id = ?
    ORDER BY o.personal DESC, o.slug ASC
  `).bind(userId).all<MemberOrg>();
  return result.results || [];
}

export async function listMemberOrgsJson(env: Env, userId: string, currentOrgId: string | null) {
  const rows = await listMemberOrgs(env, userId);
  return rows.map(org => ({ ...memberOrgJson(env, org), current: org.id === currentOrgId }));
}

export async function listMemberOrgsWithBilling(env: Env, userId: string, currentOrgId: string | null) {
  const rows = await listMemberOrgs(env, userId);
  const orgs = rows.map(org => ({ ...memberOrgJson(env, org), current: org.id === currentOrgId }));
  const billingOrgs = rows.map(org => {
    const canManage = canManageOrg(org.role);
    return {
      slug: org.slug,
      personal: org.personal === 1,
      plan: effectiveOrgPlan(env, org),
      can_manage: canManage,
      has_billing_account: canManage && org.stripe_customer_id !== null,
      current: org.id === currentOrgId,
    };
  });
  return { orgs, billingOrgs };
}

async function listMembers(env: Env, orgId: string): Promise<MemberRow[]> {
  const result = await env.DB.prepare(`
    SELECT m.user_id, u.github_username, u.email, m.role, m.created_at
    FROM org_members m JOIN users u ON u.id = m.user_id
    WHERE m.org_id = ?
    ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, m.created_at ASC
  `).bind(orgId).all<MemberRow>();
  return result.results || [];
}

async function getMember(env: Env, orgId: string, userId: string): Promise<MemberRow | null> {
  return env.DB.prepare(`
    SELECT m.user_id, u.github_username, u.email, m.role, m.created_at
    FROM org_members m JOIN users u ON u.id = m.user_id
    WHERE m.org_id = ? AND m.user_id = ?
  `).bind(orgId, userId).first<MemberRow>();
}

function inviteMatchesUser(invite: Pick<InviteRow, 'email' | 'github_username'>, user: User): boolean {
  if (!invite.email && !invite.github_username) return true;
  const emailOk = Boolean(invite.email && user.email && invite.email.toLowerCase() === user.email.toLowerCase());
  const githubOk = Boolean(
    invite.github_username && user.github_username &&
    invite.github_username.toLowerCase() === user.github_username.toLowerCase(),
  );
  return emailOk || githubOk;
}

function memberOrgJson(env: Env, org: MemberOrg) {
  return orgToJson({
    slug: org.slug,
    name: org.name,
    plan: effectiveOrgPlan(env, org),
    personal: org.personal === 1,
    role: org.role,
  });
}

function memberJson(member: MemberRow, includeEmail: boolean) {
  return {
    user_id: member.user_id,
    username: member.github_username,
    ...(includeEmail ? { email: member.email } : {}),
    role: member.role,
    joined_at: member.created_at,
  };
}

async function readJsonObject(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const body = await request.json();
    return body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : null;
  } catch {
    return null;
  }
}
