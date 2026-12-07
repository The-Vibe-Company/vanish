#!/usr/bin/env node

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { isPaidTier } from './lib/api-client.js';
import { withOrgConfigLock } from './lib/config.js';
import { orgListCommand, orgCreateCommand, orgUseCommand, orgMembersCommand, orgInviteCommand, orgAcceptCommand, orgRemoveCommand, orgRoleCommand, prepareOrgContext, revokeCachedOrgKeys } from './commands/org.js';
import { Command } from 'commander';
import { uploadCommand } from './commands/upload.js';
import { siteCommand } from './commands/site.js';
import { loginCommand, logoutCommand } from './commands/login.js';
import { lsCommand } from './commands/ls.js';
import { rmCommand } from './commands/rm.js';
import { statusCommand } from './commands/status.js';
import { updateCommand } from './commands/update.js';
import { siteVisitsCommand } from './commands/site-visits.js';
import { sitesListCommand, siteInfoCommand, siteRmCommand, siteExtendCommand, siteVerifyCommand, siteAccessCommand, fileAccessCommand } from './commands/sites.js';
import { siteRollbackCommand, siteVersionsCommand } from './commands/site-versions.js';
import { collectEmail } from './lib/access-options.js';
import { keysCreateCommand, keysListCommand, keysRevokeCommand } from './commands/keys.js';
import { bundleCommand } from './commands/bundle.js';
import {
  collectLabel,
  collectionAddCommand,
  collectionCreateCommand,
  collectionDeleteCommand,
  collectionListCommand,
  collectionRmCommand,
} from './commands/collection.js';
import {
  domainAddCommand,
  domainAttachCommand,
  domainReleaseCommand,
  domainRemoveCommand,
  domainReserveCommand,
  domainsListCommand,
  domainVerifyCommand,
} from './commands/domains.js';
import { printVersionNoticeIfNeeded } from './lib/version-check.js';
import { CliExit } from './lib/output.js';
import { sitePresentCommand } from './commands/site-present.js';
import { PRESENTATION_HELP } from './lib/presentation.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf-8'));

const program = new Command();

program
  .name('vanish')
  .description('Publish temporary mini-sites and file URLs.')
  .version(pkg.version);

program
  .command('upload')
  .alias('up')
  .description('Upload file(s) and get temporary public URL(s)')
  .argument('<files...>', 'file(s) to upload')
  .option('--json', 'Output as JSON')
  .option('--md', 'Output as Markdown image link')
  .option('--no-clipboard', 'Do not copy URL to clipboard')
  .option('--days <days>', 'Custom retention in days (paid plans)', parseInt)
  .option('--idempotency-key <key>', 'Stable key for safe agent retries')
  .option('--password-stdin', 'Protect the file with a password read from stdin')
  .option('--allow-email <email>', 'Only let these emails open the file, via a one-time code (Pro, repeatable)', collectEmail)
  .action(uploadCommand);

program
  .command('site')
  .description('Upload a static folder as a temporary mini-site')
  .argument('<folder>', 'folder to publish')
  .requiredOption('--root <file>', 'Root file to serve at /, relative to the folder')
  .option('--update <site>', 'Replace an existing owned site by ID or slug')
  .option('--slug <slug>', 'Custom vanish.sh subdomain slug (paid plans)')
  .option('--channel <channel>', 'Owned stable channel that creates or updates the same site URL')
  .option('--domain <hostname>', 'Attach or create a custom domain for this channel (paid plans)')
  .option('--password-stdin', 'Protect the published site using a password read from stdin')
  .option('--allow-email <email>', 'Only let these emails open the site, via a one-time code (Pro, repeatable)', collectEmail)
  .option('--days <days>', 'Custom retention in days (paid plans)', parseInt)
  .option('--label <label>', 'Optional label for this published version')
  .option('--until <date>', 'Keep through a UTC date (YYYY-MM-DD), or use never on Unlimited')
  .option('--spa', 'Serve the root file for unresolved routes')
  .option('--no-clean-urls', 'Disable extensionless HTML routes')
  .option('--not-found <path>', 'File to serve for missing routes')
  .option('--dry-run', 'Inspect and print the site manifest without uploading')
  .option('--verify', 'Fetch the published root and referenced assets after publish')
  .option('--present <mode>', PRESENTATION_HELP)
  .option('--idempotency-key <key>', 'Stable key for safe agent retries')
  .option('--json', 'Output as JSON')
  .option('--no-clipboard', 'Do not copy URL to clipboard')
  .action(siteCommand);

const sites = program
  .command('sites')
  .description('Manage owned mini-sites');

sites
  .command('ls')
  .description('List your mini-sites')
  .option('--json', 'Output as JSON')
  .option('--all', 'Include expired and deleted sites')
  .option('--expiring <days>', 'Only list published sites expiring within this many days')
  .action((options) => sitesListCommand({ json: options.json, active: !options.all, expiring: options.expiring }));

sites
  .command('info')
  .description('Show a mini-site and its files')
  .argument('<site>', 'site ID or slug')
  .option('--json', 'Output as JSON')
  .action(siteInfoCommand);

sites
  .command('visits')
  .description('Show approximate daily visits to an owned mini-site')
  .argument('<site>', 'site ID or channel')
  .option('--days <days>', 'Days of visit history', '30')
  .option('--json', 'Output as JSON')
  .action(siteVisitsCommand);

sites
  .command('rm')
  .description('Delete a mini-site by ID or slug')
  .argument('<site>', 'site ID or slug')
  .option('--json', 'Output as JSON')
  .action(siteRmCommand);

sites
  .command('extend')
  .description('Extend a paid-plan mini-site expiry')
  .argument('<site>', 'site ID, slug, or channel')
  .option('--days <days>', 'Custom retention in days (paid plans)', parseInt)
  .option('--until <date>', 'Keep through a UTC date (YYYY-MM-DD), or use never on Unlimited')
  .option('--json', 'Output as JSON')
  .action(siteExtendCommand);

sites
  .command('verify')
  .description('Verify a published mini-site root and referenced assets')
  .argument('<site>', 'site ID or slug')
  .option('--password-stdin', 'Read the protected site password from stdin')
  .option('--json', 'Output as JSON')
  .action(siteVerifyCommand);

sites
  .command('access')
  .description('Set link, password, or email access for an owned mini-site')
  .argument('<site>', 'site ID, slug, or resolved channel site')
  .requiredOption('--mode <mode>', 'Access mode: link, password, or email')
  .option('--password-stdin', 'Read the password from stdin')
  .option('--allow-email <email>', 'Allowed email for email mode (Pro, repeatable)', collectEmail)
  .option('--json', 'Output as JSON')
  .action(siteAccessCommand);

sites
  .command('versions')
  .description('List deploy versions for an owned mini-site')
  .argument('<site>', 'site ID, slug, or channel')
  .option('--json', 'Output as JSON')
  .action(siteVersionsCommand);

sites
  .command('rollback')
  .description('Roll back an owned mini-site to a previous version')
  .argument('<site>', 'site ID, slug, or channel')
  .option('--to <number>', 'Version number to roll back to (defaults to previous)')
  .option('--json', 'Output as JSON')
  .action(siteRollbackCommand);

sites
  .command('present')
  .description('Change how an owned mini-site is presented, without republishing')
  .argument('<site>', 'site ID, slug, or channel')
  .argument('<mode>', 'none, mobile, tablet, or desktop')
  .option('--json', 'Output as JSON')
  .addHelpText('after', '\nWithout a stored presentation, any link can still ask for a frame for one visit:\n'
    + '  <url>?frame=mobile | ?frame=tablet | ?frame=desktop   device frame (never on a phone)\n'
    + '  <url>?frame=0                                         the plain page, always')
  .action(sitePresentCommand);

const files = program
  .command('files')
  .description('Manage uploaded files');

files
  .command('access')
  .description('Set link, password, or email access for an uploaded file')
  .argument('<file>', 'file ID or URL')
  .requiredOption('--mode <mode>', 'Access mode: link, password, or email')
  .option('--password-stdin', 'Read the password from stdin')
  .option('--allow-email <email>', 'Allowed email for email mode (Pro, repeatable)', collectEmail)
  .option('--json', 'Output as JSON')
  .action(fileAccessCommand);

const domains = program
  .command('domains')
  .description('Manage custom domains');

domains
  .command('reserve')
  .description('Reserve your Pro namespace under vanish.sh')
  .argument('<slug>', 'namespace, for example studio')
  .option('--json', 'Output as JSON')
  .action(domainReserveCommand);

domains
  .command('release')
  .description('Release your vanish.sh namespace after removing its routes')
  .option('--json', 'Output as JSON')
  .action(domainReleaseCommand);

domains
  .command('add')
  .description('Add a custom domain or a route below an owned namespace')
  .argument('<hostname>', 'hostname, for example preview.example.com or site.studio.vanish.sh')
  .requiredOption('--channel <channel>', 'stable site channel')
  .option('--json', 'Output as JSON')
  .action(domainAddCommand);

domains
  .command('ls')
  .description('List custom domains')
  .option('--json', 'Output as JSON')
  .action(domainsListCommand);

domains
  .command('verify')
  .description('Refresh DNS and TLS status')
  .argument('<hostname>', 'custom hostname')
  .option('--json', 'Output as JSON')
  .action(domainVerifyCommand);

domains
  .command('attach')
  .description('Attach a custom domain to another channel')
  .argument('<hostname>', 'custom hostname')
  .requiredOption('--channel <channel>', 'stable site channel')
  .option('--json', 'Output as JSON')
  .action(domainAttachCommand);

domains
  .command('rm')
  .description('Remove a custom domain')
  .argument('<hostname>', 'custom hostname')
  .option('--json', 'Output as JSON')
  .action(domainRemoveCommand);

const collection = program
  .command('collection')
  .alias('collections')
  .description('Compare several mini-sites on one gallery page');

collection
  .command('create')
  .description('Create a gallery collection of owned mini-sites')
  .argument('<title>', 'Collection title')
  .argument('[sites...]', 'Sites to include (channel first, then ID, slug, or URL)')
  .option('--slug <slug>', 'Custom vanish.sh subdomain slug (paid plans)')
  .option('--label <label>', 'Display label for each site in order (repeatable)', collectLabel)
  .option('--json', 'Output as JSON')
  .option('--no-clipboard', 'Do not copy URL to clipboard')
  .action(collectionCreateCommand);

collection
  .command('ls')
  .description('List your collections')
  .option('--json', 'Output as JSON')
  .option('--all', 'Include expired collections')
  .action((options) => collectionListCommand({ json: options.json, active: !options.all }));

collection
  .command('add')
  .description('Add site(s) to an existing collection')
  .argument('<collection>', 'Collection ID, slug, or URL')
  .argument('<sites...>', 'Sites to add (channel first, then ID, slug, or URL)')
  .option('--label <label>', 'Display label for each added site in order (repeatable)', collectLabel)
  .option('--json', 'Output as JSON')
  .action(collectionAddCommand);

collection
  .command('rm')
  .description('Remove site(s) from a collection')
  .argument('<collection>', 'Collection ID, slug, or URL')
  .argument('<sites...>', 'Site IDs, slugs, or URLs to remove')
  .option('--json', 'Output as JSON')
  .action(collectionRmCommand);

collection
  .command('delete')
  .description('Delete a collection')
  .argument('<collection>', 'Collection ID, slug, or URL')
  .option('--json', 'Output as JSON')
  .action(collectionDeleteCommand);

program
  .command('bundle')
  .description('Publish multiple files behind one temporary public URL')
  .argument('<files...>', 'files to include')
  .option('--json', 'Output as JSON')
  .option('--no-clipboard', 'Do not copy URL to clipboard')
  .option('--days <days>', 'Custom retention in days (paid plans)', parseInt)
  .option('--idempotency-key <key>', 'Stable key for safe agent retries')
  .option('--name <name>', 'Bundle display name')
  .action(bundleCommand);

const org = program.command('org').description('Manage and switch organizations');

org.command('ls')
  .description('List your organizations')
  .option('--json', 'Output as JSON')
  .action(orgListCommand);

org.command('create')
  .description('Create a team organization')
  .argument('<slug>')
  .option('--name <name>', 'Display name')
  .option('--json', 'Output as JSON')
  .action(orgCreateCommand);

org.command('use')
  .description('Select the active organization')
  .argument('<slug>')
  .option('--json', 'Output as JSON')
  .action(orgUseCommand);

org.command('members')
  .description('List organization members')
  .argument('[slug]', 'Organization slug (defaults to the active org)')
  .option('--org <slug>', 'Target organization')
  .option('--json', 'Output as JSON')
  .action(orgMembersCommand);

org.command('invite')
  .description('Invite someone to the active organization')
  .argument('<email-or-github-username>')
  .option('--org <slug>', 'Target organization')
  .option('--role <role>', 'member or admin', 'member')
  .option('--json', 'Output as JSON')
  .action(orgInviteCommand);

org.command('accept')
  .description('Accept an organization invitation')
  .argument('<token>')
  .option('--json', 'Output as JSON')
  .action(orgAcceptCommand);

org.command('remove')
  .description('Remove a member from the active organization')
  .argument('<user>', 'User ID, GitHub username, or visible email')
  .option('--org <slug>', 'Target organization')
  .option('--yes', 'Confirm removal without prompting')
  .option('--json', 'Output as JSON')
  .action(orgRemoveCommand);

org.command('role')
  .description('Change an organization member’s role')
  .argument('<user>', 'User ID, GitHub username, or visible email')
  .argument('<role>', 'owner, admin, or member')
  .option('--org <slug>', 'Target organization')
  .option('--yes', 'Confirm the role change without prompting')
  .option('--json', 'Output as JSON')
  .action(orgRoleCommand);

const keys = program
  .command('keys')
  .description('Manage API keys');

keys
  .command('ls')
  .description('List API keys')
  .option('--json', 'Output as JSON')
  .action(keysListCommand);

keys
  .command('create')
  .description('Create an API key')
  .option('--name <name>', 'API key name')
  .option('--org <slug>', 'Organization the key belongs to')
  .option('--service', 'Create an organization service key')
  .option('--json', 'Output as JSON')
  .action(keysCreateCommand);

keys
  .command('revoke')
  .description('Revoke an API key by prefix')
  .argument('<prefix>', 'API key prefix')
  .option('--json', 'Output as JSON')
  .action(keysRevokeCommand);

program
  .command('login')
  .description('Login with GitHub for 48h retention and all file types')
  .action(loginCommand);

program
  .command('logout')
  .description('Remove saved API key')
  .action(() => withOrgConfigLock(async () => {
    await revokeCachedOrgKeys();
    logoutCommand();
  }));

program
  .command('upgrade')
  .description('Upgrade to Pro for 10GB storage and up to 365-day retention (10 EUR/month)')
  .action(async () => {
    const { loadConfig } = await import('./lib/config.js');
    const config = loadConfig();
    if (!config.api_key) {
      console.log('Please login first: vanish login');
      process.exit(1);
    }
    // The /billing/checkout endpoint requires auth and redirects to Stripe
    const checkoutUrl = `${config.api_url}/billing/checkout`;
    console.log('Opening Stripe checkout...');
    console.log(`If it doesn't open, visit: ${checkoutUrl}`);
    console.log('(You need to be logged in — your API key will be sent as auth)\n');
    // We can't pass the Bearer token via browser redirect, so we fetch the redirect URL
    try {
      const response = await fetch(checkoutUrl, {
        headers: { Authorization: `Bearer ${config.api_key}` },
        redirect: 'manual',
      });
      const location = response.headers.get('Location');
      if (location) {
        console.log(`Checkout URL: ${location}`);
        try {
          const open = await import('open');
          await open.default(location);
        } catch {
          // URL already printed above
        }
      } else if (response.ok) {
        const data = await response.json() as { error?: string; tier?: string };
        if (data.tier && isPaidTier(data.tier)) {
          console.log(`You are already on the ${data.tier === 'unlimited' ? 'Unlimited' : 'Pro'} tier!`);
        } else if (data.error) {
          console.error(`Error: ${data.error}`);
        }
      } else {
        const data = await response.json() as { error?: string };
        console.error(`Error: ${data.error || 'Unknown error'}`);
        process.exit(1);
      }
    } catch (err) {
      console.error('Failed to connect:', err instanceof Error ? err.message : err);
      process.exit(1);
    }
  });

program
  .command('whoami')
  .description('Show current user and tier')
  .action(async () => {
    const { loadConfig } = await import('./lib/config.js');
    const config = loadConfig();
    if (!config.api_key) {
      console.log('Not logged in (anonymous tier, 24h retention, images only)');
      console.log('Login: vanish login');
      return;
    }
    try {
      const response = await fetch(`${config.api_url}/me`, {
        headers: { Authorization: `Bearer ${config.api_key}` },
      });
      if (!response.ok) {
        console.error('Failed to fetch user info. Your API key may be invalid.');
        process.exit(1);
      }
      const user = await response.json() as { username: string; tier: string; email: string };
      console.log(`@${user.username} (${user.tier})`);
    } catch (err) {
      console.error('Failed to connect to server:', err instanceof Error ? err.message : err);
      process.exit(1);
    }
  });

program
  .command('ls')
  .description('List your uploads')
  .option('--json', 'Output as JSON')
  .action(lsCommand);

program
  .command('rm')
  .description('Delete upload(s) by ID')
  .argument('<ids...>', 'upload ID(s) to delete')
  .action(rmCommand);

program
  .command('status')
  .description('Show storage usage and tier info')
  .option('--json', 'Output as JSON')
  .action(statusCommand);

program
  .command('update')
  .description('Update vanish-cli to the latest version')
  .action(updateCommand);

const resourceCommands = new Set(['upload', 'site', 'sites', 'collection', 'collections', 'files', 'domains', 'bundle', 'ls', 'rm']);
program.hook('preAction', async (_command, action) => {
  let top = action;
  while (top.parent && top.parent !== program) top = top.parent;
  const name = top.name();
  if (resourceCommands.has(name) || name === 'status' || name === 'whoami') {
    await prepareOrgContext(action.opts(), resourceCommands.has(name));
  }
});

// Default: if first arg looks like a file path, treat as upload
const args = process.argv.slice(2);
const siteLifecycleSubcommands = ['info', 'rm', 'extend', 'verify', 'versions', 'rollback'];
const VALUE_OPTIONS = new Set([
  '--channel',
  '--days',
  '--idempotency-key',
  '--label',
  '--root',
  '--slug',
  '--to',
  '--until',
  '--update',
]);
const hasSiteRootFlag = args.some(arg => arg === '--root' || arg.startsWith('--root='));
if (args[0] === 'site' && siteLifecycleSubcommands.includes(args[1] || '') && (!hasSiteRootFlag || hasLifecycleTargetArg(args))) {
  process.argv.splice(2, 2, 'sites', args[1]);
  args.splice(0, 2, 'sites', args[1]);
}

if (args.length > 0 && !args[0].startsWith('-') && !['upload', 'up', 'site', 'sites', 'collection', 'collections', 'files', 'domains', 'bundle', 'org', 'keys', 'login', 'logout', 'upgrade', 'whoami', 'ls', 'rm', 'status', 'update', 'help', 'mcp-serve'].includes(args[0])) {
  // Shorthand: `vanish file.png` = `vanish upload file.png`
  process.argv.splice(2, 0, 'upload');
}

try {
  await printVersionNoticeIfNeeded(args, pkg.version);
  await program.parseAsync();
} catch (err) {
  if (err instanceof CliExit) {
    process.exitCode = err.code;
  } else {
    throw err;
  }
}

function hasLifecycleTargetArg(argv: string[]): boolean {
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      return i + 1 < argv.length;
    }
    if (arg.includes('=')) {
      continue;
    }
    if (VALUE_OPTIONS.has(arg)) {
      i++;
      continue;
    }
    if (arg.startsWith('-')) {
      continue;
    }
    return true;
  }

  return false;
}
