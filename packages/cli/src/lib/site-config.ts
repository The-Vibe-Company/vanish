import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const SITE_CONFIG_PATH = 'vanish.json';
const VERCEL_CONFIG_PATH = 'vercel.json';

export function isSiteConfigPath(path: string): boolean {
  return path === SITE_CONFIG_PATH || path === VERCEL_CONFIG_PATH;
}

export interface SiteRoutingConfig {
  cleanUrls: boolean;
  spaFallback: boolean;
  rewrites: Array<{ source: string; destination: string }>;
  notFoundPath: string | null;
}

const DEFAULT_ROUTING: SiteRoutingConfig = {
  cleanUrls: true,
  spaFallback: false,
  rewrites: [],
  notFoundPath: null,
};

export function resolveSiteConfig(
  folder: string,
  paths: ReadonlySet<string>,
  flags: { cleanUrls?: boolean; spa?: boolean; notFound?: string },
  rootPath: string,
): { patch: Partial<SiteRoutingConfig>; imported: string[] } {
  const patch: Partial<SiteRoutingConfig> = {};
  const imported: string[] = [];
  const filename = paths.has(SITE_CONFIG_PATH) ? SITE_CONFIG_PATH
    : paths.has(VERCEL_CONFIG_PATH) ? VERCEL_CONFIG_PATH : undefined;

  if (filename) {
    const config = readConfig(folder, filename);
    const isVercel = filename === VERCEL_CONFIG_PATH;
    if (config.cleanUrls !== undefined) {
      patch.cleanUrls = readBoolean(config.cleanUrls, filename, 'cleanUrls');
      if (isVercel) imported.push(`cleanUrls=${patch.cleanUrls}`);
    }
    if (config.rewrites !== undefined) {
      patch.rewrites = readRewrites(config.rewrites, filename);
      if (isVercel) {
        if (rootPath === 'index.html' && patch.rewrites.at(-1)?.source === '/*' &&
          patch.rewrites.at(-1)?.destination === '/index.html') {
          patch.rewrites.pop();
          patch.spaFallback = true;
          imported.push('SPA fallback');
        }
        imported.push(`${patch.rewrites.length} rewrites`);
      }
    }
    if (!isVercel && config.spa !== undefined) {
      patch.spaFallback = readBoolean(config.spa, filename, 'spa');
    }
    if (!isVercel && config.notFound !== undefined) {
      patch.notFoundPath = readNotFound(config.notFound);
    }
  }

  if (flags.cleanUrls === false) patch.cleanUrls = false;
  if (flags.spa) patch.spaFallback = true;
  if (flags.notFound !== undefined) patch.notFoundPath = readNotFound(flags.notFound);
  return { patch, imported };
}

export function effectiveSiteRouting(
  patch: Partial<SiteRoutingConfig>,
  current?: Partial<SiteRoutingConfig>,
): SiteRoutingConfig {
  return {
    cleanUrls: patch.cleanUrls ?? current?.cleanUrls ?? DEFAULT_ROUTING.cleanUrls,
    spaFallback: patch.spaFallback ?? current?.spaFallback ?? DEFAULT_ROUTING.spaFallback,
    rewrites: patch.rewrites ?? current?.rewrites ?? DEFAULT_ROUTING.rewrites,
    notFoundPath: patch.notFoundPath !== undefined ? patch.notFoundPath : current?.notFoundPath ?? DEFAULT_ROUTING.notFoundPath,
  };
}

function readConfig(folder: string, filename: string): Record<string, unknown> {
  let config: unknown;
  try {
    config = JSON.parse(readFileSync(join(folder, filename), 'utf8'));
  } catch {
    throw new Error(`Could not read ${filename} as JSON`);
  }
  if (!isRecord(config)) throw new Error(`${filename} must contain a JSON object`);
  return config;
}

function readBoolean(value: unknown, filename: string, key: string): boolean {
  if (typeof value !== 'boolean') throw new Error(`${filename} ${key} must be a boolean`);
  return value;
}

function readRewrites(value: unknown, filename: string): SiteRoutingConfig['rewrites'] {
  if (!Array.isArray(value) || value.length > 100) {
    throw new Error(`${filename} rewrites must be an array of at most 100 rules`);
  }
  return value.map(rule => {
    if (!isRecord(rule) || typeof rule.source !== 'string' || typeof rule.destination !== 'string') {
      throw new Error(`Each ${filename} rewrite needs a source and destination string`);
    }
    if (Object.keys(rule).some(key => key !== 'source' && key !== 'destination')) {
      throw new Error(`Each ${filename} rewrite must contain only source and destination`);
    }

    const source = filename === VERCEL_CONFIG_PATH ? importVercelSource(rule.source, rule.destination) : rule.source;
    return { source, destination: rule.destination };
  });
}

function importVercelSource(source: string, destination: string): string {
  if (destination === '/index.html' && /^\/(?:\(\.\*\)|:[A-Za-z_]\w*\*|\*)\/?$/.test(source)) return '/*';

  // Vercel names suffix wildcards. Vanish uses an unnamed suffix wildcard.
  const translated = source.replace(/\/:[A-Za-z_]\w*\*$/, '/*');
  const prefix = translated.endsWith('*') ? translated.slice(0, -1) : translated;
  if (/[*+?(){}\[\]\\|^$]/.test(prefix) ||
    prefix.split('/').some(segment => segment.includes(':') && !/^:[A-Za-z_]\w*$/.test(segment))) {
    throw new Error(`Unsupported rewrite source ${JSON.stringify(source)} in vercel.json. Write a literal path, a :param segment, or a trailing wildcard such as "/docs/*" in vanish.json. For a SPA catch-all, set "spa": true.`);
  }
  return translated;
}

function readNotFound(value: unknown): string {
  const path = typeof value === 'string' ? value.trim().replace(/^(\.\/)+/, '') : '';
  if (path.length > 256 || /[\\\x00-\x1f\x7f]/.test(path) ||
    path.split('/').some(part => !part || part === '.' || part === '..') ||
    path.toLowerCase().split('/')[0] === '.vanish' || isSiteConfigPath(path)) {
    throw new Error('notFound must be a relative file path inside the site folder');
  }
  return path;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
