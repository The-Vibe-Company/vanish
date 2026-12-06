export interface Env {
  BUCKET: R2Bucket;
  DB: D1Database;
  BASE_URL: string;
  SELF_HOSTED: string;
  DEFAULT_TIER: string;
  PRODUCT_EVENTS?: string;
  STATS_TOKEN?: string;
  POSTHOG_KEY?: string;
  POSTHOG_HOST?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  STRIPE_PRICE_ID?: string;
  STRIPE_PRO_PRICE_ID_EUR_10?: string;
  CLOUDFLARE_API_TOKEN?: string;
  CLOUDFLARE_ZONE_ID?: string;
  CUSTOM_DOMAIN_FALLBACK_HOST?: string;
  ACCESS_SESSION_SECRET?: string;
  RESEND_API_KEY?: string;
  ACCESS_EMAIL_FROM?: string;
  /** Optional ops alert email address for billing incidents (e.g. duplicate subscriptions). */
  OPS_ALERT_EMAIL?: string;
  /** Comma-separated org slugs forced to the unlimited plan at resolution time. */
  UNLIMITED_ORG_SLUGS?: string;
}

export type Tier = 'anonymous' | 'free' | 'pro' | 'unlimited';
/** Plans an org can hold. `unlimited` is assigned by ops only, never sold. */
export type OrgPlan = Exclude<Tier, 'anonymous'>;
export type PaidTier = Extract<Tier, 'pro' | 'unlimited'>;
/** Tiers that can be bought through Stripe checkout. */
export type PurchasableTier = Extract<Tier, 'pro'>;

export interface User {
  id: string;
  github_id: number | null;
  email: string | null;
  github_username: string | null;
  /**
   * In request context (auth middleware) this is the effective plan of the
   * active org. The users.tier column itself is the personal billing tier,
   * mirrored onto the personal org.
   */
  tier: Tier;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  created_at: string;
  updated_at: string;
}

export type OrgRole = 'owner' | 'admin' | 'member';
export type ApiKeyKind = 'personal' | 'service';

export interface Org {
  id: string;
  slug: string;
  name: string;
  plan: OrgPlan;
  personal: number;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  created_at: string;
  updated_at: string;
}

/** The org a request acts for, resolved from the API key by the auth middleware. */
export interface ActiveOrg {
  id: string;
  slug: string;
  name: string;
  /** Effective plan (UNLIMITED_ORG_SLUGS applied). */
  plan: OrgPlan;
  personal: boolean;
  /** Role of the caller; service keys always act as `member`. */
  role: OrgRole;
}

export interface Upload {
  id: string;
  user_id: string | null;
  org_id?: string | null;
  filename: string;
  content_type: string | null;
  size_bytes: number;
  expires_at: string | null;
  created_at: string;
  deleted_at: string | null;
}

export interface Site {
  id: string;
  user_id: string | null;
  org_id?: string | null;
  name: string;
  root_path: string;
  slug: string | null;
  upload_token: string | null;
  size_bytes: number;
  file_count: number;
  expected_file_count: number;
  expires_at: string | null;
  published_at: string | null;
  created_at: string;
  last_activity_at?: string | null;
  deleted_at: string | null;
  access_mode?: 'link' | 'password';
}

export interface SiteFile {
  site_id: string;
  path: string;
  content_type: string | null;
  size_bytes: number;
  r2_key: string;
  created_at: string;
}

export const PRESENTATIONS = ['none', 'mobile', 'tablet', 'desktop'] as const;
export type Presentation = (typeof PRESENTATIONS)[number];

export interface SiteRewrite {
  source: string;
  destination: string;
}

export interface SiteSettings {
  presentation: Presentation;
  cleanUrls: boolean;
  spaFallback: boolean;
  rewrites: SiteRewrite[];
  notFoundPath: string | null;
  keepUntil: string | null;
}

export interface SiteSettingsRow {
  site_id: string;
  presentation: Presentation;
  clean_urls: number;
  spa_fallback: number;
  rewrites_json: string | null;
  not_found_path: string | null;
  keep_until: string | null;
  updated_at: string;
}

export interface SiteVersion {
  id: string;
  site_id: string;
  number: number;
  root_path: string;
  size_bytes: number;
  file_count: number;
  created_at: string;
  created_by: string | null;
  label: string | null;
}

export interface SiteVersionFile {
  version_id: string;
  path: string;
  r2_key: string;
  size_bytes: number;
  content_type: string | null;
}

export type CustomDomainStatus =
  | 'pending_dns'
  | 'pending_tls'
  | 'active'
  | 'error'
  | 'suspended'
  | 'deleting';

export interface CustomDomain {
  hostname: string;
  user_id: string;
  org_id?: string | null;
  channel: string;
  parent_hostname: string | null;
  managed_dns: number;
  provider_hostname_id: string | null;
  status: CustomDomainStatus;
  dns_records: string;
  last_error: string | null;
  verified_at: string | null;
  grace_expires_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface DomainReservation {
  hostname: string;
  slug: string;
  user_id: string;
  org_id?: string | null;
  created_at: string;
  updated_at: string;
}

export type AccessMode = 'link' | 'password' | 'email';

export interface AccessPolicy {
  mode: AccessMode;
  password_hash: string | null;
  password_salt: string | null;
  /** JSON array of lowercase emails when mode is 'email'. */
  allowed_emails: string | null;
  policy_version: number;
  created_at: string;
  updated_at: string;
}

export interface SiteAccess extends AccessPolicy {
  site_id: string;
}

export interface UploadAccess extends AccessPolicy {
  upload_id: string;
}

export interface Bundle {
  id: string;
  user_id: string | null;
  org_id?: string | null;
  name: string;
  upload_token: string | null;
  size_bytes: number;
  file_count: number;
  expected_file_count: number;
  expires_at: string | null;
  published_at: string | null;
  created_at: string;
  deleted_at: string | null;
}

export interface BundleFile {
  bundle_id: string;
  path: string;
  filename: string;
  content_type: string | null;
  size_bytes: number;
  r2_key: string;
  created_at: string;
}

export const TIER_LIMITS = {
  anonymous: {
    maxFileSize: 300 * 1024 * 1024, // 300 MB
    maxSiteSize: 300 * 1024 * 1024, // 300 MB
    maxSiteFiles: 100,
    maxTotalStorage: null, // no total limit (ephemeral, 24h)
    maxExpiryHours: 24,
    rateLimit: 10, // per hour
    imageOnly: true,
    customTtl: false,
    presentation: false,
    versionsKept: 0,
    visitStats: false,
  },
  free: {
    maxFileSize: 50 * 1024 * 1024, // 50 MB
    maxSiteSize: 50 * 1024 * 1024, // bounded by total storage
    maxSiteFiles: 500,
    maxTotalStorage: 50 * 1024 * 1024, // 50 MB total
    maxExpiryHours: 48,
    rateLimit: 50,
    imageOnly: false,
    customTtl: false,
    presentation: true,
    versionsKept: 3,
    visitStats: false,
  },
  pro: {
    maxFileSize: 1024 * 1024 * 1024, // 1 GB
    maxSiteSize: 10 * 1024 * 1024 * 1024, // bounded by total storage
    maxSiteFiles: 5000,
    maxTotalStorage: 10 * 1024 * 1024 * 1024, // 10 GB total
    maxExpiryHours: 30 * 24, // 30 days default
    maxCustomExpiryDays: 365,
    rateLimit: 500,
    imageOnly: false,
    customTtl: true,
    presentation: true,
    versionsKept: 20,
    visitStats: true,
  },
  // Assigned by ops only (org plan), never purchasable.
  unlimited: {
    maxFileSize: 5 * 1024 * 1024 * 1024, // 5 GB
    maxSiteSize: 5 * 1024 * 1024 * 1024 * 1024, // sanity bound only, no total cap
    maxSiteFiles: 50000,
    maxTotalStorage: null, // no total limit
    maxExpiryHours: null, // no forced expiry
    maxCustomExpiryDays: 36500, // optional expiry, up to ~100 years
    rateLimit: 5000,
    imageOnly: false,
    customTtl: true,
    presentation: true,
    versionsKept: 50,
    visitStats: true,
  },
} as const;

/** Custom domains and domain routes per org. */
export const DOMAIN_LIMITS: Record<Exclude<Tier, 'anonymous'>, { customDomains: number; routes: number }> = {
  free: { customDomains: 0, routes: 0 },
  pro: { customDomains: 1, routes: 20 },
  unlimited: { customDomains: 500, routes: 500 },
};

export const PLAN_PRICES_EUR: Record<PurchasableTier, number> = {
  pro: 10,
};

export function isPaidTier(tier: Tier): tier is PaidTier {
  return tier === 'pro' || tier === 'unlimited';
}

// Blocked executable file extensions
export const BLOCKED_EXTENSIONS = new Set([
  '.exe', '.bat', '.cmd', '.com', '.msi', '.scr',
  '.sh', '.bash', '.ps1', '.psm1',
]);

// Allowed image extensions for anonymous tier
export const ALLOWED_IMAGE_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg',
  '.bmp', '.tiff', '.tif', '.avif', '.heic', '.heif', '.ico',
]);
