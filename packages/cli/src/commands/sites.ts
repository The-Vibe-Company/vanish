import { extname } from 'node:path';
import { readFileSync } from 'node:fs';
import { loadConfig } from '../lib/config.js';
import { VanishClient } from '../lib/api-client.js';
import { resolveSiteTarget } from '../lib/site-target.js';
import { formatBytes } from '../lib/progress.js';
import { fail, failWithUnknownError } from '../lib/output.js';
import { isEmailGate, isPasswordGate, unlockSiteForVerification } from '../lib/site-access-session.js';
import { describeAccessMode, parseFileTarget } from '../lib/access-options.js';
import type { AccessInput } from '../lib/api-client.js';

interface JsonOptions {
  json?: boolean;
}

type AccessCommandOptions = JsonOptions & {
  mode?: string;
  passwordStdin?: boolean;
  allowEmail?: string[];
};

export async function siteAccessCommand(id: string, options: AccessCommandOptions): Promise<void> {
  const input = accessInputFromOptions(options);
  const client = authedClient(options);
  try {
    const { id: target } = await resolveSiteTarget(client, id);
    const access = await client.setSiteAccess(target, input);
    if (options.json) {
      console.log(JSON.stringify(access, null, 2));
    } else {
      console.log(`Access mode: ${access.mode}`);
      console.log(describeAccessMode(access));
    }
  } catch (error) {
    failWithUnknownError(error, options, 'Failed to update site access');
  }
}

/** `vanish files access <file>`: change who can open an uploaded file. */
export async function fileAccessCommand(file: string, options: AccessCommandOptions): Promise<void> {
  const input = accessInputFromOptions(options);
  const client = authedClient(options);
  try {
    const access = await client.setFileAccess(parseFileTarget(file), input);
    if (options.json) {
      console.log(JSON.stringify(access, null, 2));
    } else {
      console.log(`Access mode: ${access.mode}`);
      console.log(describeAccessMode(access));
    }
  } catch (error) {
    failWithUnknownError(error, options, 'Failed to update file access');
  }
}

function accessInputFromOptions(options: AccessCommandOptions): AccessInput {
  if (options.mode !== 'link' && options.mode !== 'password' && options.mode !== 'email') {
    fail('Error: --mode must be link, password, or email', options, 'invalid_access_mode');
  }
  if (options.mode === 'password') {
    if (!options.passwordStdin) {
      fail('Error: password mode requires --password-stdin', options, 'password_stdin_required');
    }
    return { mode: 'password', password: readPasswordFromStdin(options) };
  }
  if (options.mode === 'email') {
    if (!options.allowEmail?.length) {
      fail('Error: email mode requires at least one --allow-email', options, 'allow_email_required');
    }
    return { mode: 'email', emails: options.allowEmail! };
  }
  return { mode: 'link' };
}

export async function sitesListCommand(options: JsonOptions & { active?: boolean; expiring?: string }): Promise<void> {
  const expiring = options.expiring === undefined ? undefined : Number(options.expiring);
  if (expiring !== undefined && (!/^\d+$/.test(options.expiring!) || !Number.isSafeInteger(expiring) || expiring < 1)) {
    fail('Error: --expiring must be a positive integer', options, 'invalid_expiring');
  }
  const client = authedClient(options);

  try {
    const query = { active: options.active !== false, expiring };
    const result = await client.listSites(query);
    const sites = [...result.sites];
    if (expiring !== undefined) {
      let page = result;
      while (page.sites.length === page.limit) {
        page = await client.listSites({ ...query, offset: page.offset + page.limit });
        sites.push(...page.sites);
      }
    }
    if (options.json) {
      console.log(JSON.stringify(sites, null, 2));
      return;
    }

    if (sites.length === 0) {
      console.log('No sites found.');
      return;
    }

    console.log(`${'ID'.padEnd(14)} ${'ROOT'.padEnd(24)} ${'SIZE'.padEnd(10)} ${'EXPIRES'.padEnd(22)} URL`);
    console.log('-'.repeat(100));
    for (const site of sites) {
      const expires = site.expires_at
        ? new Date(site.expires_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
        : 'never';
      console.log(`${site.id.padEnd(14)} ${site.root_path.slice(0, 22).padEnd(24)} ${formatBytes(site.size_bytes).padEnd(10)} ${expires.padEnd(22)} ${site.url}`);
    }
  } catch (err) {
    failWithUnknownError(err, options, 'Failed to list sites');
  }
}

export async function siteInfoCommand(id: string, options: JsonOptions): Promise<void> {
  const client = authedClient(options);

  try {
    const [site, files] = await Promise.all([
      client.getSite(id),
      client.getSiteFiles(id).catch(() => null),
    ]);
    if (options.json) {
      const result = { ...site, keepUntil: site.settings?.keepUntil ?? null, ...(files ? { files: files.files } : {}) };
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    console.log(site.url);
    console.log(`ID: ${site.id}`);
    console.log(`Root: ${site.root_path}`);
    console.log(`Files: ${site.file_count}`);
    console.log(`Size: ${formatBytes(site.size_bytes)}`);
    console.log(`Expires: ${site.expires_at || 'never'}`);
    console.log(`Presentation: ${site.settings?.presentation ?? 'none'}`);
  } catch (err) {
    failWithUnknownError(err, options, 'Failed to get site');
  }
}

export async function siteRmCommand(id: string, options: JsonOptions): Promise<void> {
  const client = authedClient(options);

  try {
    await client.deleteSite(id);
    if (options.json) {
      console.log(JSON.stringify({ ok: true, id }, null, 2));
    } else {
      console.log(`Deleted site: ${id}`);
    }
  } catch (err) {
    failWithUnknownError(err, options, 'Failed to delete site');
  }
}

export async function siteExtendCommand(id: string, options: JsonOptions & { days?: number; until?: string }): Promise<void> {
  if (options.until === undefined && !options.days) {
    fail('Error: Supply --days or --until', options, 'missing_retention');
  }
  if (options.until !== undefined && options.days !== undefined) {
    fail('Error: Use either --days or --until for site retention.', options, 'conflicting_retention');
  }

  const client = authedClient(options);
  try {
    const { id: target } = await resolveSiteTarget(client, id);
    const site = await client.patchSite(target, { days: options.days, until: options.until });
    if (options.json) {
      console.log(JSON.stringify(site, null, 2));
    } else {
      console.log(site.url);
      console.log(`Expires: ${site.expires_at || 'never'}`);
    }
  } catch (err) {
    failWithUnknownError(err, options, 'Failed to extend site');
  }
}

export async function siteVerifyCommand(id: string, options: JsonOptions & { passwordStdin?: boolean }): Promise<void> {
  const client = authedClient(options);

  try {
    const { site, files } = await client.getSiteFiles(id);
    const headers = options.passwordStdin
      ? await unlockSiteForVerification(site.url, site.id, readPasswordFromStdin(options))
      : undefined;
    const result = await verifySite(site.url, site.root_path, files.map(file => file.path), headers);
    if (options.json) {
      console.log(JSON.stringify({ site, ...result }, null, 2));
      if (!result.verified) {
        process.exit(1);
      }
      return;
    }

    console.log(result.verified ? 'Verified' : 'Verification failed');
    for (const check of result.checks) {
      console.log(`${check.ok ? 'ok' : 'fail'} ${check.name}: ${check.message}`);
    }
    if (!result.verified) {
      process.exit(1);
    }
  } catch (err) {
    failWithUnknownError(err, options, 'Failed to verify site');
  }
}

function authedClient(options: JsonOptions): VanishClient {
  const config = loadConfig();
  if (!config.api_key) {
    fail('Not logged in. Use `vanish login` first.', options, 'auth_required');
  }
  return new VanishClient(config);
}

function readPasswordFromStdin(options: JsonOptions): string {
  const password = process.stdin.isTTY
    ? ''
    : requireStdin().trimEnd();
  if (password.length < 8 || password.length > 128) {
    fail('Error: password from stdin must contain between 8 and 128 characters', options, 'invalid_password');
  }
  return password;
}

function requireStdin(): string {
  return readFileSync(0, 'utf8');
}

async function verifySite(
  url: string,
  rootPath: string,
  files: string[],
  headers?: Record<string, string>,
) {
  const checks: Array<{ name: string; ok: boolean; message: string }> = [];

  try {
    const root = await fetch(url, { redirect: 'follow', headers });
    const passwordGate = isPasswordGate(root);
    checks.push({
      name: 'root',
      ok: root.ok && !passwordGate,
      message: passwordGate
        ? (isEmailGate(root)
          ? 'Restricted to allowed emails; it cannot be verified from the CLI'
          : 'Password required; rerun with --password-stdin')
        : `Root responded ${root.status}`,
    });

    if (!files.includes(rootPath)) {
      checks.push({
        name: 'manifest-root',
        ok: false,
        message: `Root path ${rootPath} is missing from uploaded files`,
      });
    }

    const rootText = root.ok && !passwordGate ? await root.text() : '';
    const assets = Array.from(extractAssetPaths(rootText)).slice(0, 10);

    for (const asset of assets) {
      if (!files.includes(asset)) {
        checks.push({
          name: `manifest:${asset}`,
          ok: false,
          message: `${asset} is referenced by the root document but is not in the uploaded manifest`,
        });
        continue;
      }

      const response = await fetch(new URL(asset, url), { redirect: 'follow', headers });
      const passwordGate = isPasswordGate(response);
      checks.push({
        name: `asset:${asset}`,
        ok: response.ok && !passwordGate,
        message: passwordGate
          ? `${asset} returned a password gate instead of uploaded content`
          : `${asset} responded ${response.status}`,
      });
    }
  } catch (err) {
    checks.push({
      name: 'network',
      ok: false,
      message: err instanceof Error ? err.message : 'Verification request failed',
    });
  }

  return {
    verified: checks.length > 0 && checks.every(check => check.ok),
    checks,
  };
}

function extractAssetPaths(html: string): Set<string> {
  const paths = new Set<string>();
  const pattern = /\b(?:src|href)=["']([^"']+)["']/gi;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(html))) {
    const value = match[1];
    if (!value || value.startsWith('http:') || value.startsWith('https:') || value.startsWith('//') || value.startsWith('data:') || value.startsWith('#')) {
      continue;
    }
    const path = normalizeAssetPath(value);
    if (path && isVerifiableAssetPath(path)) {
      paths.add(path);
    }
  }

  return paths;
}

function isVerifiableAssetPath(path: string): boolean {
  return STATIC_ASSET_EXTENSIONS.has(extname(path).toLowerCase());
}

function normalizeAssetPath(value: string): string | null {
  const raw = value.split(/[?#]/)[0].replaceAll('\\', '/');
  const segments: string[] = [];

  for (const segment of raw.replace(/^\/+/, '').split('/')) {
    if (!segment || segment === '.') {
      continue;
    }
    if (segment === '..') {
      if (segments.length > 0) {
        segments.pop();
      }
      continue;
    }
    segments.push(segment);
  }

  return segments.length > 0 ? segments.join('/') : null;
}

const STATIC_ASSET_EXTENSIONS = new Set([
  '.avif', '.bmp', '.css', '.gif', '.heic', '.heif', '.ico', '.jpeg', '.jpg',
  '.js', '.json', '.map', '.mjs', '.otf', '.png', '.svg', '.tif', '.tiff',
  '.ttf', '.wasm', '.webp', '.woff', '.woff2',
]);
