import type { Env } from '../types.js';
import { DAY_MS } from '../lib/expiry.js';
import { sendEmail } from '../lib/email.js';
import { canManageOrg, ORG_ROLES } from '../lib/orgs.js';
import { DURABLE_SITE_SQL, renewalDate } from '../lib/site-retention.js';
import { buildSiteUrl } from '../lib/site-url.js';

const MAX_EMAILS = 50;
const RESEND_MAX_RECIPIENTS = 50;
const MANAGER_ROLES = ORG_ROLES.filter(canManageOrg).map(role => `'${role}'`).join(', ');
const RESEND_INTERVAL_MS = 550;
const JOB_SCOPE = 'site-expiry-warning-job';
const ENVELOPE_SCOPE = 'site-expiry-warning-envelope';
const DAILY_SCOPE = 'site-expiry-warning-day';
const QUEUED = 'site_expiry_warning_queued';
const SENT = 'site_expiry_warning_sent';

interface WarningEnvelope {
  key: string;
  ids: string[];
  to: string[];
  remaining: string[];
  part: number;
  attempted: boolean;
  from: string;
  subject: string;
  text: string;
}

interface Warning {
  site_id: string;
  expires_at: string;
  slug: string | null;
  hostname: string | null;
}

export async function sendSiteExpiryWarnings(env: Env, now: number): Promise<void> {
  if (!env.RESEND_API_KEY || !env.ACCESS_EMAIL_FROM) return;
  const token = crypto.randomUUID();
  const nowIso = new Date(now).toISOString();
  const lock = await env.DB.prepare(`
    INSERT INTO idempotency_keys (scope, owner, idempotency_key, status, response_json, expires_at)
    VALUES (?1, 'cron', 'lock', 200, ?2, datetime(?3, '+15 minutes'))
    ON CONFLICT(scope, owner, idempotency_key) DO UPDATE SET
      response_json = excluded.response_json, expires_at = excluded.expires_at
    WHERE datetime(idempotency_keys.expires_at) <= datetime(?3)
  `).bind(JOB_SCOPE, JSON.stringify(token), nowIso).run();
  if (!lock.meta.changes) return;

  try {
    await queueWarnings(env, now, nowIso);
    await sendQueuedWarnings(env, now, nowIso, env.ACCESS_EMAIL_FROM);
  } finally {
    await env.DB.prepare(`
      DELETE FROM idempotency_keys WHERE scope = ? AND owner = 'cron' AND idempotency_key = 'lock' AND response_json = ?
    `).bind(JOB_SCOPE, JSON.stringify(token)).run();
  }
}

async function queueWarnings(env: Env, now: number, nowIso: string): Promise<void> {
  for (const days of [14, 2]) {
    const end = new Date(now + days * DAY_MS).toISOString();
    await env.DB.prepare(`
      INSERT OR IGNORE INTO events (id, name, site_id, properties, created_at)
      SELECT 'site_expiry_warning_' || ?1 || 'd:' || s.id || ':' || s.expires_at,
        ?2, s.id, json_object('expiry', s.expires_at), datetime(?3)
      FROM sites s
      JOIN orgs o ON o.id = s.org_id
      WHERE s.published_at IS NOT NULL AND s.deleted_at IS NULL AND s.expires_at IS NOT NULL
        AND julianday(s.expires_at) > julianday(?3) AND julianday(s.expires_at) <= julianday(?4)
        -- Implied by the julianday window; lets idx_sites_expires_datetime bound the scan.
        AND datetime(s.expires_at) >= datetime(?3) AND datetime(s.expires_at) <= datetime(?4)
        AND o.plan IN ('pro', 'unlimited')
        AND ${DURABLE_SITE_SQL}
    `).bind(String(days), QUEUED, nowIso, end).run();
  }
}

async function sendQueuedWarnings(env: Env, now: number, nowIso: string, from: string): Promise<void> {
  const valid = `e.name = ?1 AND s.deleted_at IS NULL AND s.published_at IS NOT NULL
    AND s.expires_at = json_extract(e.properties, '$.expiry')
    AND julianday(s.expires_at) > julianday(?2) AND ${DURABLE_SITE_SQL}
    AND EXISTS (SELECT 1 FROM orgs o WHERE o.id = s.org_id AND o.plan IN ('pro', 'unlimited'))`;
  const day = nowIso.slice(0, 10);
  const eligibleToday = `NOT EXISTS (
    SELECT 1 FROM idempotency_keys daily
    WHERE daily.scope = ?3 AND daily.owner = s.org_id AND daily.idempotency_key = ?4
      AND daily.response_json != json_quote(json_extract(e.properties, '$.deliveryKey'))
  )`;
  // CROSS JOIN keeps the few queued events as the outer loop (not every site of every org).
  const { results: organizations } = await env.DB.prepare(`
    SELECT s.org_id
    FROM events e CROSS JOIN sites s ON s.id = e.site_id
    WHERE ${valid} AND ${eligibleToday} AND EXISTS (${managerEmailQuery('s.org_id')})
    AND (
        json_extract(e.properties, '$.group') IS NULL
        OR (
          datetime(json_extract(e.properties, '$.retryAfter')) <= datetime(?2)
          AND datetime(json_extract(e.properties, '$.firstAttempt')) > datetime(?2, '-23 hours')
        )
      )
    GROUP BY s.org_id
    ORDER BY MIN(e.created_at), s.org_id
    LIMIT ?5
  `).bind(QUEUED, nowIso, DAILY_SCOPE, day, MAX_EMAILS).all<{ org_id: string }>();

  let nextSendAt = 0;
  for (const organization of organizations) {
    const delay = nextSendAt - performance.now();
    if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));

    const { results: managers } = await env.DB.prepare(managerEmailQuery('?'))
      .bind(organization.org_id).all<{ email: string }>();
    const recipients = managers.map(manager => manager.email);
    if (!recipients.length) continue;

    const retry = await env.DB.prepare(`
      SELECT json_extract(e.properties, '$.group') AS id
      FROM events e JOIN sites s ON s.id = e.site_id
      WHERE ${valid} AND ${eligibleToday} AND s.org_id = ?5
        AND datetime(json_extract(e.properties, '$.retryAfter')) <= datetime(?2)
        AND datetime(json_extract(e.properties, '$.firstAttempt')) > datetime(?2, '-23 hours')
      ORDER BY e.created_at, e.id
      LIMIT 1
    `).bind(QUEUED, nowIso, DAILY_SCOPE, day, organization.org_id).first<{ id: string }>();

    let envelope: WarningEnvelope;
    if (retry) {
      const record = await env.DB.prepare(`
        SELECT response_json FROM idempotency_keys
        WHERE scope = ? AND owner = ? AND idempotency_key = ?
      `).bind(ENVELOPE_SCOPE, organization.org_id, retry.id).first<{ response_json: string }>();
      if (!record) continue;
      envelope = JSON.parse(record.response_json) as WarningEnvelope;
      const eligible = envelope.to.filter(recipient => recipients.includes(recipient));
      if (eligible.length !== envelope.to.length) {
        if (envelope.attempted || !eligible.length) {
          // An attempted send may already have reached its recipients. Advance
          // without sending that cohort again or contacting a revoked manager.
          await advanceWarning(env.DB, organization.org_id, envelope, recipients, nowIso);
          continue;
        }
        const pending = [...eligible, ...envelope.remaining.filter(recipient => recipients.includes(recipient))];
        envelope.to = pending.slice(0, RESEND_MAX_RECIPIENTS);
        envelope.remaining = pending.slice(RESEND_MAX_RECIPIENTS);
      }
      if (!envelope.attempted) {
        const rows = await readDigestSites(env.DB, organization.org_id, now);
        if (!rows.length) continue;
        envelope.text = digestText(env.BASE_URL, rows, now);
      }
      envelope.attempted = true;
      await saveEnvelope(env.DB, organization.org_id, envelope, nowIso);
    } else {
      const { results: markers } = await env.DB.prepare(`
        SELECT e.id
        FROM events e JOIN sites s ON s.id = e.site_id
        WHERE ${valid} AND s.org_id = ?3 AND json_extract(e.properties, '$.group') IS NULL
        ORDER BY e.id
      `).bind(QUEUED, nowIso, organization.org_id).all<{ id: string }>();
      if (!markers.length) continue;

      const rows = await readDigestSites(env.DB, organization.org_id, now);
      if (!rows.length) continue;

      envelope = await makeEnvelope(env.BASE_URL, recipients, from, rows, markers.map(marker => marker.id), now);
      // Snapshot the payload before attempting delivery. A retry must send the exact same body.
      await env.DB.batch([
        env.DB.prepare(`
          INSERT INTO idempotency_keys (scope, owner, idempotency_key, status, response_json, expires_at)
          VALUES (?, ?, ?, 200, ?, datetime(?, '+24 hours'))
        `).bind(ENVELOPE_SCOPE, organization.org_id, envelope.key, JSON.stringify(envelope), nowIso),
        env.DB.prepare(`
          UPDATE events SET properties = json_set(properties, '$.group', ?1, '$.deliveryKey', ?2,
            '$.firstAttempt', datetime(?3), '$.retryAfter', datetime(?3, '+10 minutes'))
          WHERE id IN (SELECT value FROM json_each(?4))
        `).bind(envelope.key, deliveryKey(envelope), nowIso, JSON.stringify(envelope.ids)),
      ]);
    }

    const idempotencyKey = deliveryKey(envelope);
    const dailyClaim = await env.DB.prepare(`
      INSERT INTO idempotency_keys (scope, owner, idempotency_key, status, response_json, expires_at)
      VALUES (?1, ?2, ?3, 200, ?4, datetime(?3, '+2 days'))
      ON CONFLICT(scope, owner, idempotency_key) DO UPDATE SET response_json = excluded.response_json
      WHERE idempotency_keys.response_json = excluded.response_json
    `).bind(DAILY_SCOPE, organization.org_id, day, JSON.stringify(idempotencyKey)).run();
    if (!dailyClaim.meta.changes) continue;

    try {
      nextSendAt = performance.now() + RESEND_INTERVAL_MS;
      await sendEmail(env, { ...envelope, idempotencyKey });
      await advanceWarning(env.DB, organization.org_id, envelope, recipients, nowIso);
    } catch {
      console.error('Site expiry warning delivery failed');
    }
  }
}

async function readDigestSites(db: D1Database, orgId: string, now: number): Promise<Warning[]> {
  const { results } = await db.prepare(`
    SELECT s.id AS site_id, s.expires_at, s.slug,
      (
        SELECT d.hostname FROM site_channels c
        JOIN custom_domains d ON d.org_id = c.org_id AND d.channel = c.channel
        WHERE c.site_id = s.id AND d.status = 'active'
        ORDER BY d.hostname LIMIT 1
      ) AS hostname
    FROM sites s
    WHERE s.org_id = ? AND s.deleted_at IS NULL AND s.published_at IS NOT NULL
      AND julianday(s.expires_at) > julianday(?) AND julianday(s.expires_at) <= julianday(?)
      AND ${DURABLE_SITE_SQL}
    ORDER BY s.expires_at, s.id
  `).bind(orgId, new Date(now).toISOString(), new Date(now + 14 * DAY_MS).toISOString()).all<Warning>();
  return results;
}

function managerEmailQuery(orgId: string): string {
  return `
    SELECT DISTINCT lower(trim(u.email)) AS email
    FROM org_members member JOIN users u ON u.id = member.user_id
    WHERE member.org_id = ${orgId} AND member.role IN (${MANAGER_ROLES}) AND length(trim(u.email)) > 0
    ORDER BY email
  `;
}

async function saveEnvelope(db: D1Database, orgId: string, envelope: WarningEnvelope, nowIso: string): Promise<void> {
  await db.batch([
    db.prepare(`
      UPDATE idempotency_keys SET response_json = ?, expires_at = datetime(?, '+24 hours')
      WHERE scope = ? AND owner = ? AND idempotency_key = ?
    `).bind(JSON.stringify(envelope), nowIso, ENVELOPE_SCOPE, orgId, envelope.key),
    db.prepare(`
      UPDATE events SET properties = json_set(properties,
        '$.deliveryKey', ?1,
        '$.firstAttempt', CASE WHEN ?2 THEN json_extract(properties, '$.firstAttempt') ELSE datetime(?3) END,
        '$.retryAfter', datetime(?3, ?4))
      WHERE id IN (SELECT value FROM json_each(?5))
    `).bind(deliveryKey(envelope), Number(envelope.attempted), nowIso, envelope.attempted ? '+10 minutes' : '+0 minutes', JSON.stringify(envelope.ids)),
  ]);
}

async function advanceWarning(db: D1Database, orgId: string, envelope: WarningEnvelope, recipients: string[], nowIso: string): Promise<void> {
  const remaining = envelope.remaining.filter(recipient => recipients.includes(recipient));
  if (remaining.length) {
    // Resend caps recipients per email. Deliver the next cohort on a later run.
    await saveEnvelope(db, orgId, {
      ...envelope,
      to: remaining.slice(0, RESEND_MAX_RECIPIENTS),
      remaining: remaining.slice(RESEND_MAX_RECIPIENTS),
      part: envelope.part + 1,
      attempted: false,
    }, nowIso);
    return;
  }

  await db.batch([
    db.prepare(`
      UPDATE events SET name = ?, properties = '{}' WHERE id IN (SELECT value FROM json_each(?))
    `).bind(SENT, JSON.stringify(envelope.ids)),
    db.prepare(`
      DELETE FROM idempotency_keys WHERE scope = ? AND owner = ? AND idempotency_key = ?
    `).bind(ENVELOPE_SCOPE, orgId, envelope.key),
  ]);
}

function deliveryKey(envelope: WarningEnvelope): string {
  return envelope.part === 0 ? envelope.key : `${envelope.key}:${envelope.part}`;
}

async function makeEnvelope(
  baseUrl: string, to: string[], from: string, warnings: Warning[], ids: string[], now: number,
): Promise<WarningEnvelope> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(ids)));
  const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  const key = `site-expiry:${new Date(warnings[0].expires_at).toISOString()}:${hash}`;
  return {
    key, ids, from,
    to: to.slice(0, RESEND_MAX_RECIPIENTS),
    remaining: to.slice(RESEND_MAX_RECIPIENTS),
    part: 0,
    attempted: true,
    subject: 'Your Vanish sites are expiring',
    text: digestText(baseUrl, warnings, now),
  };
}

function digestText(baseUrl: string, warnings: Warning[], now: number): string {
  const until = renewalDate(now);
  const table = warnings.map(row => {
    const url = row.hostname ? `https://${row.hostname}/` : buildSiteUrl(baseUrl, row.slug || row.site_id);
    const daysLeft = Math.ceil((Date.parse(row.expires_at) - now) / DAY_MS);
    return `${url} | ${new Date(row.expires_at).toISOString()} | ${daysLeft} | vanish sites extend ${row.site_id} --until ${until}`;
  });
  return ['URL | Expiry (UTC) | Days left | Extend command', ...table].join('\n');
}
