import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, renameSync, rmSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

export interface VanishConfig {
  api_key?: string;
  api_url: string;
  org?: string;
}

interface StoredConfig extends Partial<VanishConfig> {
  org_keys?: Record<string, string>;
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
  return {
    api_key: process.env.VANISH_API_KEY || file.api_key,
    api_url: process.env.VANISH_API_URL || file.api_url || DEFAULT_API_URL,
    org: process.env.VANISH_ORG || file.org,
  };
}

export function setActiveConfig(config: VanishConfig): void {
  activeConfig = config;
}

function orgKeyId(config: VanishConfig, org: string): string {
  return createHash('sha256').update(JSON.stringify([config.api_url.replace(/\/$/, ''), config.api_key, org])).digest('hex');
}

export function loadOrgKey(config: VanishConfig, org: string): string | undefined {
  return readConfig().org_keys?.[orgKeyId(config, org)];
}

export function saveOrgKey(config: VanishConfig, org: string, key: string): void {
  const file = readConfig();
  const org_keys = { ...file.org_keys, [orgKeyId(config, org)]: key };
  writeConfig({ ...file, org_keys });
}

export function saveConfig(config: Partial<VanishConfig>): void {
  const file = readConfig();
  if ('api_key' in config && config.api_key !== file.api_key) {
    delete file.org_keys;
    delete file.org;
  }
  writeConfig({ ...file, ...config });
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
