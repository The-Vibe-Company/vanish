import { Hono } from 'hono';
import type { ApiKeyKind, Env } from '../types.js';
import { generateApiKey, getKeyPrefix, hashApiKey } from '../lib/api-key.js';
import { structuredError } from '../lib/api-response.js';
import { canManageOrg, findOrgForMember } from '../lib/orgs.js';
import { requirePersonalCaller } from './orgs.js';

const MAX_ACTIVE_KEYS = 10;

interface ApiKeyRow {
  key_hash: string;
  key_prefix: string;
  name: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  kind: ApiKeyKind | null;
  org_slug: string | null;
  created_by: string | null;
}

const keys = new Hono<{ Bindings: Env }>();

/**
 * GET /keys — List the caller's API keys.
 * With ?org=<slug>, owners/admins list every key bound to that org
 * (members' keys and service keys).
 * Returns prefix + metadata, never the full key.
 */
keys.get('/keys', async (c) => {
  const caller = requirePersonalCaller(c);
  if (!caller.ok) return caller.response;
  const user = caller.user;

  const orgSlug = c.req.query('org');
  let result;
  if (orgSlug) {
    const org = await findOrgForMember(c.env, user.id, orgSlug);
    if (!org) return c.json(structuredError('org_not_found', 'Org not found', 404), 404);
    if (!canManageOrg(org.role)) {
      return c.json(structuredError('org_admin_required', 'Only org owners and admins can list org keys', 403), 403);
    }
    result = await c.env.DB.prepare(`
      SELECT ak.key_prefix, ak.name, ak.created_at, ak.last_used_at, ak.revoked_at, ak.kind,
             o.slug AS org_slug, u.github_username AS created_by
      FROM api_keys ak
      LEFT JOIN orgs o ON o.id = ak.org_id
      LEFT JOIN users u ON u.id = ak.user_id
      WHERE ak.org_id = ? AND ak.source != 'web'
      ORDER BY ak.created_at DESC
    `).bind(org.id).all<ApiKeyRow>();
  } else {
    result = await c.env.DB.prepare(`
      SELECT ak.key_prefix, ak.name, ak.created_at, ak.last_used_at, ak.revoked_at, ak.kind,
             o.slug AS org_slug, NULL AS created_by
      FROM api_keys ak
      LEFT JOIN orgs o ON o.id = ak.org_id
      WHERE ak.user_id = ?
      ORDER BY ak.created_at DESC
    `).bind(user.id).all<ApiKeyRow>();
  }

  const apiKeys = (result.results || []).map(k => ({
    prefix: k.key_prefix,
    name: k.name,
    created_at: k.created_at,
    last_used_at: k.last_used_at,
    revoked: k.revoked_at !== null,
    kind: k.kind || 'personal',
    org: k.org_slug,
    ...(k.created_by !== null ? { created_by: k.created_by } : {}),
  }));

  return c.json({ keys: apiKeys });
});

/**
 * POST /keys — Create a new API key.
 * Body: { name?: string, org?: string, kind?: 'personal' | 'service' }
 * - org: slug (or "personal") the key acts for; defaults to the active org.
 * - kind "service": owner/admin only, team orgs only; the key belongs to the
 *   org and keeps working after its creator leaves (acts as a member).
 */
keys.post('/keys', async (c) => {
  const caller = requirePersonalCaller(c);
  if (!caller.ok) return caller.response;
  const user = caller.user;

  let body: { name?: unknown; org?: unknown; kind?: unknown } = {};
  try {
    body = await c.req.json();
  } catch {
    // No body or invalid JSON, use defaults
  }
  const name = typeof body.name === 'string' && body.name ? body.name.slice(0, 64) : 'default';
  const kind = body.kind === undefined ? 'personal' : body.kind;
  if (kind !== 'personal' && kind !== 'service') {
    return c.json(structuredError('invalid_key_kind', 'kind must be "personal" or "service"', 400), 400);
  }

  const orgSlug = typeof body.org === 'string' && body.org ? body.org : null;
  const org = orgSlug
    ? await findOrgForMember(c.env, user.id, orgSlug)
    : await findOrgForMember(c.env, user.id, c.get('org')?.slug || 'personal');
  if (!org) {
    return c.json(structuredError('org_not_found', 'Org not found', 404), 404);
  }
  if (kind === 'service') {
    if (!canManageOrg(org.role)) {
      return c.json(structuredError('org_admin_required', 'Only org owners and admins can create service keys', 403), 403);
    }
    if (org.personal === 1) {
      return c.json(structuredError('personal_org', 'Service keys are for team orgs', 400), 400);
    }
  }

  const count = kind === 'service'
    ? await c.env.DB.prepare(
      `SELECT COUNT(*) as cnt FROM api_keys WHERE org_id = ? AND kind = 'service' AND revoked_at IS NULL`,
    ).bind(org.id).first<{ cnt: number }>()
    : await c.env.DB.prepare(
      `SELECT COUNT(*) as cnt FROM api_keys WHERE user_id = ? AND kind = 'personal' AND revoked_at IS NULL`,
    ).bind(user.id).first<{ cnt: number }>();

  if (count && count.cnt >= MAX_ACTIVE_KEYS) {
    return c.json({
      error: kind === 'service'
        ? `Maximum ${MAX_ACTIVE_KEYS} active service keys per org. Revoke one first.`
        : `Maximum ${MAX_ACTIVE_KEYS} active API keys. Revoke one first.`,
    }, 400);
  }

  const apiKey = generateApiKey();
  const keyHash = await hashApiKey(apiKey);
  const keyPrefix = getKeyPrefix(apiKey);

  await c.env.DB.prepare(`
    INSERT INTO api_keys (key_hash, user_id, org_id, kind, key_prefix, name, source)
    VALUES (?, ?, ?, ?, ?, ?, 'manual')
  `).bind(keyHash, user.id, org.id, kind, keyPrefix, name).run();

  return c.json({
    api_key: apiKey,
    prefix: keyPrefix,
    name,
    kind,
    org: org.slug,
    message: 'Save this key — it will not be shown again.',
  }, 201);
});

/**
 * DELETE /keys/:prefix — Revoke one of the caller's keys, or (owners/admins)
 * any key bound to an org they manage.
 */
keys.delete('/keys/:prefix', async (c) => {
  const caller = requirePersonalCaller(c);
  if (!caller.ok) return caller.response;
  const user = caller.user;

  const prefix = c.req.param('prefix');

  const result = await c.env.DB.prepare(`
    UPDATE api_keys SET revoked_at = datetime('now')
    WHERE key_prefix = ? AND revoked_at IS NULL
      AND (
        user_id = ?
        OR (
          source != 'web'
          AND org_id IN (
            SELECT org_id FROM org_members WHERE user_id = ? AND role IN ('owner', 'admin')
          )
        )
      )
  `).bind(prefix, user.id, user.id).run();

  if (result.meta.changes === 0) {
    return c.json({ error: 'Key not found or already revoked' }, 404);
  }

  return c.json({ ok: true });
});

export default keys;
