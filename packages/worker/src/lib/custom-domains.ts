import type { CustomDomain, CustomDomainStatus, Env } from '../types.js';
import { parse as parseDomain } from 'tldts';

const DNS_LOOKUP_TIMEOUT_MS = 3_000;
const MAX_CNAME_HOPS = 8;

const PROVISIONING_DELETE_GRACE_MS = 10 * 60 * 1000;

export interface DnsRecord {
  type: 'CNAME' | 'TXT';
  name: string;
  value: string;
}

interface CloudflareEnvelope<T> {
  success: boolean;
  result: T;
  errors?: Array<{ code?: number; message?: string }>;
}

type ValidationMethod = 'http' | 'txt' | 'email';

export type SyncableDomain = CustomDomain & {
  http_validation_attempted_for?: string | null;
};

interface CloudflareCustomHostname {
  id: string;
  hostname: string;
  status?: string;
  ssl?: {
    status?: string;
    method?: ValidationMethod;
    type?: 'dv';
    settings?: Record<string, unknown>;
    certificate_authority?: string;
    validation_records?: Array<{ txt_name?: string; txt_value?: string; txt_record?: string }>;
  };
  ownership_verification?: {
    type?: string;
    name?: string;
    value?: string;
  };
  verification_errors?: string[];
}

export class DomainProviderError extends Error {
  constructor(message: string, public readonly status = 502) {
    super(message);
    this.name = 'DomainProviderError';
  }
}

export function customDomainsConfigured(env: Env): boolean {
  return Boolean(
    env.CLOUDFLARE_API_TOKEN &&
    env.CLOUDFLARE_ZONE_ID &&
    env.CUSTOM_DOMAIN_FALLBACK_HOST,
  );
}

export function normalizeCustomHostname(input: string, baseUrl?: string): string | null {
  const candidate = normalizeHostname(input);
  if (!candidate) return null;
  const parsed = parseDomain(candidate, { allowPrivateDomains: true });
  if (!parsed.domain || !parsed.subdomain || parsed.isIp) {
    return null;
  }
  if (baseUrl) {
    const baseHostname = new URL(baseUrl).hostname.toLowerCase();
    if (candidate === baseHostname || candidate.endsWith(`.${baseHostname}`)) {
      return null;
    }
  }
  return candidate;
}

export function normalizeHostname(input: string): string | null {
  const candidate = input.trim().toLowerCase().replace(/\.$/, '');
  if (!candidate || candidate.includes('*') || candidate.includes('/') || candidate.includes(':')) {
    return null;
  }
  if (candidate.length > 253) {
    return null;
  }
  const labels = candidate.split('.');
  if (labels.some(label =>
    !label ||
    label.length > 63 ||
    !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)
  )) {
    return null;
  }
  if (labels.at(-1)!.length < 2) {
    return null;
  }
  const parsed = parseDomain(candidate, { allowPrivateDomains: true });
  if (!parsed.domain || parsed.isIp) {
    return null;
  }
  return candidate;
}

export function requestCustomHostname(env: Env, hostHeader: string | null): string | null {
  if (!hostHeader) return null;
  const hostname = stripPort(hostHeader).toLowerCase().replace(/\.$/, '');
  const baseHostname = new URL(env.BASE_URL).hostname.toLowerCase();
  if (hostname === baseHostname || hostname === `www.${baseHostname}`) {
    return null;
  }
  if (hostname.endsWith(`.${baseHostname}`)) {
    const relative = hostname.slice(0, -(baseHostname.length + 1));
    return relative.includes('.') ? normalizeHostname(hostname) : null;
  }
  if (!env.CUSTOM_DOMAIN_FALLBACK_HOST) return null;
  return normalizeCustomHostname(hostname, env.BASE_URL);
}

export function hostnameAncestors(hostname: string): string[] {
  const labels = hostname.split('.');
  return labels.slice(1).map((_, index) => labels.slice(index + 1).join('.'));
}

async function pointsToFallback(env: Env, hostname: string, signal: AbortSignal): Promise<boolean | null> {
  const fallback = normalizeHostname(env.CUSTOM_DOMAIN_FALLBACK_HOST!);
  const aliases = new Map<string, string>();
  const visited = new Set([hostname]);
  let name = hostname;
  try {
    for (let hop = 0; hop < MAX_CNAME_HOPS; hop++) {
      if (!aliases.has(name)) {
        const query = new URL('https://cloudflare-dns.com/dns-query');
        query.search = new URLSearchParams({ name, type: 'CNAME' }).toString();
        const response = await fetch(query, {
          headers: { Accept: 'application/dns-json' },
          redirect: 'manual',
          signal,
        });
        if (!response.ok) return null;
        const answer = await response.json() as {
          Status?: number;
          TC?: boolean;
          Answer?: Array<{ name: string; type: number; data: string }>;
        };
        if (answer.TC) return null;
        if (answer.Status === 3) return false;
        if (answer.Status !== 0) return null;
        for (const record of answer.Answer || []) {
          if (record.type !== 5) continue;
          const source = normalizeHostname(record.name);
          const target = normalizeHostname(record.data);
          if (source && target) aliases.set(source, target);
        }
      }
      const target = aliases.get(name);
      if (!target) return false;
      if (visited.has(target)) return null;
      if (target === fallback) return true;
      visited.add(target);
      name = target;
    }
  } catch {
    // Resolver errors leave the existing TXT onboarding flow available.
  }
  return null;
}

async function canUseHttpValidation(env: Env, hostname: string, signal: AbortSignal): Promise<boolean> {
  const domain = await env.DB.prepare(`
    SELECT child.parent_hostname, parent.status AS parent_status
    FROM custom_domains AS child
    LEFT JOIN custom_domains AS parent
      ON parent.hostname = child.parent_hostname AND parent.org_id = child.org_id
    WHERE child.hostname = ?
  `).bind(hostname).first<{ parent_hostname: string | null; parent_status: CustomDomainStatus | null }>();
  if (domain?.parent_hostname) return domain.parent_status === 'active';

  // A standalone claim must not gain HTTP DCV through an unenrolled wildcard.
  // Query a random sibling under the same DNS parent within the same deadline.
  const parent = hostname.slice(hostname.indexOf('.') + 1);
  const sibling = `vanish-dcv-${crypto.randomUUID()}.${parent}`;
  return (await pointsToFallback(env, sibling, signal)) === false;
}

export async function createProviderHostname(
  env: Env,
  hostname: string,
  managedDns = false,
): Promise<{ providerId: string; status: CustomDomainStatus; dnsRecords: DnsRecord[]; error: string | null }> {
  ensureProviderConfigured(env);
  const signal = AbortSignal.timeout(DNS_LOOKUP_TIMEOUT_MS);
  const cnameReady = !managedDns && await pointsToFallback(env, hostname, signal) === true;
  const method = managedDns || (cnameReady && await canUseHttpValidation(env, hostname, signal)) ? 'http' : 'txt';
  const result = await cloudflareRequest<CloudflareCustomHostname>(env, '', {
    method: 'POST',
    body: JSON.stringify({
      hostname,
      ssl: { method, type: 'dv' },
    }),
  });
  if (!result || typeof result.id !== 'string' || !result.id) {
    const recovered = await findProviderHostnameByExactName(env, hostname);
    if (recovered) return providerState(env, recovered, managedDns, cnameReady, method);
    throw new DomainProviderError('Cloudflare accepted the hostname but did not return an identifier');
  }
  return providerState(env, result, managedDns, cnameReady, method);
}

async function findProviderHostnameByExactName(env: Env, hostname: string): Promise<CloudflareCustomHostname | null> {
  ensureProviderConfigured(env);
  const normalizedHostname = hostname.toLowerCase();
  const results = await cloudflareRequest<CloudflareCustomHostname[]>(
    env,
    `?hostname.exact=${encodeURIComponent(normalizedHostname)}&per_page=2`,
    { method: 'GET' },
  );
  return results.find(result => result.hostname.toLowerCase() === normalizedHostname) ?? null;
}

export async function adoptOrCreateProviderHostname(
  env: Env,
  hostname: string,
  managedDns = false,
): Promise<{ providerId: string; status: CustomDomainStatus; dnsRecords: DnsRecord[]; error: string | null }> {
  const existing = await findProviderHostnameByExactName(env, hostname);
  if (!existing) return createProviderHostname(env, hostname, managedDns);
  const cnameReady = !managedDns &&
    await pointsToFallback(env, existing.hostname, AbortSignal.timeout(DNS_LOOKUP_TIMEOUT_MS)) === true;
  return providerState(env, existing, managedDns, cnameReady);
}

export async function deleteProviderHostname(env: Env, providerId: string): Promise<void> {
  ensureProviderConfigured(env);
  try {
    await cloudflareRequest<unknown>(env, `/${encodeURIComponent(providerId)}`, { method: 'DELETE' });
  } catch (error) {
    if (error instanceof DomainProviderError && error.status === 404) return;
    throw error;
  }
}

export function domainToJson(domain: CustomDomain): {
  hostname: string;
  channel: string;
  parentHostname: string | null;
  managedDns: boolean;
  kind: 'custom_domain' | 'domain_route';
  status: CustomDomainStatus;
  dnsRecords: DnsRecord[];
  lastError: string | null;
  verifiedAt: string | null;
  graceExpiresAt: string | null;
  createdAt: string;
  updatedAt: string;
  url: string;
} {
  return {
    hostname: domain.hostname,
    channel: domain.channel,
    parentHostname: domain.parent_hostname,
    managedDns: domain.managed_dns === 1,
    kind: domain.parent_hostname ? 'domain_route' : 'custom_domain',
    status: domain.status,
    dnsRecords: parseDnsRecords(domain.dns_records),
    lastError: domain.last_error,
    verifiedAt: domain.verified_at,
    graceExpiresAt: domain.grace_expires_at,
    createdAt: domain.created_at,
    updatedAt: domain.updated_at,
    url: `https://${domain.hostname}/`,
  };
}

export async function syncDomain(env: Env, domain: SyncableDomain, switchValidation = false): Promise<CustomDomain> {
  if (!domain.provider_hostname_id || domain.status === 'suspended' || domain.status === 'deleting') {
    return domain;
  }
  let attemptedFor = domain.http_validation_attempted_for ?? null;
  try {
    ensureProviderConfigured(env);
    const providerId = domain.provider_hostname_id;
    const path = `/${encodeURIComponent(providerId)}`;
    let switched = false;
    let result = await cloudflareRequest<CloudflareCustomHostname>(env, path, { method: 'GET' });
    const managedDns = domain.managed_dns === 1;
    const signal = AbortSignal.timeout(DNS_LOOKUP_TIMEOUT_MS);
    const cnameReady = !managedDns && await pointsToFallback(env, domain.hostname, signal) === true;
    const ssl = result.ssl;
    if (switchValidation && cnameReady && result.status === 'active' &&
        ssl?.status !== 'active' && ssl?.method === 'txt' && attemptedFor !== providerId &&
        await canUseHttpValidation(env, domain.hostname, signal)) {
      // Claim this provider hostname before PATCH so verify and cron cannot both
      // restart DCV. Keep the claim even if the provider response is ambiguous.
      const claimed = await env.DB.prepare(`
        UPDATE custom_domains SET http_validation_attempted_for = ?
        WHERE hostname = ? AND provider_hostname_id = ? AND status = ?
          AND http_validation_attempted_for IS ?
          AND NOT EXISTS (
            SELECT 1 FROM custom_domains AS ancestor
            WHERE ancestor.hostname IN (SELECT value FROM json_each(?))
              AND ancestor.org_id IS NOT custom_domains.org_id
              AND (ancestor.verified_at IS NOT NULL OR ancestor.status = 'active')
          )
      `).bind(providerId, domain.hostname, providerId, domain.status, attemptedFor,
        JSON.stringify(hostnameAncestors(domain.hostname))).run();
      if (claimed.meta.changes === 1) {
        attemptedFor = providerId;
        result = await cloudflareRequest<CloudflareCustomHostname>(env, path, {
          method: 'PATCH',
          body: JSON.stringify({
            ssl: {
              method: 'http',
              type: ssl.type ?? 'dv',
              settings: ssl.settings ?? undefined,
              certificate_authority: ssl.certificate_authority,
            },
          }),
        });
        switched = true;
      }
    }

    const provider = providerState(env, result, managedDns, cnameReady,
      switched ? 'http' : undefined);
    const updated = await env.DB.prepare(`
      UPDATE custom_domains
      SET status = ?, dns_records = ?, last_error = ?,
          verified_at = CASE WHEN ? = 'active' THEN COALESCE(verified_at, datetime('now')) ELSE verified_at END,
          updated_at = datetime('now')
      WHERE hostname = ? AND provider_hostname_id = ? AND status = ? AND http_validation_attempted_for IS ?
    `).bind(
      provider.status,
      JSON.stringify(provider.dnsRecords),
      provider.error,
      provider.status,
      domain.hostname,
      domain.provider_hostname_id,
      domain.status,
      attemptedFor,
    ).run();
    if (updated.meta?.changes === 0) {
      return await findDomainByHostname(env, domain.hostname) || domain;
    }
    return {
      ...domain,
      status: provider.status,
      dns_records: JSON.stringify(provider.dnsRecords),
      last_error: provider.error,
      verified_at: provider.status === 'active' ? (domain.verified_at || new Date().toISOString()) : domain.verified_at,
      updated_at: new Date().toISOString(),
    };
  } catch (error) {
    const message = providerErrorMessage(error);
    const providerMissing = error instanceof DomainProviderError && error.status === 404;
    const updated = await env.DB.prepare(providerMissing ? `
      UPDATE custom_domains
      SET provider_hostname_id = NULL, status = 'error', last_error = ?, updated_at = datetime('now')
      WHERE hostname = ? AND provider_hostname_id = ? AND status = ? AND http_validation_attempted_for IS ?
    ` : `
      UPDATE custom_domains SET status = 'error', last_error = ?, updated_at = datetime('now')
      WHERE hostname = ? AND provider_hostname_id = ? AND status = ? AND http_validation_attempted_for IS ?
    `).bind(message, domain.hostname, domain.provider_hostname_id, domain.status, attemptedFor).run();
    if (updated.meta?.changes === 0) {
      return await findDomainByHostname(env, domain.hostname) || domain;
    }
    return {
      ...domain,
      provider_hostname_id: providerMissing ? null : domain.provider_hostname_id,
      status: 'error',
      last_error: message,
    };
  }
}

/**
 * Begin the 7-day downgrade grace window for every custom domain belonging to
 * the downgraded organization (never applied to unlimited orgs).
 */
export async function beginDomainGrace(env: Env, orgId: string): Promise<void> {
  try {
    await env.DB.prepare(`
      UPDATE custom_domains
      SET grace_expires_at = COALESCE(grace_expires_at, datetime('now', '+7 days')),
          updated_at = datetime('now')
      WHERE org_id = ? AND status != 'deleting'
        AND NOT EXISTS (SELECT 1 FROM orgs WHERE orgs.id = custom_domains.org_id AND orgs.plan = 'unlimited')
    `).bind(orgId).run();
  } catch (error) {
    if (!isMissingCustomDomainsTable(error)) throw error;
  }
}

export async function resumeDomainsAfterUpgrade(env: Env, orgId: string): Promise<void> {
  try {
    const result = await env.DB.prepare(`
      SELECT hostname, user_id, org_id, channel, parent_hostname, managed_dns, provider_hostname_id, status, dns_records, last_error,
             verified_at, grace_expires_at, created_at, updated_at
      FROM custom_domains WHERE org_id = ?
    `).bind(orgId).all<CustomDomain>();

    for (const domain of result.results || []) {
      if (domain.status === 'suspended') {
        if (!customDomainsConfigured(env)) {
          await env.DB.prepare(`
            UPDATE custom_domains
            SET status = 'error', grace_expires_at = NULL,
                last_error = 'Custom domain provider is not configured',
                updated_at = datetime('now')
            WHERE hostname = ?
          `).bind(domain.hostname).run();
          continue;
        }
        try {
          const provider = await adoptOrCreateProviderHostname(env, domain.hostname, domain.managed_dns === 1);
          await env.DB.prepare(`
            UPDATE custom_domains
            SET provider_hostname_id = ?, status = ?, dns_records = ?, last_error = ?,
                grace_expires_at = NULL, updated_at = datetime('now')
            WHERE hostname = ?
          `).bind(
            provider.providerId,
            provider.status,
            JSON.stringify(provider.dnsRecords),
            provider.error,
            domain.hostname,
          ).run();
        } catch (error) {
          await env.DB.prepare(`
            UPDATE custom_domains
            SET status = 'error', last_error = ?, grace_expires_at = NULL, updated_at = datetime('now')
            WHERE hostname = ?
          `).bind(providerErrorMessage(error), domain.hostname).run();
        }
      } else {
        await env.DB.prepare(`
          UPDATE custom_domains SET grace_expires_at = NULL, updated_at = datetime('now')
          WHERE hostname = ?
        `).bind(domain.hostname).run();
      }
    }
  } catch (error) {
    if (!isMissingCustomDomainsTable(error)) throw error;
  }
}

export async function maintainCustomDomains(env: Env): Promise<void> {
  try {
    const expiring = await env.DB.prepare(`
      SELECT hostname, user_id, channel, parent_hostname, managed_dns, provider_hostname_id, status, dns_records, last_error,
             verified_at, grace_expires_at, created_at, updated_at
      FROM custom_domains
      WHERE (grace_expires_at IS NOT NULL AND datetime(grace_expires_at) <= datetime('now'))
         OR status = 'deleting'
         OR (status = 'suspended' AND provider_hostname_id IS NOT NULL)
      LIMIT 100
    `).all<CustomDomain>();

    for (const domain of expiring.results || []) {
      if (domain.status !== 'deleting' && domain.status !== 'suspended') {
        await env.DB.prepare(`
          UPDATE custom_domains
          SET status = 'suspended', grace_expires_at = NULL, updated_at = datetime('now')
          WHERE hostname = ?
        `).bind(domain.hostname).run();
      }

      if (domain.provider_hostname_id) {
        if (!customDomainsConfigured(env)) {
          await env.DB.prepare(`
            UPDATE custom_domains
            SET last_error = 'Custom domain provider is not configured', updated_at = datetime('now')
            WHERE hostname = ?
          `).bind(domain.hostname).run();
          continue;
        }
        try {
          await deleteProviderHostname(env, domain.provider_hostname_id);
        } catch (error) {
          await env.DB.prepare(`
            UPDATE custom_domains
            SET last_error = ?, updated_at = datetime('now')
            WHERE hostname = ?
          `).bind(providerErrorMessage(error), domain.hostname).run();
          continue;
        }
      }

      if (domain.status === 'deleting') {
        if (!domain.provider_hostname_id) {
          if (Date.parse(domain.updated_at) > Date.now() - PROVISIONING_DELETE_GRACE_MS) {
            continue;
          }
          if (!customDomainsConfigured(env)) {
            await env.DB.prepare(`
              UPDATE custom_domains
              SET last_error = 'Custom domain provider is not configured', updated_at = datetime('now')
              WHERE hostname = ?
            `).bind(domain.hostname).run();
            continue;
          }
          try {
            const orphan = await findProviderHostnameByExactName(env, domain.hostname);
            if (orphan) await deleteProviderHostname(env, orphan.id);
          } catch (error) {
            await env.DB.prepare(`
              UPDATE custom_domains
              SET last_error = ?, updated_at = datetime('now')
              WHERE hostname = ?
            `).bind(providerErrorMessage(error), domain.hostname).run();
            continue;
          }
        }
        await env.DB.prepare('DELETE FROM custom_domains WHERE hostname = ?').bind(domain.hostname).run();
      } else {
        await env.DB.prepare(`
          UPDATE custom_domains
          SET provider_hostname_id = NULL, status = 'suspended', grace_expires_at = NULL, last_error = NULL,
              updated_at = datetime('now')
          WHERE hostname = ?
        `).bind(domain.hostname).run();
      }
    }

    if (customDomainsConfigured(env)) {
      const pending = await env.DB.prepare(`
        SELECT * FROM custom_domains
        WHERE status IN ('pending_dns', 'pending_tls', 'error') AND provider_hostname_id IS NOT NULL
        ORDER BY updated_at, hostname
        LIMIT 50
      `).all<SyncableDomain>();
      for (const domain of pending.results) {
        await syncDomain(env, domain, true);
      }
    }
  } catch (error) {
    if (!isMissingCustomDomainsTable(error)) throw error;
  }
}

async function findDomainByHostname(env: Env, hostname: string): Promise<CustomDomain | null> {
  return env.DB.prepare(`
    SELECT hostname, user_id, channel, parent_hostname, managed_dns, provider_hostname_id, status, dns_records, last_error,
           verified_at, grace_expires_at, created_at, updated_at
    FROM custom_domains WHERE hostname = ?
  `).bind(hostname).first<CustomDomain>();
}

function providerState(
  env: Env,
  hostname: CloudflareCustomHostname,
  managedDns: boolean,
  cnameReady: boolean,
  requestedMethod?: ValidationMethod,
): { providerId: string; status: CustomDomainStatus; dnsRecords: DnsRecord[]; error: string | null } {
  const errors = hostname.verification_errors || [];
  let status: CustomDomainStatus;
  if (errors.length > 0 || hostname.status === 'failed' || hostname.ssl?.status === 'validation_timed_out') {
    status = 'error';
  } else if (hostname.status === 'active' && hostname.ssl?.status === 'active') {
    status = 'active';
  } else if (hostname.status === 'active') {
    status = 'pending_tls';
  } else {
    status = 'pending_dns';
  }

  const dnsRecords: DnsRecord[] = [];
  if (!managedDns) {
    if (!cnameReady) {
      dnsRecords.push({ type: 'CNAME', name: hostname.hostname, value: env.CUSTOM_DOMAIN_FALLBACK_HOST! });
      const ownership = hostname.ownership_verification;
      if (hostname.status !== 'active' && ownership?.name && ownership.value) {
        dnsRecords.push({ type: 'TXT', name: ownership.name, value: ownership.value });
      }
    }
    if ((hostname.ssl?.method ?? requestedMethod) !== 'http' && hostname.ssl?.status !== 'active') {
      for (const record of hostname.ssl?.validation_records || []) {
        const value = record.txt_value ?? record.txt_record;
        if (record.txt_name && value && !dnsRecords.some(item => item.name === record.txt_name && item.value === value)) {
          dnsRecords.push({ type: 'TXT', name: record.txt_name, value });
        }
      }
    }
  }

  return {
    providerId: hostname.id,
    status,
    dnsRecords,
    error: errors.length > 0 ? errors.join('; ').slice(0, 500) : null,
  };
}

async function cloudflareRequest<T>(env: Env, path: string, init: RequestInit): Promise<T> {
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(env.CLOUDFLARE_ZONE_ID!)}/custom_hostnames${path}`,
    {
      ...init,
      headers: {
        Authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}`,
        'Content-Type': 'application/json',
      },
    },
  );
  const payload = await response.json().catch(() => null) as CloudflareEnvelope<T> | null;
  if (!response.ok || !payload?.success) {
    const message = payload?.errors?.map(error => error.message).filter(Boolean).join('; ') ||
      `Cloudflare custom hostname request failed (${response.status})`;
    throw new DomainProviderError(message, response.status);
  }
  return payload.result;
}

function ensureProviderConfigured(env: Env): void {
  if (!customDomainsConfigured(env)) {
    throw new DomainProviderError('Custom domain provisioning is not configured', 503);
  }
}

function parseDnsRecords(value: string): DnsRecord[] {
  try {
    const records = JSON.parse(value);
    return Array.isArray(records) ? records : [];
  } catch {
    return [];
  }
}

function stripPort(host: string): string {
  if (host.startsWith('[')) return host.slice(1, host.indexOf(']'));
  return host.split(':')[0] || host;
}

function providerErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 500) : 'Custom domain provider error';
}

function isMissingCustomDomainsTable(error: unknown): boolean {
  return error instanceof Error && /no such table: custom_domains/i.test(error.message);
}
