import { createInterface } from 'node:readline/promises';
import { VanishApiError, VanishClient, type MeResult, type OrgInfo } from '../lib/api-client.js';
import { loadConfig, loadOrgKey, saveConfig, saveOrgKey, setActiveConfig, storedOrgKeys, withOrgConfigLock, type VanishConfig } from '../lib/config.js';
import { CliExit, fail, failWithUnknownError, type JsonErrorOptions } from '../lib/output.js';

interface TargetOptions extends JsonErrorOptions {
  org?: string;
}

interface MemberChangeOptions extends TargetOptions {
  yes?: boolean;
}

export async function orgListCommand(options: JsonErrorOptions): Promise<void> {
  await runOrgCommand(options, async (client, config) => {
    const result = await client.listOrgs();
    const preference = config.org;
    if (process.env.VANISH_API_KEY && preference) {
      assertKeyOrg(result.orgs.find(org => org.slug === result.current), preference, options);
    }
    const selected = result.orgs.find(org => matchesOrg(org, preference))?.slug;
    const current = selected ?? result.current;
    const orgs = result.orgs.map(org => ({ ...org, current: org.slug === current }));

    if (options.json) {
      printJson({ orgs, current });
    } else if (!orgs.length) {
      console.log('No organizations found.');
    } else {
      for (const org of orgs) {
        console.log(`${org.current ? '*' : ' '} ${org.slug}\t${org.name}\t${org.plan}\t${org.role ?? ''}`);
      }
    }
  });
}

export async function orgCreateCommand(slug: string, options: JsonErrorOptions & { name?: string }): Promise<void> {
  await runOrgCommand(options, async client => {
    const result = await client.createOrg(slug, options.name);
    if (options.json) printJson(result);
    else console.log(`Created org ${result.org.slug} (${result.org.plan}).`);
  });
}

export async function orgUseCommand(slug: string, options: JsonErrorOptions): Promise<void> {
  await runOrgCommand(options, async (client, config) => {
    const result = await withOrgConfigLock(async () => {
      if (process.env.VANISH_API_KEY) {
        assertKeyOrg((await client.me()).org, slug, options);
      } else {
        await configForOrg(config, client, slug, true);
      }
      const result = await client.useOrg(slug);
      saveConfig({ org: result.org.slug });
      return result;
    });
    if (options.json) printJson(result);
    else console.log(`Selected org ${result.org.slug}.`);
  });
}

export async function orgMembersCommand(slug: string | undefined, options: TargetOptions): Promise<void> {
  await runOrgCommand(options, async (client, config) => {
    const org = await selectedOrg(client, config, options, slug);
    const result = await client.listOrgMembers(org);
    if (options.json) {
      printJson(result);
    } else if (!result.members.length) {
      console.log(`No members found in ${org}.`);
    } else {
      for (const member of result.members) {
        console.log(`${member.username ?? member.email ?? member.user_id}\t${member.role}\t${member.user_id}`);
      }
    }
  });
}

export async function orgInviteCommand(user: string, options: TargetOptions & { role?: string }): Promise<void> {
  const role = options.role ?? 'member';
  if (role !== 'member' && role !== 'admin') {
    fail('Role must be member or admin.', options, 'invalid_role');
  }
  const recipient = user.trim().replace(/^@/, '');
  if (!recipient) {
    fail('An email or GitHub username is required.', options, 'missing_invitee');
  }

  await runOrgCommand(options, async (client, config) => {
    const org = await selectedOrg(client, config, options);
    const identity = recipient.includes('@') ? { email: recipient } : { github_username: recipient };
    const result = await client.inviteOrgMember(org, identity, role);
    if (options.json) {
      printJson(result);
    } else {
      console.log(`vanish org accept ${result.token}`);
      console.error(`Invite for ${recipient} to ${org} expires at ${result.invite.expires_at}. ${result.message}`);
    }
  });
}

export async function orgAcceptCommand(token: string, options: JsonErrorOptions): Promise<void> {
  await runOrgCommand(options, async client => {
    const result = await client.acceptOrgInvite(token);
    if (options.json) printJson(result);
    else console.log(`Joined org ${result.org.slug} as ${result.org.role}.`);
  });
}

export async function orgRemoveCommand(user: string, options: MemberChangeOptions): Promise<void> {
  await runOrgCommand(options, async (client, config) => {
    const org = await selectedOrg(client, config, options);
    const member = await findMember(client, org, user);
    await confirmMemberChange(`Remove ${member.username ?? member.user_id} from ${org}?`, options);

    const result = await client.removeOrgMember(org, member.user_id);
    if (options.json) printJson(result);
    else console.log(`Removed ${user} from ${org}.`);
  });
}

export async function orgRoleCommand(user: string, role: string, options: MemberChangeOptions): Promise<void> {
  if (role !== 'owner' && role !== 'admin' && role !== 'member') {
    fail('Role must be owner, admin, or member.', options, 'invalid_role');
  }
  await runOrgCommand(options, async (client, config) => {
    const org = await selectedOrg(client, config, options);
    const member = await findMember(client, org, user);
    await confirmMemberChange(`Change ${member.username ?? member.user_id}'s role in ${org} from ${member.role} to ${role}?`, options);

    const result = await client.setOrgMemberRole(org, member.user_id, role);
    if (options.json) printJson(result);
    else console.log(`Set ${user}'s role in ${org} to ${result.member.role}.`);
  });
}

async function findMember(client: VanishClient, org: string, user: string) {
  const { members } = await client.listOrgMembers(org);
  const handle = user.replace(/^@/, '').toLowerCase();
  const member = members.find(item => item.user_id === user)
    ?? members.find(item => item.username?.toLowerCase() === handle)
    ?? members.find(item => item.email?.toLowerCase() === handle);
  if (!member) {
    throw new VanishApiError(`Member "${user}" not found in ${org}.`, {
      error: 'Member not found', code: 'member_not_found', status: 404,
    });
  }
  return member;
}

async function confirmMemberChange(prompt: string, options: MemberChangeOptions): Promise<void> {
  if (options.yes) return;
  if (!process.stdin.isTTY) {
    fail('Pass --yes to confirm this membership change in a non-interactive shell.', options, 'confirmation_required');
  }

  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  let answer: string;
  try {
    answer = await terminal.question(`${prompt} [y/N] `);
  } finally {
    terminal.close();
  }
  if (!/^y(es)?$/i.test(answer.trim())) {
    fail('Membership change cancelled.', options, 'cancelled');
  }
}

/** Resolve the bearer before invoking commands that operate on org resources. */
export async function prepareOrgContext(
  options: JsonErrorOptions & { idempotencyKey?: string },
  showOrg: boolean,
): Promise<void> {
  const config = loadConfig();
  if (!config.api_key) {
    if (config.org) {
      fail('Selecting an org requires authentication. Run `vanish login` or set VANISH_API_KEY.', options, 'auth_required');
    }
    return;
  }

  try {
    const client = new VanishClient(config);
    let active = config;
    let org: OrgInfo | undefined;
    const preference = config.org;
    if (preference) {
      if (process.env.VANISH_API_KEY) {
        org = (await client.me()).org;
        assertKeyOrg(org, preference, options);
      } else {
        const scoped = await configForOrg(config, client, preference, false);
        active = scoped.config;
        org = scoped.org;
      }
    } else if (options.idempotencyKey) {
      org = (await client.me()).org;
    } else if (showOrg && !options.json) {
      org = (await client.me().catch(() => undefined))?.org;
    }
    setActiveConfig({ ...active, idempotencyOrg: org?.personal === false ? org.slug : undefined });

    if (showOrg && !options.json && org?.personal === false) {
      console.error(`Org: ${org.slug}`);
    }
  } catch (err) {
    if (err instanceof CliExit) throw err;
    failWithUnknownError(err, options, 'Failed to select org');
  }
}

function assertKeyOrg(org: OrgInfo | undefined, slug: string | undefined, options: JsonErrorOptions): void {
  if (!matchesOrg(org, slug)) {
    fail('VANISH_API_KEY belongs to a different org than the requested org.', options, 'org_key_mismatch');
  }
}

async function configForOrg(
  config: VanishConfig,
  client: VanishClient,
  org: string,
  mayCreateKey: boolean,
): Promise<{ config: VanishConfig; org?: OrgInfo }> {
  const me = await client.me();
  if (matchesOrg(me.org, org)) return { config, org: me.org };

  if (me.key_kind === 'service') {
    throw new Error('The configured service key belongs to a different org.');
  }

  const target = findOrgMembership(me, org, !mayCreateKey);
  const scoped = await cachedOrgConfig(config, target);
  if (scoped) return { config: scoped, org: target };

  if (!mayCreateKey) {
    throw new VanishApiError(`No local API key for "${target.slug}". Run \`vanish org use ${target.slug}\` first.`, {
      error: 'Org key required', code: 'org_key_required', status: 401,
    });
  }

  const key = await client.createKey('Vanish CLI org switch', target.slug, 'personal');
  saveOrgKey(config, target.slug, key.api_key, key.prefix);
  return { config: { ...config, api_key: key.api_key }, org: target };
}

function findOrgMembership(me: MeResult, slug: string, suggestRecovery: boolean): OrgInfo {
  const target = me.orgs?.find(org => matchesOrg(org, slug));
  if (target) return target;

  const recovery = suggestRecovery ? ' Run `vanish org use personal` to switch to your personal org.' : '';
  throw new VanishApiError(`Org "${slug}" not found among your memberships.${recovery}`, {
    error: 'Org not found', code: 'org_not_found', status: 404,
  });
}

async function cachedOrgConfig(config: VanishConfig, target: OrgInfo): Promise<VanishConfig | undefined> {
  const key = loadOrgKey(config, target.slug);
  if (!key) return undefined;

  const scoped = { ...config, api_key: key };
  try {
    const me = await new VanishClient(scoped).me();
    if (matchesOrg(me.org, target.slug)) return scoped;
  } catch (err) {
    if (!(err instanceof VanishApiError) || err.status !== 401) throw err;
  }

  return undefined;
}

export async function revokeCachedOrgKeys(): Promise<void> {
  for (const key of storedOrgKeys()) {
    const client = new VanishClient({ api_key: key.apiKey, api_url: key.apiUrl });
    try {
      await client.revokeKey(key.prefix);
    } catch (err) {
      if (err instanceof VanishApiError && [401, 404].includes(err.status)) continue;
      console.error(`Could not revoke org key ${key.prefix}. Revoke it from the Vanish dashboard.`);
    }
  }
}

function matchesOrg(org: OrgInfo | undefined, slug: string | undefined): boolean {
  return Boolean(org && (org.slug === slug || (slug === 'personal' && org.personal)));
}

async function selectedOrg(
  client: VanishClient,
  config: VanishConfig,
  options: TargetOptions,
  positionalOrg?: string,
): Promise<string> {
  const explicit = options.org ?? positionalOrg;
  if (explicit !== undefined) {
    if (!explicit.trim()) fail('An explicit organization slug cannot be empty.', options, 'invalid_org_slug');
    return explicit.trim();
  }

  const me = await client.me();
  const preference = config.org;
  if (preference) {
    if (process.env.VANISH_API_KEY) {
      assertKeyOrg(me.org, preference, options);
    } else if (!matchesOrg(me.org, preference)) {
      return findOrgMembership(me, preference, true).slug;
    }
  }
  return me.org?.slug ?? 'personal';
}

async function runOrgCommand(
  options: JsonErrorOptions,
  action: (client: VanishClient, config: VanishConfig) => Promise<void>,
): Promise<void> {
  const config = loadConfig();
  if (!config.api_key) {
    fail('Authentication required. Run `vanish login` or set VANISH_API_KEY.', options, 'auth_required');
  }

  try {
    await action(new VanishClient(config), config);
  } catch (err) {
    if (err instanceof CliExit) throw err;
    failWithUnknownError(err, options);
  }
}

function printJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}
