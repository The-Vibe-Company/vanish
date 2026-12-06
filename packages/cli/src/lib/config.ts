import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, renameSync, rmSync, mkdtempSync, linkSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { homedir } from 'node:os';

export interface VanishConfig {
  api_key?: string;
  api_url: string;
  org?: string;
  idempotencyOrg?: string;
}

interface StoredOrgKey {
  apiKey: string;
  prefix: string;
  apiUrl: string;
}

interface StoredConfig extends Partial<VanishConfig> {
  org_keys?: Record<string, StoredOrgKey>;
}

const DEFAULT_API_URL = 'https://vanish.sh';
let activeConfig: VanishConfig | undefined;

export function getConfigDir(): string {
  return join(homedir(), '.config', 'vanish');
}

function getConfigPath(): string {
  return join(getConfigDir(), 'config.json');
}

function readConfig(): StoredConfig {
  try {
    return JSON.parse(readFileSync(getConfigPath(), 'utf-8')) ?? {};
  } catch {
    return {};
  }
}

export function loadConfig(): VanishConfig {
  if (activeConfig) return activeConfig;

  const file = readConfig();
  const envKey = process.env.VANISH_API_KEY;
  return {
    api_key: envKey || file.api_key,
    api_url: process.env.VANISH_API_URL || file.api_url || DEFAULT_API_URL,
    org: process.env.VANISH_ORG || (envKey ? undefined : file.org),
  };
}

export function setActiveConfig(config: VanishConfig): void {
  activeConfig = config;
}

function orgKeyId(config: VanishConfig, org: string): string {
  return createHash('sha256').update(JSON.stringify([config.api_url.replace(/\/$/, ''), config.api_key, org])).digest('hex');
}

export function loadOrgKey(config: VanishConfig, org: string): string | undefined {
  return readConfig().org_keys?.[orgKeyId(config, org)]?.apiKey;
}

export function storedOrgKeys(): StoredOrgKey[] {
  return Object.values(readConfig().org_keys ?? {});
}

export function saveOrgKey(config: VanishConfig, org: string, apiKey: string, prefix: string): void {
  const file = readConfig();
  const org_keys = { ...file.org_keys, [orgKeyId(config, org)]: { apiKey, prefix, apiUrl: config.api_url } };
  writeConfig({ ...file, org_keys });
}

export function saveConfig(config: Partial<VanishConfig>): void {
  const file = readConfig();
  if ('api_key' in config && config.api_key !== file.api_key) {
    delete file.org_keys;
    delete file.org;
  }
  const apiUrl = config.api_key ? process.env.VANISH_API_URL || file.api_url : file.api_url;
  writeConfig({ ...file, api_url: apiUrl, ...config });
}

function writeConfig(config: StoredConfig): void {
  const dir = getConfigDir();
  mkdirSync(dir, { recursive: true });
  const temporaryDir = mkdtempSync(join(dir, 'config-'));
  try {
    const temporaryPath = join(temporaryDir, 'config.json');
    writeFileSync(temporaryPath, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
    renameSync(temporaryPath, getConfigPath());
  } finally {
    rmSync(temporaryDir, { recursive: true, force: true });
  }
}

export function clearConfig(): void {
  try {
    writeConfig({});
  } catch {
    // Ignore
  }
}

/** Serialize credential creation and logout across CLI processes sharing a config. */
export async function withOrgConfigLock<T>(action: () => Promise<T>): Promise<T> {
  const dir = getConfigDir();
  mkdirSync(dir, { recursive: true });
  const temporaryDir = mkdtempSync(join(dir, 'org-lock-'));
  const owner = join(temporaryDir, 'owner');
  const lock = join(dir, 'org.lock');
  try {
    writeFileSync(owner, String(process.pid), { mode: 0o600 });
    for (let attempt = 0; ; attempt++) {
      try {
        linkSync(owner, lock);
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        clearAbandonedLock(lock);
        if (attempt >= 100) throw new Error('Another Vanish process is updating org credentials. Try again.');
        await delay(100);
      }
    }

    try {
      return await action();
    } finally {
      rmSync(lock, { force: true });
    }
  } finally {
    rmSync(temporaryDir, { recursive: true, force: true });
  }
}

function clearAbandonedLock(lock: string): void {
  try {
    const { ino } = statSync(lock);
    const pid = Number(readFileSync(lock, 'utf8'));
    if (!Number.isSafeInteger(pid) || pid < 1) return;
    try {
      process.kill(pid, 0);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ESRCH' && statSync(lock).ino === ino) {
        rmSync(lock, { force: true });
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}
