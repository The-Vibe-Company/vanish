import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import type { VanishConfig } from './config.js';
import type { SiteRoutingConfig } from './site-config.js';

export type AccessMode = 'link' | 'password' | 'email';

export type Presentation = 'none' | 'mobile' | 'tablet' | 'desktop';

/** Server-side site settings (`settings` on site JSON). */
export interface SiteSettingsInfo extends Partial<SiteRoutingConfig> {
  presentation?: Presentation;
  keepUntil?: string | null;
}

/** Access settings sent by the owner. Passwords never come from argv. */
export type AccessInput =
  | { mode: 'link' }
  | { mode: 'password'; password: string }
  | { mode: 'email'; emails: string[] };

export interface AccessDetails {
  mode: AccessMode;
  policyVersion: number;
  passwordConfigured: boolean;
  emailCount?: number;
  allowedEmails?: string[];
}

export interface FileAccessInfo extends AccessDetails {
  uploadId: string;
}

export interface UploadResult {
  url: string;
  id: string;
  filename: string;
  size: number;
  expires: string | null;
  tier?: string;
  deletable?: boolean;
  access?: FileAccessInfo;
}

export interface CreateSiteResult {
  id: string;
  token: string;
  url: string;
  name: string;
  rootPath: string;
  slug: string | null;
  fileCount: number;
  maxFiles: number;
  maxBytes: number | null;
  expires: string | null;
}

export interface CreateReplacementResult {
  id: string;
  token: string;
  targetId: string;
  rootPath: string;
  fileCount: number;
  maxFiles: number;
  maxBytes: number | null;
  expires: string | null;
}

export interface SiteVersionInfo {
  id: string;
  number: number;
  rootPath: string;
  sizeBytes: number;
  fileCount: number;
  createdAt: string;
  createdBy: string | null;
  label: string | null;
  current?: boolean;
}

export interface SiteVersionsResult {
  siteId: string;
  url: string;
  currentVersion: number | null;
  versionsKept: number;
  versionsBytes: number;
  versions: SiteVersionInfo[];
}

export interface RollbackSiteResult {
  ok: true;
  id: string;
  url: string;
  rootPath: string;
  size: number;
  fileCount: number;
  rolledBackTo: number;
  version: SiteVersionInfo;
}

export interface PublishSiteResult {
  ok: true;
  id: string;
  url: string;
  rootPath: string;
  size: number;
  fileCount: number;
  expectedFileCount?: number;
  expires: string | null;
  version?: SiteVersionInfo;
  access?: SiteAccessInfo;
  settings?: SiteSettingsInfo;
}

export interface ApiError {
  error: string;
  code?: string;
  message?: string;
  status?: number;
  hint?: string;
  retryable?: boolean;
  limits?: Record<string, unknown>;
  upgradeRequired?: boolean;
  maxBytes?: number;
  maxTotalBytes?: number;
  usedBytes?: number;
}

export type OrgRole = 'owner' | 'admin' | 'member';

export interface OrgInfo {
  slug: string;
  name: string;
  plan: 'free' | 'pro' | 'unlimited';
  personal: boolean;
  role?: OrgRole;
  current?: boolean;
}

export interface OrgMember {
  user_id: string;
  username: string | null;
  email?: string | null;
  role: OrgRole;
  joined_at: string;
}

export interface OrgInvite {
  invite: {
    id: string;
    org: string;
    role: OrgRole;
    email: string | null;
    github_username: string | null;
    expires_at: string;
  };
  token: string;
  message: string;
}

export function isPaidTier(tier: string): boolean {
  return tier === 'pro' || tier === 'unlimited';
}

export interface MeResult {
  id: string | null;
  username: string | null;
  email: string | null;
  tier: string;
  created_at: string | null;
  org?: OrgInfo;
  orgs?: OrgInfo[];
  key_kind?: 'personal' | 'service';
  stats: {
    total_uploads: number;
    total_sites?: number;
    published_sites?: number;
    total_site_drafts?: number;
    total_bundles?: number;
    upload_bytes?: number;
    site_bytes?: number;
    published_site_bytes?: number;
    draft_site_bytes?: number;
    site_versions_bytes?: number;
    bundle_bytes?: number;
    total_bytes: number;
  };
  limits: {
    maxFileSize: number;
    maxSiteSize?: number;
    maxSiteFiles?: number;
    maxTotalStorage: number | null;
    maxExpiryHours: number | null;
    imageOnly: boolean;
    customTtl: boolean;
    rateLimit: number;
    versionsKept?: number;
  };
}

export interface SiteInfo {
  id: string;
  name: string;
  root_path: string;
  slug: string | null;
  size_bytes: number;
  file_count: number;
  expected_file_count: number;
  url: string;
  expires_at: string | null;
  created_at: string;
  last_activity_at?: string;
  published_at: string | null;
  expired: boolean;
  deleted: boolean;
  access_mode?: AccessMode;
  versionsBytes?: number;
  visits?: { total: number; lastVisitAt: string | null };
  settings?: SiteSettingsInfo;
}

export interface SiteVisits {
  total: number;
  daysRequested: number;
  daysApplied: number;
  firstVisitAt: string | null;
  lastVisitAt: string | null;
  byDay: Array<{ day: string; mobile: number; tablet: number; desktop: number; other: number }>;
}

export interface SiteFileInfo {
  path: string;
  content_type: string | null;
  size_bytes: number;
  created_at: string;
}

export interface KeyInfo {
  prefix: string;
  name: string;
  created_at: string;
  last_used_at: string | null;
  revoked: boolean;
}

export type DomainStatus = 'pending_dns' | 'pending_tls' | 'active' | 'error' | 'suspended' | 'deleting';

export interface DomainInfo {
  hostname: string;
  channel: string;
  parentHostname: string | null;
  managedDns: boolean;
  kind: 'custom_domain' | 'domain_route';
  status: DomainStatus;
  dnsRecords: Array<{ type: 'CNAME' | 'TXT'; name: string; value: string }>;
  lastError: string | null;
  verifiedAt: string | null;
  graceExpiresAt: string | null;
  createdAt: string;
  updatedAt: string;
  url: string;
}

export interface DomainReservationInfo {
  hostname: string;
  slug: string;
  url: string;
  createdAt: string;
  updatedAt: string;
}

export interface DomainListInfo {
  domains: DomainInfo[];
  reservation?: DomainReservationInfo | null;
  limit: number;
  routeLimit?: number;
}

export interface SiteAccessInfo extends AccessDetails {
  siteId: string;
}

export interface CreateKeyResult {
  api_key: string;
  prefix: string;
  name: string;
  message: string;
  kind?: 'personal' | 'service';
  org?: string;
}

export interface CreateBundleResult {
  id: string;
  token: string;
  url: string;
  name: string;
  fileCount: number;
  maxFiles: number;
  maxBytes: number | null;
  expires: string | null;
}

export interface PublishBundleResult {
  ok: true;
  id: string;
  url: string;
  size: number;
  fileCount: number;
  expectedFileCount?: number;
  expires: string | null;
}

export interface BundleInfo {
  id: string;
  name: string;
  url: string;
  size_bytes: number;
  file_count: number;
  expected_file_count: number;
  expires_at: string | null;
  created_at: string;
  published_at: string | null;
  expired: boolean;
  deleted: boolean;
  files?: Array<{
    path: string;
    filename: string;
    content_type: string | null;
    size_bytes: number;
    created_at: string;
  }>;
}

export type CollectionSiteInput = string | { site: string; label?: string | null };

export interface CollectionMemberInfo {
  siteId: string;
  slug: string | null;
  name: string;
  url: string;
  label: string | null;
  position: number;
  presentation: 'none' | 'mobile' | 'tablet' | 'desktop';
  accessMode: AccessMode;
  expiresAt: string | null;
  expired: boolean;
  deleted: boolean;
}

export interface CollectionInfo {
  id: string;
  slug: string;
  title: string;
  url: string;
  createdAt: string;
  expiresAt: string | null;
  expired: boolean;
  siteCount: number;
  liveSiteCount: number;
  sites: CollectionMemberInfo[];
}

export interface CreateCollectionInput {
  title?: string;
  slug?: string;
  sites?: CollectionSiteInput[];
}

export interface PatchCollectionInput {
  title?: string;
  slug?: string;
  sites?: CollectionSiteInput[];
  add?: CollectionSiteInput[];
  remove?: string[];
  reorder?: string[];
  labels?: Record<string, string | null>;
}

interface RequestOptions {
  idempotencyKey?: string;
}

interface PublishSiteOptions extends RequestOptions {
  access?: Exclude<AccessInput, { mode: 'link' }>;
  label?: string;
  settings?: Partial<SiteSettingsInfo>;
}

export class VanishApiError extends Error {
  code: string;
  status: number;
  hint?: string;
  retryable: boolean;
  limits?: Record<string, unknown>;
  upgradeRequired?: boolean;

  constructor(message: string, input: ApiError & { status?: number }) {
    super(message);
    this.name = 'VanishApiError';
    this.code = input.code || 'api_error';
    this.status = input.status || 0;
    this.hint = input.hint;
    this.retryable = input.retryable ?? false;
    this.limits = input.limits;
    this.upgradeRequired = input.upgradeRequired;
  }
}

export class VanishClient {
  private apiUrl: string;
  private apiKey?: string;
  private idempotencyOrg?: string;

  constructor(config: VanishConfig) {
    this.apiUrl = config.api_url.replace(/\/$/, '');
    this.apiKey = config.api_key;
    this.idempotencyOrg = config.idempotencyOrg;
  }

  get baseUrl(): string {
    return this.apiUrl;
  }

  async upload(
    filePath: string,
    options?: { days?: number; idempotencyKey?: string; access?: AccessInput },
  ): Promise<UploadResult> {
    const fileBuffer = readFileSync(filePath);
    const filename = basename(filePath);

    const headers: Record<string, string> = {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(fileBuffer.byteLength),
      'X-Filename': filename,
    };

    if (this.apiKey) {
      headers['Authorization'] = `Bearer ${this.apiKey}`;
    }

    if (options?.days) {
      headers['X-Expires-Days'] = String(options.days);
    }
    if (options?.idempotencyKey) {
      headers['Idempotency-Key'] = this.scopeIdempotencyKey(options.idempotencyKey);
    }
    if (options?.access) {
      headers['X-Access-Mode'] = options.access.mode;
      if (options.access.mode === 'password') {
        // Percent-encoded so non-ASCII passwords survive HTTP headers.
        headers['X-Access-Password'] = encodeURIComponent(options.access.password);
      }
      if (options.access.mode === 'email') {
        headers['X-Access-Emails'] = options.access.emails.join(',');
      }
    }

    const response = await fetch(`${this.apiUrl}/upload`, {
      method: 'POST',
      headers,
      body: fileBuffer,
    });

    if (!response.ok) {
      await throwApiError(response, 'Upload failed');
    }

    return response.json() as Promise<UploadResult>;
  }

  async createSite(input: {
    name: string;
    rootPath: string;
    fileCount: number;
    totalBytes: number;
    slug?: string;
    days?: number;
    until?: string;
    channel?: string;
  }, options?: RequestOptions): Promise<CreateSiteResult> {
    const response = await fetch(`${this.apiUrl}/sites`, {
      method: 'POST',
      headers: this.jsonHeaders(options),
      body: JSON.stringify(input),
    });

    if (!response.ok) {
      await throwApiError(response, 'Failed to create site');
    }

    return response.json() as Promise<CreateSiteResult>;
  }

  async createSiteReplacement(siteIdOrSlug: string, input: {
    name: string;
    rootPath: string;
    fileCount: number;
    totalBytes: number;
    slug?: string;
    days?: number;
    until?: string;
  }, options?: RequestOptions): Promise<CreateReplacementResult> {
    const response = await fetch(`${this.apiUrl}/sites/${encodeURIComponent(siteIdOrSlug)}/replacements`, {
      method: 'POST',
      headers: this.jsonHeaders(options),
      body: JSON.stringify(input),
    });

    if (!response.ok) {
      await throwApiError(response, 'Failed to create site replacement');
    }

    return response.json() as Promise<CreateReplacementResult>;
  }

  async uploadSiteFile(siteId: string, token: string, filePath: string, sitePath: string): Promise<void> {
    const fileBuffer = readFileSync(filePath);
    const headers: Record<string, string> = {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(fileBuffer.byteLength),
      'X-Site-Token': token,
    };

    if (this.apiKey) {
      headers['Authorization'] = `Bearer ${this.apiKey}`;
    }

    const response = await fetch(`${this.apiUrl}/sites/${siteId}/files?path=${encodeURIComponent(sitePath)}`, {
      method: 'PUT',
      headers,
      body: fileBuffer,
    });

    if (!response.ok) {
      await throwApiError(response, `Failed to upload ${sitePath}`);
    }
  }

  async publishSite(siteId: string, token: string, options?: PublishSiteOptions): Promise<PublishSiteResult> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Site-Token': token,
    };

    if (this.apiKey) {
      headers['Authorization'] = `Bearer ${this.apiKey}`;
    }
    if (options?.idempotencyKey) {
      headers['Idempotency-Key'] = this.scopeIdempotencyKey(options.idempotencyKey);
    }

    const body: Record<string, unknown> = {};
    if (options?.access) {
      body.access = options.access;
    }
    if (options?.label !== undefined) {
      body.label = options.label;
    }
    if (options?.settings !== undefined) {
      body.settings = options.settings;
    }

    const response = await fetch(`${this.apiUrl}/sites/${siteId}/publish`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      await throwApiError(response, 'Failed to publish site');
    }

    return response.json() as Promise<PublishSiteResult>;
  }

  async publishSiteReplacement(
    siteIdOrSlug: string,
    draftId: string,
    token: string,
    options?: {
      slug?: string;
      days?: number;
      until?: string;
      access?: Exclude<AccessInput, { mode: 'link' }>;
      label?: string;
      settings?: Partial<SiteSettingsInfo>;
    },
    requestOptions?: RequestOptions,
  ): Promise<PublishSiteResult> {
    const headers: Record<string, string> = {
      ...this.jsonHeaders(requestOptions),
      'X-Site-Token': token,
    };

    const response = await fetch(`${this.apiUrl}/sites/${encodeURIComponent(siteIdOrSlug)}/replacements/${draftId}/publish`, {
      method: 'POST',
      headers,
      body: JSON.stringify(options || {}),
    });

    if (!response.ok) {
      await throwApiError(response, 'Failed to publish site replacement');
    }

    return response.json() as Promise<PublishSiteResult>;
  }

  async listSites(options: { active?: boolean; limit?: number; offset?: number; expiring?: number } = {}): Promise<{ sites: SiteInfo[]; limit: number; offset: number }> {
    const params = new URLSearchParams();
    if (options.active !== undefined) params.set('active', String(options.active));
    if (options.limit !== undefined) params.set('limit', String(options.limit));
    if (options.offset !== undefined) params.set('offset', String(options.offset));
    if (options.expiring !== undefined) params.set('expiring', String(options.expiring));
    const query = params.toString() ? `?${params.toString()}` : '';
    const response = await fetch(`${this.apiUrl}/sites${query}`, {
      headers: this.authHeaders(),
    });

    if (!response.ok) {
      await throwApiError(response, 'Failed to list sites');
    }

    return response.json() as Promise<{ sites: SiteInfo[]; limit: number; offset: number }>;
  }

  async getSite(siteIdOrSlug: string): Promise<SiteInfo> {
    const response = await fetch(`${this.apiUrl}/sites/${encodeURIComponent(siteIdOrSlug)}`, {
      headers: this.authHeaders(),
    });

    if (!response.ok) {
      await throwApiError(response, 'Failed to get site');
    }

    return response.json() as Promise<SiteInfo>;
  }

  async getSiteVisits(site: string, days: number): Promise<SiteVisits> {
    const response = await fetch(`${this.apiUrl}/sites/${encodeURIComponent(site)}/visits?days=${days}`, {
      headers: this.authHeaders(),
    });

    if (!response.ok) {
      await throwApiError(response, 'Failed to get site visits');
    }

    return response.json() as Promise<SiteVisits>;
  }

  async getSiteFiles(siteIdOrSlug: string): Promise<{ site: SiteInfo; files: SiteFileInfo[] }> {
    const response = await fetch(`${this.apiUrl}/sites/${encodeURIComponent(siteIdOrSlug)}/files`, {
      headers: this.authHeaders(),
    });

    if (!response.ok) {
      await throwApiError(response, 'Failed to list site files');
    }

    return response.json() as Promise<{ site: SiteInfo; files: SiteFileInfo[] }>;
  }

  async listSiteVersions(siteIdOrSlug: string): Promise<SiteVersionsResult> {
    const response = await fetch(`${this.apiUrl}/sites/${encodeURIComponent(siteIdOrSlug)}/versions`, {
      headers: this.authHeaders(),
    });

    if (!response.ok) {
      await throwApiError(response, 'Failed to list site versions');
    }

    return response.json() as Promise<SiteVersionsResult>;
  }

  async rollbackSiteVersion(siteIdOrSlug: string, versionNumber: number): Promise<RollbackSiteResult> {
    const response = await fetch(
      `${this.apiUrl}/sites/${encodeURIComponent(siteIdOrSlug)}/versions/${versionNumber}/rollback`,
      {
        method: 'POST',
        headers: this.authHeaders(),
      },
    );

    if (!response.ok) {
      await throwApiError(response, 'Failed to roll back site');
    }

    return response.json() as Promise<RollbackSiteResult>;
  }

  async getSiteChannel(channel: string): Promise<{ channel: string; site: SiteInfo } | null> {
    const response = await fetch(`${this.apiUrl}/sites/channels/${encodeURIComponent(channel)}`, {
      headers: this.authHeaders(),
    });

    if (response.status === 404) {
      return null;
    }
    if (!response.ok) {
      await throwApiError(response, 'Failed to get site channel');
    }

    return response.json() as Promise<{ channel: string; site: SiteInfo }>;
  }

  async patchSite(siteIdOrSlug: string, input: { rootPath?: string; slug?: string; days?: number; until?: string }): Promise<SiteInfo> {
    const response = await fetch(`${this.apiUrl}/sites/${encodeURIComponent(siteIdOrSlug)}`, {
      method: 'PATCH',
      headers: this.jsonHeaders(),
      body: JSON.stringify(input),
    });

    if (!response.ok) {
      await throwApiError(response, 'Failed to update site');
    }

    return response.json() as Promise<SiteInfo>;
  }

  async deleteSite(siteId: string, token?: string): Promise<void> {
    const headers: Record<string, string> = {};

    if (this.apiKey) {
      headers['Authorization'] = `Bearer ${this.apiKey}`;
    }
    if (token) {
      headers['X-Site-Token'] = token;
    }

    const response = await fetch(`${this.apiUrl}/sites/${encodeURIComponent(siteId)}`, {
      method: 'DELETE',
      headers,
    });

    if (!response.ok) {
      await throwApiError(response, 'Failed to delete site');
    }
  }

  async getSiteAccess(siteIdOrSlug: string): Promise<SiteAccessInfo> {
    const response = await fetch(`${this.apiUrl}/sites/${encodeURIComponent(siteIdOrSlug)}/access`, {
      headers: this.authHeaders(),
    });
    if (!response.ok) {
      await throwApiError(response, 'Failed to get site access');
    }
    return response.json() as Promise<SiteAccessInfo>;
  }

  async updateSiteSettings(
    siteIdOrSlug: string,
    settings: Partial<SiteSettingsInfo>,
  ): Promise<{ siteId: string; settings: SiteSettingsInfo }> {
    const response = await fetch(`${this.apiUrl}/sites/${encodeURIComponent(siteIdOrSlug)}/settings`, {
      method: 'PATCH',
      headers: this.jsonHeaders(),
      body: JSON.stringify(settings),
    });
    if (!response.ok) {
      await throwApiError(response, 'Failed to update site settings');
    }
    return response.json() as Promise<{ siteId: string; settings: SiteSettingsInfo }>;
  }

  async setSiteAccess(
    siteIdOrSlug: string,
    input: AccessInput,
  ): Promise<SiteAccessInfo> {
    const response = await fetch(`${this.apiUrl}/sites/${encodeURIComponent(siteIdOrSlug)}/access`, {
      method: 'PATCH',
      headers: this.jsonHeaders(),
      body: JSON.stringify(input),
    });
    if (!response.ok) {
      await throwApiError(response, 'Failed to update site access');
    }
    return response.json() as Promise<SiteAccessInfo>;
  }

  async getFileAccess(uploadId: string): Promise<FileAccessInfo> {
    const response = await fetch(`${this.apiUrl}/uploads/${encodeURIComponent(uploadId)}/access`, {
      headers: this.authHeaders(),
    });
    if (!response.ok) {
      await throwApiError(response, 'Failed to get file access');
    }
    return response.json() as Promise<FileAccessInfo>;
  }

  async setFileAccess(uploadId: string, input: AccessInput): Promise<FileAccessInfo> {
    const response = await fetch(`${this.apiUrl}/uploads/${encodeURIComponent(uploadId)}/access`, {
      method: 'PATCH',
      headers: this.jsonHeaders(),
      body: JSON.stringify(input),
    });
    if (!response.ok) {
      await throwApiError(response, 'Failed to update file access');
    }
    return response.json() as Promise<FileAccessInfo>;
  }

  async createDomain(hostname: string, channel: string): Promise<DomainInfo> {
    const response = await fetch(`${this.apiUrl}/domains`, {
      method: 'POST',
      headers: this.jsonHeaders(),
      body: JSON.stringify({ hostname, channel }),
    });
    if (!response.ok) {
      await throwApiError(response, 'Failed to add custom domain');
    }
    return response.json() as Promise<DomainInfo>;
  }

  async listDomains(): Promise<DomainListInfo> {
    const response = await fetch(`${this.apiUrl}/domains`, { headers: this.authHeaders() });
    if (!response.ok) {
      await throwApiError(response, 'Failed to list custom domains');
    }
    return response.json() as Promise<DomainListInfo>;
  }

  async reserveDomainNamespace(slug: string): Promise<DomainReservationInfo> {
    const response = await fetch(`${this.apiUrl}/domains/reservation`, {
      method: 'POST',
      headers: this.jsonHeaders(),
      body: JSON.stringify({ slug }),
    });
    if (!response.ok) {
      await throwApiError(response, 'Failed to reserve Vanish namespace');
    }
    return response.json() as Promise<DomainReservationInfo>;
  }

  async releaseDomainNamespace(): Promise<{ ok: true; hostname: string }> {
    const response = await fetch(`${this.apiUrl}/domains/reservation`, {
      method: 'DELETE',
      headers: this.authHeaders(),
    });
    if (!response.ok) {
      await throwApiError(response, 'Failed to release Vanish namespace');
    }
    return response.json() as Promise<{ ok: true; hostname: string }>;
  }

  async getDomain(hostname: string): Promise<DomainInfo> {
    const response = await fetch(`${this.apiUrl}/domains/${encodeURIComponent(hostname)}`, {
      headers: this.authHeaders(),
    });
    if (!response.ok) {
      await throwApiError(response, 'Failed to get custom domain');
    }
    return response.json() as Promise<DomainInfo>;
  }

  async verifyDomain(hostname: string): Promise<DomainInfo> {
    const response = await fetch(`${this.apiUrl}/domains/${encodeURIComponent(hostname)}/verify`, {
      method: 'POST',
      headers: this.authHeaders(),
    });
    if (!response.ok) {
      await throwApiError(response, 'Failed to verify custom domain');
    }
    return response.json() as Promise<DomainInfo>;
  }

  async attachDomain(hostname: string, channel: string): Promise<DomainInfo> {
    const response = await fetch(`${this.apiUrl}/domains/${encodeURIComponent(hostname)}`, {
      method: 'PATCH',
      headers: this.jsonHeaders(),
      body: JSON.stringify({ channel }),
    });
    if (!response.ok) {
      await throwApiError(response, 'Failed to attach custom domain');
    }
    return response.json() as Promise<DomainInfo>;
  }

  async deleteDomain(hostname: string): Promise<{ ok: true; hostname: string; status?: string }> {
    const response = await fetch(`${this.apiUrl}/domains/${encodeURIComponent(hostname)}`, {
      method: 'DELETE',
      headers: this.authHeaders(),
    });
    if (!response.ok) {
      await throwApiError(response, 'Failed to remove custom domain');
    }
    return response.json() as Promise<{ ok: true; hostname: string; status?: string }>;
  }

  async listKeys(): Promise<KeyInfo[]> {
    const response = await fetch(`${this.apiUrl}/keys`, {
      headers: this.authHeaders(),
    });

    if (!response.ok) {
      await throwApiError(response, 'Failed to list API keys');
    }

    const data = await response.json() as { keys: KeyInfo[] };
    return data.keys;
  }

  async createKey(name?: string, org?: string, kind?: 'personal' | 'service'): Promise<CreateKeyResult> {
    const response = await fetch(`${this.apiUrl}/keys`, {
      method: 'POST',
      headers: this.jsonHeaders(),
      body: JSON.stringify({ name, org, kind }),
    });

    if (!response.ok) {
      await throwApiError(response, 'Failed to create API key');
    }

    return response.json() as Promise<CreateKeyResult>;
  }

  async revokeKey(prefix: string): Promise<void> {
    const response = await fetch(`${this.apiUrl}/keys/${encodeURIComponent(prefix)}`, {
      method: 'DELETE',
      headers: this.authHeaders(),
    });

    if (!response.ok) {
      await throwApiError(response, 'Failed to revoke API key');
    }
  }

  async createBundle(input: {
    name: string;
    fileCount: number;
    totalBytes: number;
    days?: number;
  }, options?: RequestOptions): Promise<CreateBundleResult> {
    const response = await fetch(`${this.apiUrl}/bundles`, {
      method: 'POST',
      headers: this.jsonHeaders(options),
      body: JSON.stringify(input),
    });

    if (!response.ok) {
      await throwApiError(response, 'Failed to create bundle');
    }

    return response.json() as Promise<CreateBundleResult>;
  }

  async uploadBundleFile(bundleId: string, token: string, filePath: string, bundlePath: string): Promise<void> {
    const fileBuffer = readFileSync(filePath);
    const headers: Record<string, string> = {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(fileBuffer.byteLength),
      'X-Bundle-Token': token,
    };

    if (this.apiKey) {
      headers['Authorization'] = `Bearer ${this.apiKey}`;
    }

    const response = await fetch(`${this.apiUrl}/bundles/${bundleId}/files?path=${encodeURIComponent(bundlePath)}`, {
      method: 'PUT',
      headers,
      body: fileBuffer,
    });

    if (!response.ok) {
      await throwApiError(response, `Failed to upload ${bundlePath}`);
    }
  }

  async publishBundle(bundleId: string, token: string, options?: RequestOptions): Promise<PublishBundleResult> {
    const headers: Record<string, string> = {
      'X-Bundle-Token': token,
    };

    if (this.apiKey) {
      headers['Authorization'] = `Bearer ${this.apiKey}`;
    }
    if (options?.idempotencyKey) {
      headers['Idempotency-Key'] = this.scopeIdempotencyKey(options.idempotencyKey);
    }

    const response = await fetch(`${this.apiUrl}/bundles/${bundleId}/publish`, {
      method: 'POST',
      headers,
    });

    if (!response.ok) {
      await throwApiError(response, 'Failed to publish bundle');
    }

    return response.json() as Promise<PublishBundleResult>;
  }

  async deleteBundle(bundleId: string, token?: string): Promise<void> {
    const headers: Record<string, string> = {};
    if (this.apiKey) {
      headers['Authorization'] = `Bearer ${this.apiKey}`;
    }
    if (token) {
      headers['X-Bundle-Token'] = token;
    }

    const response = await fetch(`${this.apiUrl}/bundles/${encodeURIComponent(bundleId)}`, {
      method: 'DELETE',
      headers,
    });

    if (!response.ok) {
      await throwApiError(response, 'Failed to delete bundle');
    }
  }

  async listBundles(options: { active?: boolean; limit?: number; offset?: number } = {}): Promise<{ bundles: BundleInfo[]; limit: number; offset: number }> {
    const params = new URLSearchParams();
    if (options.active !== undefined) params.set('active', String(options.active));
    if (options.limit !== undefined) params.set('limit', String(options.limit));
    if (options.offset !== undefined) params.set('offset', String(options.offset));
    const query = params.toString() ? `?${params.toString()}` : '';
    const response = await fetch(`${this.apiUrl}/bundles${query}`, {
      headers: this.authHeaders(),
    });

    if (!response.ok) {
      await throwApiError(response, 'Failed to list bundles');
    }

    return response.json() as Promise<{ bundles: BundleInfo[]; limit: number; offset: number }>;
  }

  async getBundle(bundleId: string): Promise<BundleInfo> {
    const response = await fetch(`${this.apiUrl}/bundles/${encodeURIComponent(bundleId)}`, {
      headers: this.authHeaders(),
    });

    if (!response.ok) {
      await throwApiError(response, 'Failed to get bundle');
    }

    return response.json() as Promise<BundleInfo>;
  }

  async createCollection(input: CreateCollectionInput): Promise<CollectionInfo> {
    const response = await fetch(`${this.apiUrl}/collections`, {
      method: 'POST',
      headers: this.jsonHeaders(),
      body: JSON.stringify(input),
    });

    if (!response.ok) {
      await throwApiError(response, 'Failed to create collection');
    }

    return response.json() as Promise<CollectionInfo>;
  }

  async listCollections(options: { active?: boolean; limit?: number; offset?: number } = {}): Promise<{ collections: CollectionInfo[]; limit: number; offset: number }> {
    const params = new URLSearchParams();
    if (options.active !== undefined) params.set('active', String(options.active));
    if (options.limit !== undefined) params.set('limit', String(options.limit));
    if (options.offset !== undefined) params.set('offset', String(options.offset));
    const query = params.toString() ? `?${params.toString()}` : '';
    const response = await fetch(`${this.apiUrl}/collections${query}`, {
      headers: this.authHeaders(),
    });

    if (!response.ok) {
      await throwApiError(response, 'Failed to list collections');
    }

    return response.json() as Promise<{ collections: CollectionInfo[]; limit: number; offset: number }>;
  }

  async getCollection(id: string): Promise<CollectionInfo> {
    const response = await fetch(`${this.apiUrl}/collections/${encodeURIComponent(id)}`, {
      headers: this.authHeaders(),
    });

    if (!response.ok) {
      await throwApiError(response, 'Failed to get collection');
    }

    return response.json() as Promise<CollectionInfo>;
  }

  async patchCollection(id: string, input: PatchCollectionInput): Promise<CollectionInfo> {
    const response = await fetch(`${this.apiUrl}/collections/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: this.jsonHeaders(),
      body: JSON.stringify(input),
    });

    if (!response.ok) {
      await throwApiError(response, 'Failed to update collection');
    }

    return response.json() as Promise<CollectionInfo>;
  }

  async deleteCollection(id: string): Promise<{ ok: true; id: string }> {
    const response = await fetch(`${this.apiUrl}/collections/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: this.authHeaders(),
    });

    if (!response.ok) {
      await throwApiError(response, 'Failed to delete collection');
    }

    return response.json() as Promise<{ ok: true; id: string }>;
  }

  async me(): Promise<MeResult> {
    if (!this.apiKey) {
      throw new Error('Authentication required. Use `vanish login` first.');
    }

    const response = await fetch(`${this.apiUrl}/me`, {
      headers: { Authorization: `Bearer ${this.apiKey}` },
    });

    if (!response.ok) {
      await throwApiError(response, 'Failed to fetch user info');
    }

    return response.json() as Promise<MeResult>;
  }

  listOrgs(): Promise<{ orgs: OrgInfo[]; current: string | null }> {
    return this.orgRequest('/orgs');
  }

  createOrg(slug: string, name?: string): Promise<{ org: OrgInfo }> {
    return this.orgRequest('/orgs', 'POST', { slug, name });
  }

  useOrg(org: string): Promise<{ org: OrgInfo; note: string }> {
    return this.orgRequest('/me/org', 'POST', { org });
  }

  listOrgMembers(org: string): Promise<{ members: OrgMember[] }> {
    return this.orgRequest(`/orgs/${encodeURIComponent(org)}/members`);
  }

  inviteOrgMember(org: string, identity: { email: string } | { github_username: string }, role: Exclude<OrgRole, 'owner'>): Promise<OrgInvite> {
    return this.orgRequest(`/orgs/${encodeURIComponent(org)}/invites`, 'POST', { ...identity, role });
  }

  removeOrgMember(org: string, userId: string): Promise<{ ok: true; org: string; user_id: string }> {
    return this.orgRequest(`/orgs/${encodeURIComponent(org)}/members/${encodeURIComponent(userId)}`, 'DELETE');
  }

  acceptOrgInvite(token: string): Promise<{ org: OrgInfo }> {
    return this.orgRequest('/orgs/invites/accept', 'POST', { token });
  }

  setOrgMemberRole(org: string, userId: string, role: OrgRole): Promise<{ member: OrgMember }> {
    return this.orgRequest(`/orgs/${encodeURIComponent(org)}/members/${encodeURIComponent(userId)}`, 'PATCH', { role });
  }

  private async orgRequest<T>(path: string, method = 'GET', body?: object): Promise<T> {
    const response = await fetch(`${this.apiUrl}${path}`, {
      method,
      headers: body ? this.jsonHeaders() : this.authHeaders(),
      body: body && JSON.stringify(body),
    });
    if (!response.ok) {
      await throwApiError(response, 'Organization request failed');
    }
    return response.json() as Promise<T>;
  }

  async health(): Promise<{ status: string; version: string }> {
    const response = await fetch(`${this.apiUrl}/health`);
    return response.json() as Promise<{ status: string; version: string }>;
  }

  private authHeaders(): Record<string, string> {
    const headers: Record<string, string> = {};
    if (this.apiKey) {
      headers['Authorization'] = `Bearer ${this.apiKey}`;
    }
    return headers;
  }

  private scopeIdempotencyKey(key: string): string {
    if (!this.idempotencyOrg) return key;
    // The Worker currently stores retry records per user. Keep each team's
    // retries stable across its keys without sharing a cache with other orgs.
    const hash = createHash('sha256').update(JSON.stringify([this.idempotencyOrg, key.trim()])).digest('hex');
    return `org:${hash}`;
  }

  private jsonHeaders(options?: RequestOptions): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };

    if (this.apiKey) {
      headers['Authorization'] = `Bearer ${this.apiKey}`;
    }
    if (options?.idempotencyKey) {
      headers['Idempotency-Key'] = this.scopeIdempotencyKey(options.idempotencyKey);
    }

    return headers;
  }
}

async function throwApiError(response: Response, fallback: string): Promise<never> {
  let message = fallback;
  let input: ApiError = { error: fallback, status: response.status };
  try {
    const error = await response.json() as ApiError;
    input = { ...error, status: error.status || response.status };
    message = error.message || error.error || message;
  } catch {
    message = `${fallback} (status ${response.status})`;
  }
  throw new VanishApiError(message, input);
}
