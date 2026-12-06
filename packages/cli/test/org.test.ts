import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const apiUrl = 'https://vanish.test';
const personal = { slug: '~alice', name: 'Alice', plan: 'free', personal: true, role: 'owner' };
const team = { slug: 'studio', name: 'Studio', plan: 'unlimited', personal: false, role: 'owner' };
const member = { user_id: 'u_bob', username: 'Bob', email: 'bob@example.com', role: 'member' };
const profile = (org = personal) => ({
  org,
  orgs: [personal, team],
  tier: org.plan,
  key_kind: 'personal',
  stats: { total_uploads: 2, total_bytes: 128 },
  limits: {
    maxTotalStorage: org.personal ? 1024 : null,
    maxExpiryHours: org.personal ? 48 : null,
    maxSiteSize: 1024,
    maxFileSize: 1024,
    customTtl: !org.personal,
    rateLimit: org.personal ? 50 : 5000,
  },
});

interface Call {
  method: string;
  path: string;
  key: string | null;
  body?: unknown;
  idempotencyKey: string | null;
}

describe('organization CLI', () => {
  let directory: string;
  let configPath: string;
  let calls: Call[];
  let routes: (call: Call) => Response;
  let stdout: ReturnType<typeof vi.spyOn>;
  let stderr: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'vanish-org-test-'));
    vi.stubEnv('HOME', directory);
    vi.stubEnv('VANISH_API_URL', apiUrl);
    vi.stubEnv('VANISH_API_KEY', undefined);
    vi.stubEnv('VANISH_ORG', undefined);
    configPath = join(directory, '.config', 'vanish', 'config.json');
    mkdirSync(join(directory, '.config', 'vanish'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({ api_key: 'vnsh_alice' }));
    calls = [];
    routes = ({ path }) => { throw new Error(`Unexpected URL: ${path}`); };
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      if (url.hostname === 'registry.npmjs.org') return Response.json({ version: '0.0.0' });
      expect(url.origin).toBe(apiUrl);
      const call = {
        method: init?.method ?? 'GET',
        path: url.pathname,
        key: new Headers(init?.headers).get('Authorization'),
        idempotencyKey: new Headers(init?.headers).get('Idempotency-Key'),
        body: new Headers(init?.headers).get('Content-Type') === 'application/json'
          && typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      };
      calls.push(call);
      return routes(call);
    }));
    stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
    stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    rmSync(directory, { recursive: true, force: true });
  });

  async function cli(...args: string[]): Promise<number> {
    const argv = process.argv;
    const previousCode = process.exitCode;
    process.argv = ['node', 'vanish', ...args];
    process.exitCode = undefined;
    stdout.mockClear();
    stderr.mockClear();
    vi.resetModules();
    try {
      await import('../src/index.js');
      return Number(process.exitCode ?? 0);
    } finally {
      process.argv = argv;
      process.exitCode = previousCode;
    }
  }

  function jsonOutput() {
    expect(stdout).toHaveBeenCalledTimes(1);
    return JSON.parse(String(stdout.mock.calls[0][0]));
  }

  it('lists organizations and marks the selected one, including an empty response', async () => {
    routes = () => Response.json({ orgs: [personal, team], current: personal.slug });
    writeFileSync(configPath, JSON.stringify({ api_key: 'vnsh_alice', org: personal.slug }));
    vi.stubEnv('VANISH_ORG', team.slug);
    expect(await cli('org', 'ls', '--json')).toBe(0);
    expect(calls[0]).toMatchObject({ path: '/orgs', key: 'Bearer vnsh_alice' });
    expect(jsonOutput()).toEqual({
      current: team.slug,
      orgs: [{ ...personal, current: false }, { ...team, current: true }],
    });

    routes = () => Response.json({ orgs: [], current: null });
    expect(await cli('org', 'ls')).toBe(0);
    expect(stdout).toHaveBeenCalledWith('No organizations found.');
  });

  it('creates a named org', async () => {
    routes = () => Response.json({ org: team }, { status: 201 });
    expect(await cli('org', 'create', 'studio', '--name', 'Studio', '--json')).toBe(0);
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/orgs', body: { slug: 'studio', name: 'Studio' } });
    expect(jsonOutput()).toEqual({ org: team });
  });

  it('persists org use and reads status under the cached bearer until VANISH_ORG overrides it', async () => {
    routes = ({ path, key }) => {
      if (path === '/me/org') return Response.json({ org: team });
      if (path === '/keys') return Response.json({ api_key: 'vnsh_studio', prefix: 'vnsh_studio', org: team.slug, kind: 'personal' });
      if (path === '/me') return Response.json(profile(key === 'Bearer vnsh_studio' ? team : personal));
      throw new Error(`Unexpected URL: ${path}`);
    };

    expect(await cli('org', 'use', 'studio', '--json')).toBe(0);
    expect(calls.at(-1)).toMatchObject({ path: '/me/org', method: 'POST', body: { org: 'studio' } });
    expect(calls.find(call => call.path === '/keys')?.body).toMatchObject({ org: 'studio', kind: 'personal' });
    expect(JSON.parse(readFileSync(configPath, 'utf8')).org).toBe('studio');

    expect(await cli('status', '--json')).toBe(0);
    expect(jsonOutput()).toMatchObject({ org: team, stats: { total_bytes: 128 } });
    expect(calls.filter(call => call.path === '/keys')).toHaveLength(1);

    vi.stubEnv('VANISH_ORG', 'personal');
    expect(await cli('status', '--json')).toBe(0);
    expect(jsonOutput()).toMatchObject({ org: personal });
    expect(JSON.parse(readFileSync(configPath, 'utf8')).org).toBe('studio');
  });

  it('lists members for a configured or explicit org and handles empty results', async () => {
    vi.stubEnv('VANISH_ORG', 'studio');
    routes = call => call.path === '/me'
      ? Response.json(profile())
      : Response.json({ members: call.path.includes('studio') ? [member] : [] });
    expect(await cli('org', 'members', '--json')).toBe(0);
    expect(calls.at(-1)?.path).toBe('/orgs/studio/members');
    expect(jsonOutput()).toEqual({ members: [member] });

    expect(await cli('org', 'members', 'personal')).toBe(0);
    expect(calls.at(-1)?.path).toBe('/orgs/personal/members');
    expect(stdout).toHaveBeenCalledWith('No members found in personal.');
  });

  it.each([
    ['@Bob', 'member', { github_username: 'Bob', role: 'member' }],
    ['bob@example.com', 'admin', { email: 'bob@example.com', role: 'admin' }],
  ])('invites %s as %s', async (recipient, role, body) => {
    vi.stubEnv('VANISH_ORG', 'studio');
    routes = ({ path }) => path === '/me'
      ? Response.json(profile())
      : Response.json({ invite: { org: 'studio', role }, token: 'fixture-invite' });
    expect(await cli('org', 'invite', recipient, '--role', role, '--json')).toBe(0);
    expect(calls.at(-1)).toMatchObject({ method: 'POST', path: '/orgs/studio/invites', body });
    expect(jsonOutput()).toMatchObject({ token: 'fixture-invite' });
  });

  it('resolves a GitHub handle before removing a member, and never deletes an unknown user', async () => {
    vi.stubEnv('VANISH_ORG', 'studio');
    routes = call => {
      if (call.path === '/me') return Response.json(profile());
      if (call.method === 'GET') return Response.json({ members: [member] });
      return Response.json({ ok: true, org: 'studio', user_id: member.user_id });
    };
    expect(await cli('org', 'remove', '@bob', '--yes', '--json')).toBe(0);
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE', path: '/orgs/studio/members/u_bob' });
    expect(jsonOutput()).toMatchObject({ ok: true });
    expect(await cli('org', 'remove', 'unknown', '--yes', '--json')).toBe(1);
    expect(jsonOutput()).toMatchObject({ code: 'member_not_found', status: 404 });
    expect(calls.filter(call => call.method === 'DELETE')).toHaveLength(1);
  });

  it('uses the environment key org for member operations and honors explicit --org', async () => {
    writeFileSync(configPath, JSON.stringify({ api_key: 'vnsh_alice', org: 'studio' }));
    vi.stubEnv('VANISH_API_KEY', 'vnsh_env');
    routes = ({ path, key }) => {
      expect(key).toBe('Bearer vnsh_env');
      if (path === '/me') return Response.json(profile());
      if (path.endsWith('/members')) return Response.json({ members: [member] });
      return Response.json({ ok: true, invite: { org: personal.slug }, token: 'fixture-invite' });
    };

    expect(await cli('org', 'members', '--json')).toBe(0);
    expect(calls.at(-1)?.path).toBe('/orgs/~alice/members');
    expect(await cli('org', 'invite', 'Bob', '--json')).toBe(0);
    expect(calls.at(-1)?.path).toBe('/orgs/~alice/invites');
    expect(await cli('org', 'remove', 'Bob', '--yes', '--json')).toBe(0);
    expect(calls.at(-1)?.path).toBe('/orgs/~alice/members/u_bob');

    expect(await cli('org', 'members', 'personal', '--org', 'studio', '--json')).toBe(0);
    expect(await cli('org', 'invite', 'Bob', '--org', 'studio', '--json')).toBe(0);
    expect(await cli('org', 'remove', 'Bob', '--org', 'studio', '--yes', '--json')).toBe(0);
    expect(calls.slice(-4).map(call => call.path)).toEqual([
      '/orgs/studio/members', '/orgs/studio/invites', '/orgs/studio/members', '/orgs/studio/members/u_bob',
    ]);
  });

  it('requires confirmation before removing a member or changing their role', async () => {
    routes = ({ method }) => method === 'PATCH'
      ? Response.json({ member: { ...member, role: 'admin' } })
      : Response.json({ members: [member] });

    expect(await cli('org', 'remove', 'Bob', '--org', 'studio', '--json')).toBe(1);
    expect(jsonOutput()).toMatchObject({ code: 'confirmation_required' });
    expect(await cli('org', 'role', 'Bob', 'admin', '--org', 'studio', '--json')).toBe(1);
    expect(jsonOutput()).toMatchObject({ code: 'confirmation_required' });
    expect(calls.map(call => call.method)).toEqual(['GET', 'GET']);

    expect(await cli('org', 'role', 'Bob', 'admin', '--org', 'studio', '--yes', '--json')).toBe(0);
    expect(calls.at(-1)).toMatchObject({ method: 'PATCH', path: '/orgs/studio/members/u_bob', body: { role: 'admin' } });
    expect(jsonOutput()).toEqual({ member: { ...member, role: 'admin' } });
  });

  it('prints the exact invitation command and lets the recipient accept it', async () => {
    routes = ({ path }) => path === '/orgs/studio/invites'
      ? Response.json({ invite: { expires_at: '2026-12-13T10:00:00Z' }, token: 'vnsi_fixture' })
      : Response.json({ org: { ...team, role: 'member' } });
    expect(await cli('org', 'invite', 'Bob', '--org', 'studio')).toBe(0);
    expect(stdout).toHaveBeenCalledExactlyOnceWith('vanish org accept vnsi_fixture');

    vi.stubEnv('VANISH_API_KEY', 'vnsh_bob');
    expect(await cli('org', 'accept', 'vnsi_fixture', '--json')).toBe(0);
    expect(calls.at(-1)).toMatchObject({
      method: 'POST', path: '/orgs/invites/accept', body: { token: 'vnsi_fixture' }, key: 'Bearer vnsh_bob',
    });
    expect(jsonOutput()).toMatchObject({ org: { slug: 'studio', role: 'member' } });
  });

  it('gives the recovery command when the saved org is no longer a membership', async () => {
    writeFileSync(configPath, JSON.stringify({ api_key: 'vnsh_alice', org: 'studio' }));
    routes = () => Response.json({ ...profile(), orgs: [personal] });
    expect(await cli('sites', 'ls', '--json')).toBe(1);
    expect(jsonOutput()).toMatchObject({
      code: 'org_not_found', message: expect.stringContaining('vanish org use personal'),
    });
    expect(await cli('org', 'members', '--json')).toBe(1);
    expect(jsonOutput()).toMatchObject({
      code: 'org_not_found', message: expect.stringContaining('vanish org use personal'),
    });
    expect(calls.map(call => call.path)).toEqual(['/me', '/me']);
  });

  it('rejects an empty explicit org before selecting a default or making changes', async () => {
    const commands = [
      ['org', 'remove', 'Bob', '--yes', '--org='],
      ['org', 'role', 'Bob', 'admin', '--yes', '--org', '  '],
      ['keys', 'create', '--org='],
    ];
    for (const args of commands) {
      expect(await cli(...args, '--json')).toBe(1);
      expect(jsonOutput()).toMatchObject({ code: 'invalid_org_slug' });
    }
    expect(calls).toHaveLength(0);
  });

  it('continues a resource listing when optional org lookup for an env key fails', async () => {
    vi.stubEnv('VANISH_API_KEY', 'vnsh_env');
    routes = ({ path }) => path === '/me'
      ? Response.json({ error: 'Unavailable' }, { status: 503 })
      : Response.json({ sites: [] });
    expect(await cli('sites', 'ls')).toBe(0);
    expect(stdout).toHaveBeenCalledWith('No sites found.');
    expect(calls.map(call => call.path)).toEqual(['/me', '/sites']);
    calls.length = 0;
    expect(await cli('sites', 'ls', '--json')).toBe(0);
    expect(calls.map(call => call.path)).toEqual(['/sites']);
  });

  it('creates a service key once and preserves personal key creation', async () => {
    routes = () => Response.json({ api_key: 'fixture-key', message: 'Save this key' });
    expect(await cli('keys', 'create', '--org', 'studio', '--service', '--name', 'CI')).toBe(0);
    expect(calls[0]).toMatchObject({ path: '/keys', body: { org: 'studio', kind: 'service', name: 'CI' } });
    expect(stdout).toHaveBeenCalledExactlyOnceWith('fixture-key');
    expect(stderr).toHaveBeenCalledExactlyOnceWith('Save this key');

    expect(await cli('keys', 'create', '--name', 'Personal', '--json')).toBe(0);
    expect(calls[1].body).toEqual({ name: 'Personal' });
    expect(jsonOutput()).toMatchObject({ api_key: 'fixture-key' });

    expect(await cli('keys', 'create', '--service', '--json')).toBe(1);
    expect(jsonOutput()).toMatchObject({ code: 'missing_service_key_options' });
    expect(calls).toHaveLength(2);
  });

  it('keeps structured non-member errors in JSON and preserves the selection', async () => {
    routes = () => Response.json({ error: 'Org not found', code: 'org_not_found' }, { status: 404 });
    expect(await cli('org', 'use', 'other', '--json')).toBe(1);
    expect(jsonOutput()).toMatchObject({ code: 'org_not_found', status: 404, message: 'Org not found' });
    expect(JSON.parse(readFileSync(configPath, 'utf8')).org).toBeUndefined();
    expect(await cli('org', 'members', 'other')).toBe(1);
    expect(stderr).toHaveBeenCalledWith('Org not found');
  });

  it('keeps an uncached org read-only until org use provisions its key', async () => {
    vi.stubEnv('VANISH_ORG', 'studio');
    routes = () => Response.json(profile());
    expect(await cli('status', '--json')).toBe(1);
    expect(jsonOutput()).toMatchObject({ code: 'org_key_required' });
    expect(calls.map(call => call.path)).toEqual(['/me']);
  });

  it('fails before an anonymous publish when the selected org has no credentials', async () => {
    rmSync(configPath);
    vi.stubEnv('VANISH_ORG', 'studio');
    expect(await cli('site', directory, '--root', 'index.html', '--json')).toBe(1);
    expect(jsonOutput()).toMatchObject({ code: 'auth_required' });
    expect(calls).toHaveLength(0);
  });

  it('keeps the dashboard selection unchanged when key creation fails', async () => {
    routes = call => call.path === '/me'
      ? Response.json(profile())
      : Response.json({ error: 'Maximum 10 active API keys. Revoke one first.' }, { status: 400 });
    expect(await cli('org', 'use', 'studio', '--json')).toBe(1);
    expect(jsonOutput()).toMatchObject({ code: 'api_error', status: 400 });
    expect(calls.map(call => call.path)).toEqual(['/me', '/keys']);
    expect(JSON.parse(readFileSync(configPath, 'utf8')).org).toBeUndefined();
  });

  it('lists the bearer org as current with a pinned environment key', async () => {
    writeFileSync(configPath, JSON.stringify({ api_key: 'vnsh_alice', org: team.slug }));
    vi.stubEnv('VANISH_API_KEY', 'vnsh_personal');
    routes = () => Response.json({ orgs: [personal, team], current: personal.slug });
    expect(await cli('org', 'ls', '--json')).toBe(0);
    expect(jsonOutput()).toMatchObject({ current: personal.slug });
  });

  it('revokes the cached org key on logout', async () => {
    routes = call => {
      if (call.path === '/me') return Response.json(profile());
      if (call.path === '/keys') return Response.json({ api_key: 'vnsh_studio', prefix: 'studio-prefix' });
      if (call.path === '/me/org') return Response.json({ org: team });
      return Response.json({ ok: true });
    };
    expect(await cli('org', 'use', 'studio', '--json')).toBe(0);
    expect(await cli('logout')).toBe(0);
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE', path: '/keys/studio-prefix', key: 'Bearer vnsh_studio' });
    expect(JSON.parse(readFileSync(configPath, 'utf8'))).toEqual({});
  });

  it('scopes an upload retry key to the effective team, independent of its bearer', async () => {
    const file = join(directory, 'test.txt');
    writeFileSync(file, 'test');
    routes = ({ path, key }) => {
      if (path === '/me') {
        return Response.json(profile(key === 'Bearer vnsh_other' ? { ...team, slug: 'other' } : team));
      }
      return Response.json({ url: apiUrl + '/f/test.txt', id: 'test', filename: 'test.txt', expires: null });
    };

    for (const key of ['vnsh_team', 'vnsh_second_team_key', 'vnsh_other']) {
      vi.stubEnv('VANISH_API_KEY', key);
      expect(await cli('upload', file, '--idempotency-key', 'one-retry', '--json')).toBe(0);
    }
    const [first, second, other] = calls.filter(call => call.path === '/upload');
    expect(first.idempotencyKey).toMatch(/^org:[a-f0-9]{64}$/);
    expect(second.idempotencyKey).toBe(first.idempotencyKey);
    expect(other.idempotencyKey).not.toBe(first.idempotencyKey);
  });

  it('reports the service key org on resource and status output and rejects mismatches', async () => {
    vi.stubEnv('VANISH_API_KEY', 'vnsh_service');
    routes = call => {
      expect(call.key).toBe('Bearer vnsh_service');
      return call.path === '/me'
        ? Response.json({ ...profile(team), orgs: [], key_kind: 'service' })
        : Response.json({ sites: [] });
    };
    expect(await cli('sites', 'ls')).toBe(0);
    expect(stderr).toHaveBeenCalledWith('Org: studio');
    expect(stdout).toHaveBeenCalledWith('No sites found.');
    expect(await cli('status')).toBe(0);
    expect(stdout).toHaveBeenCalledWith('Org: studio');
    expect(stdout).toHaveBeenCalledWith('Plan: unlimited');
    expect(stdout).toHaveBeenCalledWith('Tier: unlimited');
    expect(stdout).toHaveBeenCalledWith('Retention: no automatic expiry (set --days for custom retention)');

    vi.stubEnv('VANISH_ORG', 'other');
    expect(await cli('sites', 'ls', '--json')).toBe(1);
    expect(jsonOutput()).toMatchObject({ code: 'org_key_mismatch' });
    expect(calls.filter(call => call.path === '/sites')).toHaveLength(1);
  });
});
