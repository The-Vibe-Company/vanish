---
name: vanish-publish-site
description: Use this skill when the user or workflow needs to publish, share, send as a public link, hand off by URL, or produce an external review URL for a static folder, mini-site, web demo, HTML/CSS/JS/Markdown artifact, Claude Code or Codex output directory, or generated site assets. Prefer it automatically when a final folder artifact is intended for public or external review. Do not use for localhost QA, in-app browser checks, local previews, private/local-only inspection, or single files; use vanish-upload-files for files. Ask before publishing suspected secrets, credentials, customer/private data, contracts, invoices, medical/legal/financial records, unreleased proprietary content, or personal data.
---

# Vanish Publish Site

Publish static folders through Vanish and return temporary public URLs. Use this as the primary Vanish path for Codex/Claude artifacts: browser demos, generated HTML reports, Markdown mini-sites, and shareable static folders.

## Demo CLI Version

The buyer-facing demo workflow and team service-key setup require a
`vanish-cli` release that lists `--present` and `--until` in
`vanish site --help`. Version 0.1.24 is the planned release that includes
the full workflow.

```bash
vanish site --help
```

If either flag is missing, run `npm i -g vanish-cli@latest` and check again.
If the latest release still lacks either flag, wait for a compatible release.

## Team / Org Key

For CI or an agent sandbox, have a team org owner or admin use their personal
Vanish credential to run
`vanish keys create --org <slug> --service --name <name>` outside the sandbox
and inject the returned key as the secret environment variable `VANISH_API_KEY`.
In The Vibe Company's Armada org, bind the org-scoped vault secret named
`VANISH_API_KEY` in the launch template's secrets. The environment key
already selects its org. Agents in sandboxes must never run
`vanish login`; if the key is missing, ask for it through the sandbox's secret
configuration. Use `vanish status --json` to check the active org and plan.

## Workflow

1. Confirm the target is a directory and identify the root file served at `/`.
2. Confirm the request needs a public/shareable/external URL. Do not publish for localhost QA, in-app browser checks, or "preview/open/test it" unless the user asks for a public link.
3. Run the agent-safe dry run before upload:

```bash
vanish site <folder> --root <root-file> --dry-run --json --no-clipboard
```

If `vanish` is not installed, use `npx vanish-cli`. Inspect `warnings`, `blockedFiles`, and `errors`.

4. If the dry-run output or filenames suggest sensitive content, stop and ask before uploading.
5. Run the default JSON command, using `--verify` when a browser-preview handoff should be checked:

```bash
vanish site <folder> --root <root-file> --verify --json --no-clipboard
```

If `vanish` is not installed, use:

```bash
npx vanish-cli site <folder> --root <root-file> --json --no-clipboard
```

Return the URL, expiry, site id or slug, root path, size, file count, and any update/delete command fields from the JSON output.

If the agent may retry the same publish after network failure, include a stable key:

```bash
vanish site <folder> --root <root-file> --idempotency-key <stable-key> --json --no-clipboard
```

## Buyer-Facing Demo

For a tender demo, use link access with no password. Vanish sends noindex
automatically. Set `--until` past the award date, within the organization's
retention limit. The date is inclusive in UTC. Preflight the built folder and
pass the privacy gate before publishing.

```bash
vanish site ./demo --root index.html --dry-run --json --no-clipboard
vanish site ./demo --root index.html --channel ao-orion --present mobile --until 2027-06-30 --json --no-clipboard
```

Replace the example channel and date for the tender. Reuse the same channel
and org to update a live site at its existing URL. After expiry or deletion,
republishing to the channel creates a new generated URL. Check the public link
in a signed-out browser.
Append `?frame=0` to open the raw page. Preview bots get the real page.
A page that hides its body until `self === top` can appear blank inside the
frame. Share a password-protected internal review on a separate channel.

To roll back, list retained versions and replace `1` with the wanted version.
Rollback restores the files at the same URL.

```bash
vanish sites versions ao-orion --json
vanish sites rollback ao-orion --to 1 --json
```

Use the published `url` (with trailing slash) as `DEMO_URL`, its `id` as
`DEMO_ID`, and the API origin as `VANISH_API_URL` (`https://vanish.sh`
for the hosted service).

```bash
vanish sites visits ao-orion --days 14 --json
curl -fsS "${DEMO_URL}.vanish/health"
curl -fsS "${VANISH_API_URL}/sites/${DEMO_ID}/health"
```

Health returns HTTP 200 for `live` and `protected`, HTTP 410 for expired
or deleted sites, and HTTP 404 for unknown sites or drafts.

## Root Selection

- Prefer `index.html` when present.
- Use the user's requested root when specified.
- Use `README.md` only when the artifact is intentionally Markdown-first.
- `--root` must be a relative file path inside the folder. Do not pass absolute paths or `..`.
- Vanish serves files as-is. It does not convert Markdown to HTML or rewrite links.

## Update Existing Sites

Use this when the user asks to replace or refresh a known Vanish mini-site:

```bash
vanish site <folder> --root <root-file> --update <site-id-or-slug> --json --no-clipboard
```

`--update` requires authentication in the organization that owns the site. If it fails for auth, route to `vanish-connect-upgrade`.

For durable agent-owned URLs, prefer channels over manually remembering site IDs:

```bash
vanish site <folder> --root <root-file> --channel <name> --json --no-clipboard
```

Channels are organization-scoped and require authentication. Later publishes update the same public URL while its site is live.

## Paid Plan Options

Use only when requested or when preserving a known public URL matters:

```bash
vanish site <folder> --root <root-file> --slug <slug> --json --no-clipboard
vanish site <folder> --root <root-file> --days <days> --json --no-clipboard
```

`--slug` and `--days` work on Pro and Unlimited. Pro caps custom retention at 365 days. Unlimited supports up to 36,500 days and defaults to no automatic expiry. If unavailable, route to `vanish-connect-upgrade`.

## Access Protection

Use only when the user asks for a restricted link (for a client, a password, specific people):

```bash
printf '%s' "$PASSWORD" | vanish site <folder> --root <root-file> --password-stdin --json --no-clipboard
vanish site <folder> --root <root-file> --allow-email ana@acme.com --allow-email bo@acme.com --json --no-clipboard
```

- Never put a password on the command line; pipe it with `--password-stdin` and tell the user to share it separately from the URL.
- `--allow-email` is available on Pro and Unlimited; visitors get a one-time code by email. It cannot be combined with `--verify`.
- Change it later without republishing: `vanish sites access <id-or-slug> --mode link|password|email [--password-stdin] [--allow-email <email>] --json`. Every change signs out previous visitors.
- Login or tier errors route to `vanish-connect-upgrade`.

## Privacy Gate

Vanish creates public URLs. Ask before publishing if paths, names, or obvious content indicate:

- Secrets, credentials, keys, `.env`, `.npmrc`, `.pypirc`, `.netrc`, `.ssh`, `.aws`, tokens, or internal config.
- Private key material such as `id_rsa`, `.pem`, `.key`, `.p12`, certificates, provisioning profiles, or credential exports.
- Source maps or debug artifacts that may expose private source when the user only asked for a public preview.
- Customer/client/private data, contracts, invoices, financial/legal/medical records.
- Personal data, unreleased proprietary material, or confidential company files.

Respect explicit user instructions such as "do not upload", "local only", or "private".

## Limits And Gotchas

- Anonymous: 24h retention, 300 MB, 100 files.
- Free login: 48h retention, 50 MB total storage, 500 files per site.
- Pro: 30-day default retention, `--days` up to 365, 10 GB total storage, 5,000 files per site, custom slugs.
- Blocked site extensions include `.exe`, `.bat`, `.cmd`, `.com`, `.msi`, `.scr`, `.sh`, `.bash`, `.ps1`, `.psm1`.
- Symlinks are not supported in sites.
