import { VanishApiError, VanishClient, type MeResult, type OrgInfo } from '../lib/api-client.js';
import { loadConfig, loadOrgKey, saveConfig, saveOrgKey, setActiveConfig, type VanishConfig } from '../lib/config.js';
import { CliExit, fail, failWithUnknownError, type JsonErrorOptions } from '../lib/output.js';

export async function orgListCommand(options: JsonErrorOptions): Promise<void> {
  await runOrgCommand(options, async (client, config) => {
    const result = await client.listOrgs();
    const selected = config.org === 'personal'
      ? result.orgs.find(org => org.personal)?.slug
      : config.org;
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
    const result = await client.useOrg(slug);
    if (!process.env.VANISH_API_KEY) {
      await configForOrg(config, client, result.org.slug);
    }
    saveConfig({ org: result.org.slug });
    if (options.json) printJson(result);
    else console.log(`Selected org ${result.org.slug}.`);
  });
}

export async function orgMembersCommand(slug: string | undefined, options: JsonErrorOptions): Promise<void> {
  await runOrgCommand(options, async (client, config) => {
    const org = slug ?? await selectedOrg(client, config);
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

export async function orgInviteCommand(user: string, options: JsonErrorOptions & { role?: string }): Promise<void> {
  const role = options.role ?? 'member';
  if (role !== 'member' && role !== 'admin') {
    fail('Role must be member or admin.', options, 'invalid_role');
  }
  const recipient = user.trim().replace(/^@/, '');
  if (!recipient) {
    fail('An email or GitHub username is required.', options, 'missing_invitee');
  }

  await runOrgCommand(options, async (client, config) => {
    const org = await selectedOrg(client, config);
    const identity = recipient.includes('@') ? { email: recipient } : { github_username: recipient };
    const result = await client.inviteOrgMember(org, identity, role);
    if (options.json) {
      printJson(result);
    } else {
      console.log(result.token);
      console.error(`Invite for ${recipient} to ${org} expires at ${result.invite.expires_at}. ${result.message}`);
    }
  });
}

export async function orgRemoveCommand(user: string, options: JsonErrorOptions): Promise<void> {
  await runOrgCommand(options, async (client, config) => {
    const org = await selectedOrg(client, config);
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

    const result = await client.removeOrgMember(org, member.user_id);
    if (options.json) printJson(result);
    else console.log(`Removed ${user} from ${org}.`);
  });
}

/** Resolve the bearer before invoking commands that operate on org resources. */
export async function prepareOrgContext(options: JsonErrorOptions, showOrg: boolean): Promise<void> {
  const config = loadConfig();
  if (!config.api_key) return;

  try {
    const client = new VanishClient(config);
    let me: MeResult | undefined;
    if (process.env.VANISH_API_KEY) {
      if (process.env.VANISH_ORG) {
        me = await client.me();
        if (!matchesOrg(me.org, config.org)) {
          fail('VANISH_API_KEY belongs to a different org than VANISH_ORG.', options, 'org_key_mismatch');
        }
      }
    } else if (config.org) {
      const scoped = await configForOrg(config, client, config.org);
      setActiveConfig(scoped.config);
      me = scoped.me;
    }

    if (showOrg && !options.json) {
      const effective = me ?? await new VanishClient(loadConfig()).me().catch(() => undefined);
      if (effective?.org && !effective.org.personal) {
        console.error(`Org: ${effective.org.slug}`);
      }
    }
  } catch (err) {
    if (err instanceof CliExit) throw err;
    failWithUnknownError(err, options, 'Failed to select org');
  }
}

async function configForOrg(config: VanishConfig, client: VanishClient, org: string): Promise<{ config: VanishConfig; me?: MeResult }> {
  const me = await client.me();
  if (matchesOrg(me.org, org)) return { config, me };

  if (me.key_kind === 'service') {
    throw new Error('The configured service key belongs to a different org.');
  }

  const target = me.orgs?.find(item => matchesOrg(item, org));
  if (!target) {
    throw new VanishApiError(`Org "${org}" not found among your memberships.`, {
      error: 'Org not found', code: 'org_not_found', status: 404,
    });
  }

  let key = loadOrgKey(config, target.slug);
  if (key) {
    const scopedConfig = { ...config, api_key: key };
    try {
      const scopedMe = await new VanishClient(scopedConfig).me();
      if (matchesOrg(scopedMe.org, target.slug)) return { config: scopedConfig, me: scopedMe };
    } catch (err) {
      if (!(err instanceof VanishApiError) || err.status !== 401) throw err;
    }
  }

  const created = await client.createKey('Vanish CLI org switch', target.slug, 'personal');
  key = created.api_key;
  saveOrgKey(config, target.slug, key);
  return { config: { ...config, api_key: key } };
}

function matchesOrg(org: OrgInfo | undefined, slug: string | undefined): boolean {
  return Boolean(org && (org.slug === slug || (slug === 'personal' && org.personal)));
}

async function selectedOrg(client: VanishClient, config: VanishConfig): Promise<string> {
  if (config.org) return config.org;
  return (await client.me()).org?.slug ?? 'personal';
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
    failWithUnknownError(err, options);
  }
}

function printJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}
