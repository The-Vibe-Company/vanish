# Vanish repository guide

Vanish publishes static folders and files to shareable URLs. This npm workspaces
repo contains `packages/cli` (the Node.js `vanish-cli` package, with a Commander
entry point in `src/index.ts`) and `packages/worker` (a private Cloudflare Worker).
The CLI calls the Hono API over HTTPS. The Worker stores objects in R2 and
metadata in D1. Routes and the scheduled cleanup handler are wired in
`packages/worker/src/index.ts`.

## Development

```bash
npm ci
npm run db:migrate --workspace=@vanish/worker
npm run dev:worker -- -- --var BASE_URL:http://127.0.0.1:8787 \
  --var "ACCESS_SESSION_SECRET:$(openssl rand -hex 32)"
npm run dev:cli -- -- --help
npm run typecheck
npm test
npm run build
```

The local migration command applies migrations 0000–0009 on a fresh database.
The random local `ACCESS_SESSION_SECRET` lets the Worker sign access cookies
for password-protected reviews. Without it, setting password access returns
HTTP 503 with `access_protection_unavailable`.

Use `VANISH_API_URL` to target the local Worker. With a local `BASE_URL`, sites
use `/s/<id>/`; production sites use a hostname. Vitest worker route tests
call `worker.fetch(new Request(...), env, ctx)` with local test bindings.
See `packages/worker/test/sites-route.test.ts` and
`packages/worker/test/helpers/sqlite-d1.ts`. Test new behavior through its
public seam and run `npm run typecheck && npm test` before pushing. Use
Conventional Commits (Husky and commitlint) and
`.agents/skills/review-code-dev` to review the diff.

## D1 migrations and deployments

D1 limits rows read and written per day. Before adding a query on a request
path or in the hourly cleanup, check that it does not scan a growing table:
`test/d1-query-plans.test.ts` checks the plans of the main paths, and
`npx tsx packages/worker/scripts/measure-d1-rows.ts --plans` reports rows read
and written per request type against a local D1.

Put each schema change in a new numbered migration under
`packages/worker/migrations/` and reflect the same change in
`packages/worker/src/db/schema.sql`, which the worker tests load directly.
A merge to `main` triggers production migrations before the Worker deploys
(`.github/workflows/ci.yml`). Keep migrations additive and backward compatible
with the currently deployed Worker. Production uses forward migrations.

## Site publishing and ownership

- The active organization owns sites, uploads, bundles, channels, domains,
  collections and API keys. Resources retain their creator ID. Every account
  has a personal organization. The bearer key determines the active org and
  effective plan. Use `orgOwnsResource` and `requestOrgId` from
  `packages/worker/src/lib/orgs.ts` for authorization and org-scoped queries.
  Storage and authenticated rate limits are shared by org.
- Owners and admins use personal credentials to create team org service keys.
  Service keys act as org members and survive their creator leaving. Agents and
  CI authenticate with the secret environment variable `VANISH_API_KEY`. In The
  Vibe Company's Armada org, bind the org-scoped vault secret `VANISH_API_KEY`
  in the launch template's secrets. Never run `vanish login` in a sandbox.
- A channel maps a name to a site within the active org. Publishing to the
  same channel replaces a live site's contents at the existing URL. A publish
  after expiry or deletion creates a new site. The channel table retains its
  legacy per-user uniqueness constraint, so a cross-org name collision can
  require a different name. Active custom domain routes follow their channel.
- Presentation and routing are site settings. Version rollback restores
  files and the root path at the same URL and preserves settings and access.
  Collections group published sites from the same org for comparison.
- `GET /health` never reads D1. `GET /health/ready` makes one D1 read and
  returns 503 with `Retry-After` when D1 refuses. Requests that D1 refuses get
  503 `temporarily_unavailable` with `Retry-After`, not 500. Public (`link`)
  site resolutions are cached per isolate for 30 seconds
  (`packages/worker/src/lib/site-cache.ts`), and the last one is served while
  D1 refuses. Call `revokeCachedSite` before a write that changes a site's
  access, slug or expiry, and `revokeCachedHost` before re-pointing or
  removing a custom domain.
- Public site health endpoints are `GET /sites/:id/health` and
  `GET /.vanish/health` on the site host. Site and file (`/f/`) access gates
  return HTTP 401 with `X-Vanish-Access: required` and `X-Vanish-Access-Mode`.
  Gate form steps use `password-required` or `email-required` in that header.
- The limits live in `TIER_LIMITS` and `DOMAIN_LIMITS` in
  `packages/worker/src/types.ts`. Anonymous sites allow 100 files and expire
  after 24 hours. Free has 50 MB of org storage, 500 files per site, 48-hour
  expiry and 3 retained versions. Pro has 10 GB, 5,000 files per site,
  30-day default expiry, up to 365 days of custom retention and 20 retained
  versions. Unlimited is ops-assigned, with no total storage cap or forced
  expiry, up to 50,000 files per site and 50 retained versions.

## Skill Routing

When a request involves sharing, sending as a public link, publishing,
uploading to Vanish, handing off by URL, creating an external review URL,
or producing a public link for an artifact, invoke a Vanish skill first
instead of answering ad hoc.

- Use `vanish-publish-site` for static folders, demos, generated HTML/CSS/JS/Markdown
  sites, public previews, external review URLs, or temporary mini-sites.
- Use `vanish-upload-files` for single or multiple files or documents, PDFs,
  decks, spreadsheets, reports, screenshots, images, archives, generated
  deliverables, or review artifacts that need a public URL.
- Use `vanish-connect-upgrade` for explicit login, logout, account status, quota,
  storage, retention, custom slugs, API keys, `--days`, `--slug`,
  anonymous/free/pro limits, or upgrade blockers after a share attempt.

Vanish URLs are public. Do not publish for localhost QA, in-app browser
checks, local previews, native email or chat attachments, connector-specific
sends, or when the user says private, local only, or do not upload. Ask first
when filenames or visible content suggest secrets, credentials, customer or
private data, contracts, invoices, medical, legal or financial records,
unreleased proprietary material, or personal data.

For agent workflows, use
`--json --no-clipboard` for machine-readable results, `site --dry-run` to
check the folder before publishing, and `--idempotency-key` for retry-prone
publishes or uploads.

## OpenBoard

Board API is https://openboard.thevibecompany.co/api/tvc/main. The default
task channel is `vanish`.

```text
ob whoami
ob tasks claim <id>
ob read <id>
ob tasks renew <id>
ob reply <id> "<update + PR URL>"
ob tasks complete <id>
```

Renew the lease about every 10 minutes. Use `OpenBoard #<id>` in PR bodies,
never `Closes #<id>`. Post progress and the PR URL on the task. The Captain
merges and completes the task after the merge.
