import { scryptAsync } from '@noble/hashes/scrypt.js';
import type { AccessMode, AccessPolicy, Env, SiteAccess, Tier, UploadAccess } from '../types.js';
import { isPaidTier } from '../types.js';
import { pickLocale, type Locale } from './locale.js';

const SCRYPT_OPTIONS = {
  N: 2 ** 14,
  r: 8,
  p: 1,
  dkLen: 32,
  asyncTick: 5,
} as const;
const SESSION_SECONDS = 12 * 60 * 60;
const COOKIE_PREFIX = 'vnsh_access_';
const FILE_COOKIE_PREFIX = 'vnsh_file_access_';

export async function hashSitePassword(password: string, salt?: Uint8Array): Promise<{ hash: string; salt: string }> {
  const actualSalt = salt || crypto.getRandomValues(new Uint8Array(16));
  const derived = await scryptAsync(password, actualSalt, SCRYPT_OPTIONS);
  return {
    hash: bytesToBase64Url(derived),
    salt: bytesToBase64Url(actualSalt),
  };
}

export async function verifySitePassword(password: string, expectedHash: string, salt: string): Promise<boolean> {
  const candidate = await hashSitePassword(password, base64UrlToBytes(salt));
  return timingSafeEqual(candidate.hash, expectedHash);
}

export const MAX_ALLOWED_EMAILS = 50;
const EMAIL_PATTERN = /^[^\s@<>()",;]+@[^\s@<>()",;]+\.[^\s@<>()",;]+$/;

/** A protected resource: a mini-site, or a file served under /f/. */
export type AccessSubject =
  | { kind: 'site'; id: string }
  | { kind: 'upload'; id: string };

export async function getSiteAccess(env: Env, siteId: string): Promise<SiteAccess | null> {
  return env.DB.prepare(`
    SELECT site_id, mode, password_hash, password_salt, allowed_emails, policy_version, created_at, updated_at
    FROM site_access
    WHERE site_id = ?
  `).bind(siteId).first<SiteAccess>();
}

export async function getUploadAccess(env: Env, uploadId: string): Promise<UploadAccess | null> {
  return env.DB.prepare(`
    SELECT upload_id, mode, password_hash, password_salt, allowed_emails, policy_version, created_at, updated_at
    FROM upload_access
    WHERE upload_id = ?
  `).bind(uploadId).first<UploadAccess>();
}

export async function getAccessPolicy(env: Env, subject: AccessSubject): Promise<AccessPolicy | null> {
  return subject.kind === 'site' ? getSiteAccess(env, subject.id) : getUploadAccess(env, subject.id);
}

export function isProtectedPolicy(policy: AccessPolicy | null | undefined): policy is AccessPolicy {
  return Boolean(policy && policy.mode !== 'link');
}

export async function hasSiteAccess(request: Request, env: Env, access: SiteAccess): Promise<boolean> {
  return hasAccess(request, env, { kind: 'site', id: access.site_id }, access);
}

export async function hasAccess(
  request: Request,
  env: Env,
  subject: AccessSubject,
  policy: AccessPolicy,
): Promise<boolean> {
  if (policy.mode === 'link') {
    return true;
  }
  if (!accessProtectionConfigured(env)) {
    return false;
  }

  const token = parseCookies(request.headers.get('Cookie'))[subjectCookieName(subject)];
  if (!token) {
    return false;
  }

  return verifyAccessToken(token, subject, policy.policy_version, env.ACCESS_SESSION_SECRET!);
}

export function accessProtectionConfigured(env: Env): boolean {
  return Boolean(env.ACCESS_SESSION_SECRET && env.ACCESS_SESSION_SECRET.length >= 32);
}

export function emailAccessConfigured(env: Env): boolean {
  return accessProtectionConfigured(env) && Boolean(env.RESEND_API_KEY && env.ACCESS_EMAIL_FROM);
}

export async function createAccessCookie(
  siteId: string,
  policyVersion: number,
  secret: string,
): Promise<string> {
  return createSubjectAccessCookie({ kind: 'site', id: siteId }, policyVersion, secret);
}

/**
 * Site cookies are host-only with Path=/ (each site has its own host in production).
 * File cookies live on the shared vanish.sh origin, so they are limited to /f/.
 */
export async function createSubjectAccessCookie(
  subject: AccessSubject,
  policyVersion: number,
  secret: string,
): Promise<string> {
  const expires = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
  const claims = subject.kind === 'site'
    ? { siteId: subject.id, policyVersion, expires }
    : { uploadId: subject.id, policyVersion, expires };
  const payload = bytesToBase64Url(new TextEncoder().encode(JSON.stringify(claims)));
  const signature = await sign(payload, secret);
  const path = subject.kind === 'site' ? '/' : '/f/';
  return `${subjectCookieName(subject)}=${payload}.${signature}; Path=${path}; Max-Age=${SESSION_SECONDS}; HttpOnly; Secure; SameSite=Lax`;
}

/**
 * Validates an owner-supplied allowlist. Accepts an array or a comma/space separated string.
 */
export function parseAllowedEmailsInput(
  input: unknown,
): { ok: true; emails: string[] } | { ok: false; error: string } {
  const list = Array.isArray(input)
    ? input.map(String)
    : typeof input === 'string' ? input.split(/[\s,;]+/) : null;
  if (!list) {
    return { ok: false, error: 'emails must be a list of email addresses' };
  }

  const emails = Array.from(new Set(list.map(normalizeEmail).filter(Boolean)));
  if (emails.length === 0) {
    return { ok: false, error: 'Add at least one allowed email' };
  }
  if (emails.length > MAX_ALLOWED_EMAILS) {
    return { ok: false, error: `At most ${MAX_ALLOWED_EMAILS} allowed emails` };
  }
  const invalid = emails.find(email => !EMAIL_PATTERN.test(email) || email.length > 254);
  if (invalid) {
    return { ok: false, error: `Invalid email: ${invalid}` };
  }
  return { ok: true, emails };
}

export function allowedEmails(policy: AccessPolicy): string[] {
  try {
    const parsed = JSON.parse(policy.allowed_emails || '[]');
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

export function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}

export function isValidEmail(value: string): boolean {
  return EMAIL_PATTERN.test(value) && value.length <= 254;
}

type GateStep = 'password' | 'email' | 'code';
export type GateError = 'invalid_password' | 'invalid_email' | 'rate_limited' | 'too_many_attempts' | 'code_expired' | 'invalid_code';

interface GateStrings {
  title: Record<AccessSubject['kind'], string>;
  password: Record<AccessSubject['kind'], string>;
  email: Record<AccessSubject['kind'], string>;
  /** `email` is already escaped markup, or null when unknown. */
  code: (email: string | null) => string;
  passwordLabel: string;
  emailLabel: string;
  codeLabel: string;
  open: string;
  sendCode: string;
  resend: string;
  errors: Record<GateError, string>;
}

/** Jury-facing wording: neutral, no product name. */
const GATE_STRINGS: Record<Locale, GateStrings> = {
  en: {
    title: { site: 'Protected page', upload: 'Protected file' },
    password: {
      site: 'This page is protected. Enter the password to continue.',
      upload: 'This file is protected. Enter the password to continue.',
    },
    email: {
      site: 'This page is shared with specific people. Enter your email address to receive a one-time code.',
      upload: 'This file is shared with specific people. Enter your email address to receive a one-time code.',
    },
    code: email => `If ${email ?? 'this address'} is allowed, a 6-digit code is on its way. It expires in 10 minutes.`,
    passwordLabel: 'Password',
    emailLabel: 'Email address',
    codeLabel: 'Code',
    open: 'Continue',
    sendCode: 'Send code',
    resend: 'Send a new code',
    errors: {
      invalid_password: 'That password is not valid.',
      invalid_email: 'Enter a valid email address.',
      rate_limited: 'Too many codes requested. Try again later.',
      too_many_attempts: 'Too many attempts. Try again in a few minutes.',
      code_expired: 'This code has expired. Request a new one.',
      invalid_code: 'That code is not valid.',
    },
  },
  fr: {
    title: { site: 'Page protégée', upload: 'Fichier protégé' },
    password: {
      site: 'Cette page est protégée. Saisissez le mot de passe pour continuer.',
      upload: 'Ce fichier est protégé. Saisissez le mot de passe pour continuer.',
    },
    email: {
      site: 'Cette page est réservée à certaines personnes. Saisissez votre adresse e-mail pour recevoir un code à usage unique.',
      upload: 'Ce fichier est réservé à certaines personnes. Saisissez votre adresse e-mail pour recevoir un code à usage unique.',
    },
    code: email => `Si ${email ? `l’adresse ${email}` : 'cette adresse'} est autorisée, un code à 6 chiffres vient de lui être envoyé. Il expire dans 10 minutes.`,
    passwordLabel: 'Mot de passe',
    emailLabel: 'Adresse e-mail',
    codeLabel: 'Code',
    open: 'Continuer',
    sendCode: 'Recevoir un code',
    resend: 'Envoyer un nouveau code',
    errors: {
      invalid_password: 'Ce mot de passe n’est pas valide.',
      invalid_email: 'Saisissez une adresse e-mail valide.',
      rate_limited: 'Trop de codes demandés. Réessayez plus tard.',
      too_many_attempts: 'Trop de tentatives. Réessayez dans quelques minutes.',
      code_expired: 'Ce code a expiré. Demandez-en un nouveau.',
      invalid_code: 'Ce code n’est pas valide.',
    },
  },
};

const LOCK_MARK = '<svg viewBox="0 0 16 16" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.25" y="7.25" width="9.5" height="6.5" rx="1.75"/><path d="M5.5 7.25V5a2.5 2.5 0 0 1 5 0v2.25"/></svg>';

/**
 * First gate of a protected site or file: HTTP 401 with the stable
 * `X-Vanish-Access: required` and `X-Vanish-Access-Mode` headers.
 */
export function accessRequired(
  request: Request,
  subject: AccessSubject,
  policy: AccessPolicy,
  returnPath: string,
  baseUrl?: string,
): Response {
  const gate = renderAccessGate(subject, policy.mode === 'email' ? 'email' : 'password', returnPath, {
    status: 401,
    acceptLanguage: request.headers.get('Accept-Language'),
    baseUrl,
  });
  gate.headers.set('X-Vanish-Access-Mode', policy.mode);
  gate.headers.set('X-Vanish-Access', 'required');
  return gate;
}

/**
 * Renders the visitor gate. `password` asks for the shared password, `email`
 * asks for an address, `code` asks for the emailed one-time code. The visible
 * page is neutral (no product name) and follows `Accept-Language` (fr/en).
 */
export function renderAccessGate(
  subject: AccessSubject,
  step: GateStep,
  returnPath: string,
  options: { error?: GateError; email?: string; status?: number; acceptLanguage?: string | null; baseUrl?: string } = {},
): Response {
  const locale = pickLocale(options.acceptLanguage);
  const t = GATE_STRINGS[locale];
  const safeReturnPath = sanitizeReturnPath(returnPath);
  const hidden = `<input type="hidden" name="${subject.kind === 'site' ? 'site' : 'upload'}" value="${escapeHtml(subject.id)}">
<input type="hidden" name="return" value="${escapeHtml(safeReturnPath)}">`;
  const error = options.error
    ? `<p class="error" id="${step}-error" role="alert">${escapeHtml(t.errors[options.error])}</p>`
    : '';
  const invalidAttrs = options.error ? ` aria-invalid="true" aria-describedby="${step}-error"` : '';

  let intro: string;
  let form: string;
  if (step === 'password') {
    intro = escapeHtml(t.password[subject.kind]);
    form = `<form method="post" action="/.vanish/access">
${hidden}
<label for="password">${escapeHtml(t.passwordLabel)}</label>
<input id="password" name="password" type="password" minlength="8" maxlength="128" autocomplete="current-password" required autofocus${invalidAttrs}>
<button type="submit">${escapeHtml(t.open)}</button>
</form>`;
  } else if (step === 'email') {
    intro = escapeHtml(t.email[subject.kind]);
    form = `<form method="post" action="/.vanish/access/request-code">
${hidden}
<label for="email">${escapeHtml(t.emailLabel)}</label>
<input id="email" name="email" type="email" maxlength="254" autocomplete="email" required autofocus${invalidAttrs}>
<button type="submit">${escapeHtml(t.sendCode)}</button>
</form>`;
  } else {
    intro = t.code(options.email ? `<strong>${escapeHtml(options.email)}</strong>` : null);
    const emailField = `<input type="hidden" name="email" value="${escapeHtml(options.email || '')}">`;
    form = `<form method="post" action="/.vanish/access/verify-code">
${hidden}
${emailField}
<label for="code">${escapeHtml(t.codeLabel)}</label>
<input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,7}" maxlength="7" required autofocus${invalidAttrs}>
<button type="submit">${escapeHtml(t.open)}</button>
</form>
<form method="post" action="/.vanish/access/request-code" class="secondary">
${hidden}
${emailField}
<button type="submit" class="link">${escapeHtml(t.resend)}</button>
</form>`;
  }

  const title = escapeHtml(t.title[subject.kind]);
  const html = `<!doctype html>
<html lang="${locale}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow,noarchive">
<meta name="referrer" content="no-referrer">
<meta name="color-scheme" content="light dark">
<title>${title}</title>
<style>${GATE_CSS}</style>
</head>
<body><main>
<div class="mark">${LOCK_MARK}</div>
<h1>${title}</h1>
<p class="intro">${intro}</p>
${error}
${form}
</main></body></html>`;

  return new Response(html, {
    status: options.status ?? (options.error ? 401 : 200),
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'private, no-store',
      'Content-Language': locale,
      Vary: 'Accept-Language',
      'X-Vanish-Access': step === 'password' ? 'password-required' : 'email-required',
      'X-Robots-Tag': 'noindex, nofollow, noarchive',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': `frame-ancestors ${gateFrameAncestors(options.baseUrl)}`,
    },
  });
}

/**
 * The gate may be framed by its own origin (the presentation shell) and the
 * platform hosts (vanish.sh and its site subdomains), never by a third-party
 * page. A protected site cannot be unlocked in a cross-site frame anyway: the
 * access cookie is SameSite=Lax.
 */
function gateFrameAncestors(baseUrl: string | undefined): string {
  const sources = ["'self'"];
  try {
    if (baseUrl) {
      const base = new URL(baseUrl);
      sources.push(`${base.protocol}//${base.host}`, `${base.protocol}//*.${base.host}`);
    }
  } catch {
    // Invalid BASE_URL: same origin only.
  }
  return sources.join(' ');
}

const GATE_CSS = `
:root{
  color-scheme:light dark;
  --bg:oklch(96.5% .004 85);--card:oklch(100% 0 0);--ink:oklch(25% .006 85);--soft:oklch(47% .006 85);
  --edge:oklch(20% .01 85 / .1);--field:oklch(100% 0 0);--field-edge:oklch(20% .01 85 / .24);
  --btn:oklch(25% .006 85);--btn-ink:oklch(98.5% .002 85);--focus:oklch(57% .17 255);--error:oklch(50% .17 27);
  --shadow:0 1px 2px rgba(20,18,12,.06),0 18px 40px -20px rgba(20,18,12,.28);
}
@media (prefers-color-scheme:dark){:root{
  --bg:oklch(16.5% .003 85);--card:oklch(21.5% .004 85);--ink:oklch(94% .004 85);--soft:oklch(73% .005 85);
  --edge:oklch(100% 0 0 / .09);--field:oklch(17.5% .003 85);--field-edge:oklch(100% 0 0 / .18);
  --btn:oklch(94% .004 85);--btn-ink:oklch(20% .004 85);--focus:oklch(72% .14 255);--error:oklch(74% .14 27);
  --shadow:0 1px 2px rgba(0,0,0,.4),0 18px 40px -20px rgba(0,0,0,.7);
}}
*,*::before,*::after{box-sizing:border-box}
html{background:var(--bg)}
body{margin:0;min-height:100vh;min-height:100dvh;display:grid;place-items:center;padding:24px 16px;color:var(--ink);font:400 15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;-webkit-font-smoothing:antialiased}
main{width:min(400px,100%);padding:32px 28px 28px;border-radius:16px;background:var(--card);box-shadow:0 0 0 1px var(--edge),var(--shadow)}
.mark{display:grid;place-items:center;width:40px;height:40px;margin-bottom:20px;border-radius:12px;background:var(--bg);color:var(--soft);box-shadow:inset 0 0 0 1px var(--edge)}
h1{margin:0 0 6px;font-size:19px;line-height:1.3;font-weight:600;letter-spacing:-.01em}
p{margin:0}
.intro{color:var(--soft);font-size:14.5px;overflow-wrap:anywhere}
.intro strong{color:var(--ink);font-weight:500}
label{display:block;margin:22px 0 7px;font-size:13px;font-weight:500}
input{display:block;width:100%;height:44px;padding:0 12px;border:0;border-radius:10px;background:var(--field);color:var(--ink);font:inherit;font-size:16px;box-shadow:inset 0 0 0 1px var(--field-edge)}
input:focus{outline:2px solid var(--focus);outline-offset:1px}
input[aria-invalid=true]{box-shadow:inset 0 0 0 1.5px var(--error)}
button{display:block;width:100%;height:44px;margin-top:12px;border:0;border-radius:10px;background:var(--btn);color:var(--btn-ink);font:inherit;font-weight:600;font-size:14.5px;cursor:pointer}
button:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
.secondary button{height:auto;margin:14px auto 0;padding:4px 6px;width:auto;background:none;color:var(--soft);font-weight:400;font-size:13.5px;text-decoration:underline;text-underline-offset:3px}
.secondary button:hover{color:var(--ink)}
.error{margin-top:14px;color:var(--error);font-size:13.5px}
@media (prefers-reduced-motion:reduce){*{transition:none!important}}
`;

export function sanitizeReturnPath(value: string | null | undefined): string {
  if (!value || !value.startsWith('/') || value.startsWith('//') || /[\r\n]/.test(value)) {
    return '/';
  }
  return value.slice(0, 2048);
}

async function verifyAccessToken(
  token: string,
  subject: AccessSubject,
  policyVersion: number,
  secret: string,
): Promise<boolean> {
  const separator = token.lastIndexOf('.');
  if (separator <= 0) return false;
  const payload = token.slice(0, separator);
  const signature = token.slice(separator + 1);
  if (!timingSafeEqual(await sign(payload, secret), signature)) {
    return false;
  }

  try {
    const decoded = JSON.parse(new TextDecoder().decode(base64UrlToBytes(payload))) as {
      siteId?: string;
      uploadId?: string;
      policyVersion?: number;
      expires?: number;
    };
    const subjectMatches = subject.kind === 'site'
      ? decoded.siteId === subject.id && decoded.uploadId === undefined
      : decoded.uploadId === subject.id && decoded.siteId === undefined;
    return subjectMatches &&
      decoded.policyVersion === policyVersion &&
      typeof decoded.expires === 'number' &&
      decoded.expires >= Math.floor(Date.now() / 1000);
  } catch {
    return false;
  }
}

async function sign(value: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(value));
  return bytesToBase64Url(new Uint8Array(signature));
}

function subjectCookieName(subject: AccessSubject): string {
  const prefix = subject.kind === 'site' ? COOKIE_PREFIX : FILE_COOKIE_PREFIX;
  return `${prefix}${subject.id.replace(/[^a-zA-Z0-9]/g, '')}`;
}

function parseCookies(header: string | null): Record<string, string> {
  const cookies: Record<string, string> = {};
  for (const part of (header || '').split(';')) {
    const separator = part.indexOf('=');
    if (separator <= 0) continue;
    cookies[part.slice(0, separator).trim()] = part.slice(separator + 1).trim();
  }
  return cookies;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(value: string): Uint8Array {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, char => char.charCodeAt(0));
}

function timingSafeEqual(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let mismatch = 0;
  for (let index = 0; index < left.length; index++) {
    mismatch |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return mismatch === 0;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export interface AccessInput {
  mode?: unknown;
  password?: unknown;
  emails?: unknown;
}

export type PreparedAccess =
  | { ok: true; statement: D1PreparedStatement; mode: AccessMode }
  | { ok: false; error: string; code: string; status: 400 | 401 | 403 | 503 };

/**
 * Validates an access change and returns the upsert statement. Every change
 * bumps policy_version, which signs out every visitor session issued before.
 * Email allowlists require a paid tier; switching to link or password stays
 * allowed after a downgrade.
 */
export async function prepareAccessPolicy(
  env: Env,
  subject: AccessSubject,
  input: AccessInput,
  tier: Tier | null,
): Promise<PreparedAccess> {
  if (!tier || tier === 'anonymous') {
    return { ok: false, error: 'Access protection requires login', code: 'auth_required', status: 401 };
  }

  const table = subject.kind === 'site' ? 'site_access' : 'upload_access';
  const idColumn = subject.kind === 'site' ? 'site_id' : 'upload_id';
  const upsert = (mode: AccessMode, hash: string | null, salt: string | null, emails: string | null) =>
    env.DB.prepare(`
      INSERT INTO ${table} (${idColumn}, mode, password_hash, password_salt, allowed_emails, policy_version)
      VALUES (?, ?, ?, ?, ?, 1)
      ON CONFLICT(${idColumn}) DO UPDATE SET
        mode = excluded.mode,
        password_hash = excluded.password_hash,
        password_salt = excluded.password_salt,
        allowed_emails = excluded.allowed_emails,
        policy_version = ${table}.policy_version + 1,
        updated_at = datetime('now')
    `).bind(subject.id, mode, hash, salt, emails);

  if (input.mode === 'link') {
    return { ok: true, statement: upsert('link', null, null, null), mode: 'link' };
  }

  if (input.mode === 'password') {
    if (!accessProtectionConfigured(env)) {
      return { ok: false, error: 'Password access is not configured on this instance', code: 'access_protection_unavailable', status: 503 };
    }
    if (typeof input.password !== 'string' || input.password.length < 8 || input.password.length > 128) {
      return { ok: false, error: 'password must contain between 8 and 128 characters', code: 'invalid_password', status: 400 };
    }
    const password = await hashSitePassword(input.password);
    return { ok: true, statement: upsert('password', password.hash, password.salt, null), mode: 'password' };
  }

  if (input.mode === 'email') {
    if (!isPaidTier(tier)) {
      return { ok: false, error: 'Email allowlists are only available on Pro', code: 'email_access_requires_pro', status: 403 };
    }
    if (!emailAccessConfigured(env)) {
      return { ok: false, error: 'Email access is not configured on this instance', code: 'email_access_unavailable', status: 503 };
    }
    const parsed = parseAllowedEmailsInput(input.emails);
    if (!parsed.ok) {
      return { ok: false, error: parsed.error, code: 'invalid_emails', status: 400 };
    }
    return { ok: true, statement: upsert('email', null, null, JSON.stringify(parsed.emails)), mode: 'email' };
  }

  return { ok: false, error: 'mode must be link, password, or email', code: 'invalid_access_mode', status: 400 };
}

/** Owner-facing description of a policy. Never includes password material. */
export function describeAccess(policy: AccessPolicy | null, includeEmails: boolean) {
  const mode: AccessMode = policy?.mode || 'link';
  const emails = policy && mode === 'email' ? allowedEmails(policy) : [];
  return {
    mode,
    policyVersion: policy?.policy_version || 1,
    passwordConfigured: mode === 'password',
    ...(mode === 'email' ? { emailCount: emails.length } : {}),
    ...(mode === 'email' && includeEmails ? { allowedEmails: emails } : {}),
  };
}
