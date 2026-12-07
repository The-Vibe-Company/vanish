# vanish

Turn a local artifact folder into a temporary public URL.

```bash
npx vanish-cli site ./demo --root index.html
# https://quiet-river-42.vanish.sh/
```

Vanish is built for agent and terminal workflows: Codex writes a mini-site, Claude Code produces an HTML report, a script exports Markdown/CSS/JS, and you need a real URL to send to someone without deploying an app.

Single-file uploads still work for screenshots, PDFs, decks, and quick handoffs.

## Quickstart

Publish a static folder:

```bash
npx vanish-cli site ./demo --root index.html
```

The root file is what Vanish serves at `/`. Vanish does not transform files: HTML is HTML, Markdown is served as Markdown, and CSS/JS/assets are served as static files.

Install the CLI when you use it regularly:

```bash
npm install -g vanish-cli
vanish site ./demo --root index.html
```

Upload one file:

```bash
npx vanish-cli upload screenshot.png
# https://vanish.sh/f/a1b2c3d4e5f6.png
```

## Agent Workflows

Vanish is meant to be a distribution channel for generated artifacts, not a long-lived hosting platform.

Recommended routing for coding agents:

- Use `vanish-publish-site` when the artifact is a folder, browser demo, static report, or mini-site.
- Use `vanish-upload-files` when the artifact is a single file, screenshot, deck, PDF, spreadsheet, archive, or generated document.
- Use `vanish-connect-upgrade` for login, quota, retention, custom slugs, and API key issues.

The skills include a privacy gate. They should ask before publishing suspected secrets, credentials, customer data, private documents, source maps, or unreleased proprietary material.

## Publishing a product demo

This walkthrough requires a `vanish-cli` release that lists `--present` and
`--until` in `vanish site --help`. Version 0.1.24 is the planned release
that includes the full workflow. Check your installed CLI first.

```bash
vanish site --help
```

If either flag is missing, run `npm i -g vanish-cli@latest` and check again.
If the latest release still lacks either flag, wait for a compatible release.

Build the static output into `./demo` with `index.html` at its root. The CLI
requires `--root` on each publish. Use a team organization on Pro or Unlimited
for a tender that needs to stay live beyond 48 hours. Pick a stable channel
for the tender, such as `ao-orion`.

### Set up the CI key

An owner or admin uses their personal Vanish credential on a workstation to
create a service key for the team org. Replace `your-org` with its slug.

```bash
vanish keys create --org your-org --service --name tender-demo-ci --json
```

Store the returned `api_key` directly in your secret store and expose it to
CI as `VANISH_API_KEY`. The key already selects the org. In The Vibe Company's
Armada org, bind the org-scoped vault secret named `VANISH_API_KEY` in the
launch template's secrets. Use only the environment key in CI and agent
sandboxes. Never run `vanish login` in a sandbox. Check the org and plan
before publishing.

```bash
vanish status --json
```

### Publish, update, and roll back

Preflight the folder and inspect any warnings, blocked files, or errors
before sharing it.

```bash
vanish site ./demo --root index.html --dry-run --json --no-clipboard
vanish site ./demo --root index.html --channel ao-orion --present mobile --until 2027-06-30 --json --no-clipboard
```

Use link access for a buyer-facing demo and set `--until` past the award
date, within the plan's retention limit. The example expires at the end of
June 30, 2027 UTC. Vanish sends `X-Robots-Tag: noindex, nofollow, noarchive`
automatically. Anyone with the URL can open a link-access demo.

Save the returned `url` and `id`. Check the buyer's view in a signed-out
browser. On a desktop browser, mobile presentation can wrap the page in a
phone frame. Append `?frame=0` to open the raw page. Link preview bots get
the real page. A classic anti-clickjacking snippet that hides the body until
`self === top` can leave a blank iframe. Open the raw URL in that case.

After rebuilding `./demo`, rerun the same publish command to update the live
site in place. Keep the same org and channel. If the site expires or is
deleted, the next publish to the channel gets a new generated Vanish URL.
To recover an earlier build of the live site, list versions and choose the
number to restore. The following restores version 1 if it is still retained.

```bash
vanish sites versions ao-orion --json
vanish sites rollback ao-orion --to 1 --json
```

Rollback adds a deploy version at the same URL and keeps the current
presentation, routing, expiry, and access settings.

### Monitor the link

Set `DEMO_URL` to the published `url` (including the trailing slash),
`DEMO_ID` to its `id`, and `VANISH_API_URL` to the API origin
(`https://vanish.sh` for the hosted service). The two public health checks
report availability and remaining days without adding visits.

```bash
curl -fsS "${DEMO_URL}.vanish/health"
curl -fsS "${VANISH_API_URL}/sites/${DEMO_ID}/health"
vanish sites visits ao-orion --days 14 --json
```

See [Site visits](#site-visits) for which opens count. A new report has
`total: 0` and an empty `byDay` until a qualifying navigation. Health
returns HTTP 410 when the demo has expired or been deleted, and HTTP 404
for an unknown or draft site.

### Share a protected internal review

Build the internal version into `./review`. Publish it to its own channel
with a password supplied through the secret variable `REVIEW_PASSWORD`.
Share the password separately from the link.

```bash
printf '%s' "$REVIEW_PASSWORD" |
  vanish site ./review --root index.html --channel ao-orion-review --password-stdin --json --no-clipboard
```

Site and file gates (under `/f/`) return HTTP 401 with
`X-Vanish-Access: required` and `X-Vanish-Access-Mode` until the visitor signs
in. Gate form steps use `password-required` or `email-required` in the same
header. An available protected site's health
endpoint returns HTTP 200 with `status: "protected"`.

### Let reviewers choose a direction

Publish another static build to a separate channel in the same org. Put the
two published site IDs into `DEMO_ID` and `ALT_DEMO_ID`. Use the collection
URL returned by the second command to share both directions together.

```bash
vanish site ./alternative --root index.html --channel ao-orion-alt --present mobile --until 2027-06-30 --json --no-clipboard
vanish collection create "Orion directions" "$DEMO_ID" "$ALT_DEMO_ID" --label "Editorial" --label "Minimal" --json
```

### Use a custom domain route

If the org already has a verified route under its namespace or a custom
domain, attach it to the tender channel. This changes what the route serves.
Use a route reserved for this demo. To provision a new route, see
[Custom domains](#custom-domains) for the namespace, DNS, and TLS setup.

```bash
vanish domains attach orion.studio.example.com --channel ao-orion --json
```

Use the returned URL once the route is active. The hostname follows later
publishes and rollbacks on the same channel and supports `/.vanish/health`.

## Mini-Sites

Publish a folder:

```bash
vanish site ./demo --root index.html
# https://quiet-river-42.vanish.sh/
```

Publish Markdown as the root:

```bash
vanish site ./notes --root README.md
# https://silver-meadow-k9.vanish.sh/
```

Update an existing owned site:

```bash
vanish site ./demo --root index.html --update quiet-river-42
# keeps the same public URL and replaces the files
```

Use a paid-plan slug:

```bash
vanish site ./demo --root index.html --slug workshop-demo
# https://workshop-demo.vanish.sh/
```

Custom retention:

```bash
vanish site ./demo --root index.html --days 90
# Pro, up to 365 days
```

Keep a demo available until a calendar date:

```bash
vanish site ./demo --root index.html --slug tender-demo --until 2027-03-31
vanish sites extend tender-demo --until 2027-06-30
vanish sites ls --expiring 30 --json
```

`vanish sites extend` takes a channel, a site ID or a slug.

`--until` keeps the demo available through the end of that date in UTC,
including the final second. Vanish validates the date against your plan's retention limit (365 days from
now on Pro) and reports the latest permitted date if the request exceeds it.
Unlimited plans accept any future date or `--until never` to remove expiry.
`--days` remains available for relative expiration. Extending an active demo
keeps its URL. Before sharing, use link access for anonymous visitors. Vanish
serves the uploaded page unchanged, allows iframe embedding for link-access
sites, and sends a no-index header.

Vanish sends at most one expiry digest per paid organization each UTC day to
its owners and admins. A new 14-day or 2-day threshold triggers the digest,
which lists every durable site expiring in the next 14 days and its days
remaining. An explicit keep-until date, custom slug, channel, or attached
custom domain qualifies a site. Extending a durable site with `--until` or
`--days` starts a new reminder cycle. After deletion or
expiry, a different owner must wait 400 days from soft deletion to claim
the Vanish site hostname. The original owner can reclaim the slug immediately.

For automated monitoring, request `GET /sites/<id>/health` on the API host or
`GET /.vanish/health` on the demo hostname, including an attached custom
domain. Both are public, rate limited, and excluded from visit tracking.
The JSON fields are `ok`, `status`, `url`, `expiresAt`, and `daysLeft`.
Live and protected sites return HTTP 200, expired or deleted sites return
410. Drafts and unknown sites return the same 404. Days remaining round up
to a whole day. Protected pages return 401 with `X-Vanish-Access: required`
until the visitor signs in.

JSON output:

```bash
vanish site ./demo --root index.html --json
```

Returns non-breaking fields such as:

```json
{
  "url": "https://quiet-river-42.vanish.sh/",
  "id": "k8m2q9z4p1ad",
  "rootPath": "index.html",
  "size": 8120,
  "fileCount": 3,
  "expires": "2026-05-12T10:30:00.000Z",
  "expiresInHours": 48,
  "keepUntil": null,
  "tier": "free",
  "updateCommand": "vanish site ./demo --root index.html --update k8m2q9z4p1ad"
}
```

Publish and update (`vanish site --json`) and `vanish sites info --json`
include a top-level `keepUntil`. It is an ISO date (`YYYY-MM-DD`) with
`--until <date>`, an ISO UTC timestamp if saved as a timestamp, `"never"`
for explicit indefinite retention, or `null` when no keep-until value is set.

Agent-safe preflight:

```bash
vanish site ./demo --root index.html --dry-run --json --no-clipboard
```

Organization-scoped channels update the same URL while the site is live:

```bash
vanish site ./demo --root index.html --channel pr-42 --verify --json --no-clipboard
```

Protect an authenticated site with a shared password:

```bash
printf '%s' "$CLIENT_PREVIEW_PASSWORD" |
  vanish sites access pr-42 --mode password --password-stdin

# Restore normal link access
vanish sites access pr-42 --mode link
```

On Pro, restrict a site or file to specific people. Each visitor enters their email and receives a one-time code:

```bash
vanish site ./demo --root index.html --allow-email ana@acme.com --allow-email bo@acme.com
vanish sites access pr-42 --mode email --allow-email ana@acme.com
```

Files support the same protection, set atomically at upload:

```bash
printf '%s' "$CLIENT_PASSWORD" | vanish upload report.pdf --password-stdin
vanish upload deck.pdf --allow-email ana@acme.com
vanish files access https://vanish.sh/f/a1b2c3d4e5f6.pdf --mode link
```

Every access change signs out everyone who opened the link before. Protected files cannot be embedded in GitHub or Markdown previews.

Visitors see a neutral gate page (a small lock, "Protected page" / "Page protégée", no product name) in French or English from `Accept-Language`, in light or dark mode. Protected sites and files answer the first request the same way: HTTP `401` with `X-Vanish-Access: required` and `X-Vanish-Access-Mode: password` or `email`. Form steps after it keep `X-Vanish-Access: password-required` / `email-required`; the CLI accepts both. After 10 wrong passwords in 15 minutes a browser form gets the gate again with HTTP `429` and a "too many attempts" message; JSON clients (`Content-Type` or `Accept: application/json`) get `{"code":"rate_limit_exceeded"}`. The gate page sends `Content-Security-Policy: frame-ancestors 'self'` plus the platform hosts (`BASE_URL` and its subdomains), so a third-party page cannot frame the password or email form; the presentation showcase of the same site still can. Unlocked content keeps its usual headers.

### Presentation mode

A published site is just the site, on every device: no frame, no toolbar. A device frame is strictly opt-in, for the occasional mobile-app demo, and never shown on a phone.

**Per site**, with `--present` (default `none`): a laptop visitor sees the site inside a realistic device frame at device width, while a real phone opens it full screen with no frame. Requires login (any plan except anonymous); any member of the organization that owns the site can change it. Nothing sets a presentation implicitly: a publish or an update without `--present` keeps the stored value (`none` for a new site), and rollback keeps it too.

```bash
vanish site ./demo --root index.html --present mobile    # phone frame, 390x844
vanish site ./demo --root index.html --present tablet    # tablet frame, 820x1180
vanish site ./demo --root index.html --present desktop   # browser window, 1280-1440 wide
vanish sites present quiet-river-42 desktop              # change it later, no republish
vanish sites present tender-demo none                    # by channel; back to the plain page
vanish sites info quiet-river-42                         # Presentation: desktop
```

**Per link**, on any published site, with the `frame` query parameter. It wins over the stored setting, for that visit only:

| Link | Shows |
| --- | --- |
| `https://quiet-river-42.vanish.sh/?frame=mobile` | the page in a phone frame |
| `...?frame=tablet` | the page in a tablet frame |
| `...?frame=desktop` | the page in a browser window |
| `...?frame=0` | the plain page, even on a presented site (the older `?vanish-raw=1` still works but is never generated) |

Any other `frame` value (`?frame=3`) is the page's own parameter and is left alone. Sites published without an account are never framed: `?frame=<device>` is ignored there, as `--present` is. The parameter stays in the address bar while the visitor browses inside the frame (and across same-site `target="_top"` links), and is never passed to the framed page, so a demo that reads its own query string (`?tab=2&frame=mobile` frames `?tab=2`, byte for byte) works unchanged. A phone, a link preview or a protected site's gate gets the URL as it is; after the gate, the visitor returns to the same link, query string included.

How it is served (same URL, same host, so access cookies and custom domains just work):

- A top-level HTML navigation (`Sec-Fetch-Dest: document`, or no `Sec-Fetch-*` headers and `Accept: text/html`) of a framed page gets a small showcase page that embeds the same URL (without `frame=<device>`) in an iframe; the iframe request (`Sec-Fetch-Dest: iframe`) gets the real page. Scripts, styles, images and `fetch()` calls are never wrapped. When the showcase is itself framed by another tool, that frame gets the real page too.
- The showcase shows only the device with the page on a neutral background: no toolbar, no device switcher, no QR code. It loads no external resources and never shows the product name in its own wording; the desktop frame's address field shows the full host and path, like a browser.
- Phones (and tablets, except for `mobile`) get the page directly, whatever the setting or the link. Bots, link previews (Slack, Teams, Outlook, WhatsApp...), mail scanners and headless browsers get the page too (the same agent list as visit counting), so unfurls keep the page's title and preview image.
- A browser window too small for the frame (short side up to 500 px, touch screens up to 1100 px for `tablet`/`desktop`, or at most 820 px wide for `tablet`) shows the page full-bleed with no frame.
- The address bar follows in-frame navigation, including hash routes such as `#e=ecran`, so a copied deep link reopens on the same screen.
- The access gate comes first: a protected site shows its gate, then returns to the same URL (query string included) and the showcase.
- The framed page runs in a sandboxed iframe that allows scripts, same-origin access, forms, popups, modals, downloads and user-clicked `target="_top"` links, but blocks scripted top navigation, so frame-busting code (`if (top !== self) top.location = ...`) stays inside the frame instead of reloading the showcase. As a second safety net, a third scripted load of the showcase within 3 seconds in the same tab shows the page with `?frame=0` for that navigation only. Loads that follow a click or Enter in the framed page (such as `target="_top"` links), reloads and history moves are not counted.
- A page that hides itself when framed (the classic anti-clickjacking snippet: `body{display:none}` until `self === top`) would leave a blank screen. When the framed page's `<html>` or `<body>` computes to `display:none` or `visibility:hidden` after it loads and the page has an inline frame-busting script (`top.location`, `self !== top`, `window.top != window.self`...), the showcase switches to the page itself with `?frame=0` at once. Without such a script it waits until the page has stayed hidden for 4 seconds, so a loader that hides the page for a moment stays framed. Only that page view leaves the frame; the next page gets the showcase again.
- The page is looked up before the showcase is sent: only an existing HTML page answered with 200 is framed, so a missing page is a plain 404.
- A site whose service worker answers navigations cache-first may show without the frame on later visits, because the worker serves the cached page before the request reaches Vanish.
- Site visits count the showcase page as the visit; the framed page loads and the showcase's own switch to `?frame=0` (a same-origin navigation) are not counted again. A `?frame=0` link opened from elsewhere (typed, bookmarked, from mail or chat) counts normally. SPA fallback routes are framed too; custom 404 pages never are.
- The showcase sends the same `noindex` and `no-referrer` headers as the site, `Cache-Control: private, no-store`, and never `X-Frame-Options`. HTML pages that can be framed (a stored presentation or a `?frame=<device>` link) add `Vary: Sec-Fetch-Dest`.

### Custom domains

Pro accounts can reserve one permanent Vanish namespace, then publish up to 20
site routes below it:

```bash
vanish domains reserve studio

vanish site ./portfolio \
  --root index.html \
  --channel portfolio \
  --domain portfolio.studio.vanish.sh
```

DNS is managed by Vanish for these routes. Each child hostname gets its own TLS
certificate, while the namespace remains reserved independently of site
expiration.

Pro accounts can also attach one custom subdomain to a stable channel:

```bash
vanish domains add studio.example.com --channel homepage
# Add the CNAME/TXT records printed by the command
vanish domains verify studio.example.com
```

A verified custom domain reserves every hostname below it for the organization
that owns it. That organization can publish routes on direct children. A
standalone custom domain always uses TXT certificate validation, even when its
CNAME already points to Vanish.

To publish per-demo hostnames, first verify the parent custom domain. Then add
one DNS-only wildcard CNAME from `*.studio.example.com` to
`fallback.vanish.sh`. Keep the parent domain's own CNAME in place. Once the
wildcard resolves, publish a direct child from the organization that owns the
parent:

```bash
vanish site ./portfolio \
  --root index.html \
  --channel portfolio \
  --domain portfolio.studio.example.com \
  --verify
```

Vanish provisions an HTTPS certificate for each child automatically. Once the
CLI says `no DNS change needed, activating`, use `vanish domains verify
portfolio.studio.example.com` to check for `active`. If the wildcard CNAME has
yet to propagate, the CLI can show DNS records. Run verification again after
the wildcard resolves.

Every hostname follows its channel across updates. Domain lifecycle commands:

```bash
vanish domains ls
vanish domains attach portfolio.studio.example.com --channel another-preview
vanish domains rm portfolio.studio.example.com
vanish domains release
```

Custom domains support subdomains. Apex domains such as `example.com` are
intentionally rejected. A parent domain or Vanish namespace cannot be removed
until all of its child routes have been removed.

Lifecycle commands:

```bash
vanish sites ls --json
vanish sites info quiet-river-42 --json
vanish sites verify quiet-river-42 --json
printf '%s' "$PREVIEW_PASSWORD" | vanish sites verify quiet-river-42 --password-stdin --json
vanish sites versions quiet-river-42 --json
vanish sites rollback quiet-river-42
vanish sites rollback quiet-river-42 --to 1
vanish sites extend quiet-river-42 --days 90 --json
vanish sites rm quiet-river-42 --json
```

### Deploy history and rollback

Every authenticated publish or replacement publish snapshots the site's file manifest into version history (Free retains the latest 3 versions; Pro retains the latest 20 versions; Unlimited retains the latest 50 versions; anonymous sites keep 0 versions and behave as single-shot ephemeral publishes). Pass an optional `--label` when publishing or updating:

```bash
vanish site ./demo --root index.html --channel tender-demo --label "v1 initial"
vanish site ./demo --root index.html --channel tender-demo --label "v2 après retours"
vanish sites versions tender-demo
vanish sites rollback tender-demo          # rolls back to the previous version at the same URL
vanish sites rollback tender-demo --to 1   # rolls back to an explicit version number
```

API endpoints:

- `GET /sites/:id/versions` lists retained versions newest-first, along with `currentVersion`, `versionsKept`, and `versionsBytes`.
- `POST /sites/:id/versions/:number/rollback` atomically restores the files and root path of version `N` at the same URL, leaving access policy and settings intact, and appends a new version entry labelled `"rollback of N"`.
- `POST /sites/:id/publish` and `POST /sites/:id/replacements/:draftId/publish` accept an optional `label` string (up to 200 characters).

Storage accounting and scope:

- Retained versions count toward account storage **only for objects not shared with the live site** (deduplicated per unique R2 object). Per-site non-live version storage is exposed as `versionsBytes` on `GET /sites/:id` and `GET /sites/:id/versions`, and included in `GET /me` (`stats.site_versions_bytes` and `stats.total_bytes`).
- When a publish or rollback exceeds the tier's retained version count, older versions are pruned and only R2 objects no longer referenced by the live site or any retained version are deleted. Deleting or expiring a site removes all of its retained versions and objects.
- Settings (presentation, routing) are per site, not per version, in v1.

### Static routing

Mini-sites try the exact file first, followed by the first matching rewrite, a
directory's `index.html`, and an extensionless HTML file such as `incident.html`
for `/incident`. A request for `/docs` redirects to `/docs/` with status 308 when
the directory has an index. With SPA fallback enabled, unresolved paths serve
the configured root file with status 200. Otherwise, Vanish serves the site's
`404.html` or a minimal HTML error page with status 404. Clients can request a
JSON error with `Accept: application/json`.

Sites published before static routing keep their exact URLs until they are
republished or their routing settings are edited.

Put an optional `vanish.json` at the root of the folder you publish:

```json
{
  "cleanUrls": true,
  "spa": false,
  "rewrites": [
    { "source": "/tablette/*", "destination": "/index.html" },
    { "source": "/projects/:name", "destination": "/project.html" }
  ],
  "notFound": "errors/404.html"
}
```

`vanish.json` and `vercel.json` are excluded from the published site. Rewrite sources support up
to one trailing `*` and named single-segment parameters such as `:name`.
Destinations are fixed paths to uploaded files. Use `/` for the configured root.
Publishing returns HTTP 400 if a rewrite destination or the configured error page is missing.

When there is no `vanish.json`, the CLI imports `rewrites` and `cleanUrls` from
`vercel.json` and reports the imported settings on stderr. A final catch-all to
`/index.html` enables SPA fallback when `index.html` is the configured root.
Use the supported path syntax in `vanish.json` for other regex-style rules.
The flags `--spa`,
`--no-clean-urls`, and `--not-found <path>` override the corresponding config
values. Use `vanish site ./demo --root index.html --dry-run --json` to see the
effective configuration in the `routing` field.

### Site visits

```bash
vanish sites visits pr-42
vanish sites visits <site-id> --days 14 --json
```

Owners can see approximate counts of successful top-level HTML requests from
the CLI or `GET /sites/:id/visits?days=30`. The report counts visits by UTC day
and device class (mobile, tablet, desktop, other). It defaults to 30 days and
caps the daily counts at 7 days on Free and 400 days on Pro, including today.
The JSON response includes `daysRequested` and `daysApplied`. The CLI text
output shows the applied window when the plan caps the request.
The CLI checks for a channel in the active organization first, then tries the
reference as a site ID or slug.
Days with no visits are omitted from the JSON `byDay` array. The first and last
timestamps cover the lifetime of the site. The `GET /sites` list includes a
`visits` summary with a total for the tier's full window and the last visit time.
Anonymous sites have no visit reporting.

Each qualifying request can count again when someone reloads. Cached opens
may be missed, and device classes are inferred. Visit counts require the
browser's `Sec-Fetch-Dest: document` header, which excludes iframe embeds.
Filters also exclude recognized bots, link previews, mail scanners,
prefetch and prerender requests, requests without a user agent, the
presentation showcase's own same-origin fallback to `?frame=0`, probes marked with `X-Vanish-Probe: 1`, and requests carrying the
owner's API key. Visit statistics store only aggregate counts and first/last
timestamps, with no cookies, IP addresses, user agents, or referrers. Cleanup
removes daily aggregates older than 400 days and all visit data for deleted sites.

### Site settings API

Sites support an optional `settings` object that survives site replacements (keyed by site ID) and is returned on site JSON responses (`GET /sites/:id`, `GET /sites`, `PATCH /sites/:id`, `GET /sites/channels/:channel`, `GET /sites/:id/files`, `POST /sites`, `POST /sites/:id/publish`, and `POST /sites/:id/replacements/:draftId/publish`):

```json
{
  "presentation": "none",
  "cleanUrls": true,
  "spaFallback": false,
  "rewrites": [],
  "notFoundPath": null,
  "keepUntil": null
}
```

- `presentation`: `"none"` | `"mobile"` | `"tablet"` | `"desktop"` (default `"none"`)
- `cleanUrls`: boolean (default `true`)
- `spaFallback`: boolean (default `false`)
- `rewrites`: array of `{ "source": "/...", "destination": "/..." }` rules (up to 100, default `[]`)
- `notFoundPath`: relative site file path (e.g. `"404.html"`) or `null` (default `null`)
- `keepUntil`: future ISO-8601 date (`YYYY-MM-DD`) or UTC timestamp that updates site expiry. Unlimited sites can use `"never"` to remove expiry. Use `null` to clear the setting and retain the current expiration (default `null`).

`POST /sites`, `POST /sites/:id/publish`, and `POST /sites/:id/replacements/:draftId/publish` accept an optional `settings` object. Authenticated owners can update settings directly with `PATCH /sites/:id/settings`:

```bash
curl -X PATCH https://vanish.sh/sites/<id-or-slug>/settings \
  -H "Authorization: Bearer $VANISH_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"presentation":"mobile","spaFallback":true}'
# {"siteId":"<id>","settings":{"presentation":"mobile","cleanUrls":true,"spaFallback":true,"rewrites":[],"notFoundPath":null,"keepUntil":null}}
```

Unknown keys or invalid values are rejected with HTTP `400` and a stable error `code` (`unknown_settings_key`, `invalid_settings`, `invalid_presentation`, `invalid_clean_urls`, `invalid_spa_fallback`, `invalid_rewrites`, `invalid_not_found_path`, `invalid_keep_until`). Tier-gated settings (`presentation` other than `"none"` on anonymous sites, or `keepUntil` beyond the tier's maximum retention of 24 hours / 48 hours / 365 days) are rejected at write time with HTTP `403` (`presentation_not_available`, `keep_until_exceeds_retention`). Passing `settings` to `PATCH /sites/:id` or `POST /sites/:id/replacements` returns HTTP `400` (`use_settings_endpoint`). Sites without a settings row return the defaults above.

### Collections

Compare several owned mini-sites side by side on a single gallery URL with live scaled thumbnails, labels, per-site device framing, and a keyboard-navigable compare view (`←`/`→`, `1`–`9`, `Esc`):

```bash
vanish collection create "Directions FT" siteA siteB siteC --label "Editorial" --label "Minimal" --label "Swiss"
# https://amber-atlas-k9.vanish.sh/

# Pro custom slug (shared slug namespace with sites)
vanish collection create "Directions FT" siteA siteB --slug directions-ft --json

# Manage collections
vanish collection ls --json
vanish collection add directions-ft siteD --label "Bold"
vanish collection rm directions-ft siteB
vanish collection delete directions-ft
```

In `vanish collection create` and `vanish collection add`, refer to sites
by channel, ID, slug, or URL. A matching channel in the active organization
takes precedence over a site ID or slug with the same name. For direct API
requests, supply a site ID, slug, or URL in `POST /collections` or the `add`
field of `PATCH /collections/:id`. Unknown sites and sites outside the active
organization both return HTTP 404 with `site_not_found`.

Collections require authentication, belong to the active organization, and can only include published sites owned by that organization (up to 24 sites per collection; up to 3 active collections on Free, 50 on Pro, and 1,000 on Unlimited). Protected member sites appear as locked cards linking to each site's own gate, expired member sites render as expired cards, empty collections expire after 24 hours, and non-empty collections expire (`410`) when their last site expires. Deleted or expired collection slugs remain tombstoned for other organizations for 30 days.

API endpoints: `POST /collections`, `GET /collections`, `GET /collections/:id`, `PATCH /collections/:id` (`title`, `slug`, `sites`, `add`, `remove`, `reorder`, `labels`), and `DELETE /collections/:id`.

## File Uploads

```bash
vanish upload screenshot.png
# https://vanish.sh/f/a1b2c3d4e5f6.png

vanish upload report.pdf --days 90
# Pro
```

Output formats:

```bash
vanish upload image.png --md
vanish upload data.json --json
vanish upload file.png --no-clipboard
vanish upload file.png --idempotency-key retry-safe-123 --json --no-clipboard
```

Authenticated file uploads can be deleted from the CLI:

```bash
vanish rm a1b2c3d4e5f6
```

Share several related files behind one public URL:

```bash
vanish bundle report.pdf screenshot.png logs.txt --json --no-clipboard
```

## Account

```bash
vanish login       # GitHub OAuth, saves API key
vanish whoami      # show username and tier
vanish status      # show storage usage and limits
vanish ls          # list file uploads
vanish rm <id>     # delete a file upload
vanish sites ls    # list mini-sites
vanish keys ls     # list API keys
vanish keys create --name agent-ci
vanish keys revoke <prefix>
vanish upgrade     # Pro: 10 GB for 10 EUR/month
vanish update      # update the CLI to the latest version
```

## Organizations

Sites, files, bundles, channels, domains, API keys and the plan belong to an
organization. Every account has a personal org (`~<user id>`); team orgs share
one plan, one storage quota, one rate limit and one set of sites, so any member
can update or delete a site a colleague published. `user_id` stays on every
resource as "created by".

| Role | Publish, update, delete sites/files | Invite, manage members and keys, billing |
|---|---|---|
| `owner` | Yes | Yes (only owners grant `owner`; the last owner cannot leave) |
| `admin` | Yes | Yes (cannot touch owners) |
| `member` | Yes | No |

### Organization CLI

```bash
vanish org ls
vanish org create acme --name Acme
vanish org use acme
vanish org members          # or pass a slug explicitly
vanish org invite ana --role member
vanish org accept <token>   # run by the recipient
vanish org role ana admin --org acme
vanish org remove ana --org acme
vanish keys create --org acme --service --name agent-ci
vanish status
```

These commands support `--json`. Share the printed `vanish org accept`
command privately with the invitee. For member commands, `--org <slug>`
overrides the default target. Without it, an environment key uses its
bound org and a local login uses its saved selection.

`vanish org remove` and `vanish org role` ask for confirmation in a
terminal. Pass `--yes` in non-interactive scripts. A successful
`vanish org remove --yes --json` returns
`{"ok":true,"org":"acme","user_id":"<user-id>"}`.
A successful role change returns `{"member":{...}}`.

`vanish org use` saves the selection in `~/.config/vanish/config.json` and
updates the dashboard's active org. With a local login, the CLI reuses a
personal key bound to the selected org. Use `vanish org use personal` to
switch back. `VANISH_ORG` overrides the saved selection for a single process.
Run `vanish org use <slug>` once for each team you want to select this way
with a local login. The CLI revokes its cached org keys on logout.

Give CI and agent sandboxes the service key as a secret `VANISH_API_KEY`.
The CLI prints the key only when it is created. The key selects its org
without a login or config file. If you also set `VANISH_ORG`, it must match
the supplied key for resource commands. Text output identifies the team org
on site and file commands. JSON output keeps its existing shape.

API (Bearer key):

```bash
GET    /orgs                              # your orgs, roles, current one
POST   /orgs              {"slug":"acme","name":"Acme"}
GET    /orgs/:slug                        # org + members (members only)
GET    /orgs/:slug/members
POST   /orgs/:slug/invites {"github_username":"ana","role":"member"}  # or "email"; returns a one-time token
POST   /orgs/invites/accept {"token":"vnsi_..."}
PATCH  /orgs/:slug/members/:userId {"role":"admin"}
DELETE /orgs/:slug/members/:userId        # remove, or leave with your own id
POST   /me/org            {"org":"acme"}  # switch the org used by web/dashboard sessions ("personal" to go back)
POST   /keys              {"org":"acme"}  # key bound to an org (default: the active org)
POST   /keys              {"org":"acme","kind":"service"}  # owner/admin: org key that survives its creator leaving
GET    /keys?org=acme                     # owner/admin: every key bound to the org
GET    /me                                # includes "org" (active) and "orgs"
```

A key acts for the org it is bound to; dashboard sessions follow `POST /me/org`.
Removing a member revokes their personal keys bound to that org; service keys
keep working and act as a `member`. Resources of another org answer `404`.
One user cannot reuse the same channel name in two orgs.

The `unlimited` plan is assigned by ops only (never sold): no total storage
cap, 5 GB per file, 50,000 files per site, no forced expiry, 50 retained deploy
versions, 5,000 requests per hour, and 500 custom domains / domain routes. Org
slugs listed in the `UNLIMITED_ORG_SLUGS` worker var (default `tvc`, The Vibe
Company) are always unlimited.

## Tiers

Subscriptions belong to an organization (your personal org or a team org): upgrading an organization to Pro gives every member of that org Pro limits under one shared quota and one subscription. Org owners and admins manage billing with `POST /billing/checkout` and `POST /billing/portal` (targeting the active org or an explicit `org` parameter). The `Unlimited` plan is ops-assigned only (never billed through Stripe).

| | Anonymous | Free | Pro | Unlimited (ops-assigned) |
|---|---|---|---|---|
| Account needed | No | GitHub login | GitHub login | GitHub login |
| Mini-sites | Static folders | Static folders | Static folders | Static folders |
| Site URL | Readable random | Readable random | Random or custom slug | Random or custom slug |
| Domain identity | No | No | 1 `vanish.sh` namespace + 1 custom subdomain | 1 `vanish.sh` namespace + up to 500 custom subdomains |
| Site domain routes | No | No | Up to 20 below owned namespaces | Up to 500 below owned namespaces |
| Password protection (sites and files) | No | Yes | Yes | Yes |
| Email allowlist (one-time code) | No | No | Yes | Yes |
| Site limits | 300 MB, 100 files | 500 files, within 50 MB total | 5,000 files, within 10 GB total | 50,000 files, no total cap |
| Deploy versions kept | 0 (none) | 3 | 20 | 50 |
| File uploads | Images only | All except executables | All except executables | All except executables |
| Max file size | 300 MB | 50 MB | 1 GB | 5 GB |
| Total storage | Ephemeral only | 50 MB per org | 10 GB per org | Unlimited |
| Retention | 24 hours | 48 hours | 30 days, up to 365 | No forced expiry (optional) |
| Rate limit | 10/hour | 50/hour per org | 500/hour per org | 5,000/hour per org |
| Price | Free | Free | 10 EUR/month per org | Not sold (ops-assigned) |

## Configuration

Config is read in this order:

1. CLI flags
2. Environment variables (`VANISH_API_KEY`, `VANISH_API_URL`, `VANISH_ORG`)
3. Config file (`~/.config/vanish/config.json`)
4. Defaults

## Development

To test the CLI from source, install the repository's npm dependencies.
From the repository root, build the CLI and define `vanish` for your Bash
session. The function still works after switching to a demo directory.

```bash
npm ci
npm run build --workspace=vanish-cli
VANISH_CLI="$PWD/packages/cli/dist/index.js"
vanish() { node "$VANISH_CLI" "$@"; }
```

See [AGENTS.md](AGENTS.md#development) for the local Worker setup.

## Self-Hosting

### Service metrics

The existing Hono backend (`packages/worker/src/index.ts`) exposes
`GET /api/stats`, authenticated only by `Authorization: Bearer <STATS_TOKEN>`.
It returns integer counts for `total_users`, `new_users_1d`, `new_users_7d`,
`active_users_1d`, and `active_users_7d`. Missing/empty configuration returns
503; missing/incorrect authorization returns 401. Responses are not cached.
The endpoint serves the configured `BASE_URL` hostname and its `www` alias;
published site hosts keep ownership of their `/api/stats` asset paths.

The canonical store is D1 `users` (`packages/worker/src/db/schema.sql`). All
rows count; there is no existing deleted/test/anonymous-account filter.
Anonymous uploads do not create users. New users use `users.created_at`.
Active users are distinct users with `api_keys.last_used_at` in the window,
updated by `src/middleware/auth.ts` on successful authenticated requests.
Multiple keys count once; revoked keys retain their historical activity.
Windows include both endpoints, from 24 hours / 7 days before one UTC request
time through that time. Account creation and `updated_at` are not activity.
Anonymous traffic and logins without a subsequent authenticated request do
not count as active; this is authenticated API/dashboard usage, not all visits.

Production ENV NEEDS: set **STATS_TOKEN as a Cloudflare Worker secret** on
`vanish-worker`, in the account selected by the GitHub Actions
`CLOUDFLARE_ACCOUNT_ID` repository secret. From `packages/worker`, run
`npx wrangler secret put STATS_TOKEN` with that account selected. Do not put
the value in Wrangler vars, browser configuration, or source control.
`wrangler.toml` binds this Worker to D1 `vanish-db`; `.github/workflows/ci.yml`
deploys it on main pushes, and `release.yml` supports manual deployments.
These workflows do not provision STATS_TOKEN; set it separately before use.

The repository configures `BASE_URL=https://vanish.sh`, with no configuration
for `getvanish.app` or `vanish.so`. Their hosting/account ownership and routing
to this backend cannot be established from this repo. To expose this endpoint
at `https://getvanish.app/api/stats`, its operator must confirm that this is
the intended user store and route that path to this Worker (or identify the
correct backend). Setting the Worker secret alone does not establish routing.

vanish runs on Cloudflare Workers + R2 + D1. To self-host:

1. Clone this repo
2. Create a Cloudflare account
3. Create an R2 bucket and D1 database
4. Update `packages/worker/wrangler.toml` with your IDs
5. Deploy:

```bash
cd packages/worker
wrangler d1 migrations apply vanish-db --remote
wrangler deploy
```

For production mini-site URLs, route `*.your-domain` to the Worker. Local development uses path URLs like `http://localhost:8787/s/<site-id>/`.

Set `SELF_HOSTED=true` and `DEFAULT_TIER=pro` to give newly authenticated users Pro access without billing.

Uploads are streamed through the Worker and require an accurate `Content-Length` header. Configure the Cloudflare zone's maximum upload size to cover the enabled tier limits (at least 300 MB for anonymous uploads and 1 GB for Pro).

Product events are disabled by default. Set `PRODUCT_EVENTS=true` to record privacy-light funnel events without filenames, paths, tokens, keys, or content.

Password protection requires a secret of at least 32 characters:

```bash
wrangler secret put ACCESS_SESSION_SECRET
```

Email allowlists also send one-time codes through [Resend](https://resend.com). Verify the sending domain in Resend, set `ACCESS_EMAIL_FROM` in `wrangler.toml`, and add the API key:

```bash
wrangler secret put RESEND_API_KEY
```

Without it, setting email access returns `503 email_access_unavailable`; password protection keeps working.

Managed custom domains use Cloudflare for SaaS. Configure the Worker with:

```bash
wrangler secret put CLOUDFLARE_API_TOKEN
wrangler secret put CLOUDFLARE_ZONE_ID
```

`CUSTOM_DOMAIN_FALLBACK_HOST` defaults to `fallback.vanish.sh` in
`wrangler.toml`; change it for another installation before deploying.

For the hosted GitHub Actions deployments, configure these repository secrets
before merging:

- `VANISH_ACCESS_SESSION_SECRET`
- `RESEND_API_KEY` (optional; enables email allowlists)

`CLOUDFLARE_CUSTOM_HOSTNAMES_API_TOKEN` is recommended as a least-privilege
token with zone-read and custom-hostname permissions. Until it is set,
deployment uses the existing `CLOUDFLARE_API_TOKEN` and resolves the zone ID
automatically.

The fallback hostname must already be configured as the Cloudflare for SaaS
fallback origin. Without these values, the domain API returns
`domain_provisioning_unavailable`; ordinary Vanish URLs remain functional.

## Architecture

```text
CLI (npm)  --HTTPS-->  Cloudflare Worker (Hono)
                            |-- D1 (users, uploads, sites metadata, optional product events)
                            |-- R2 (files and site assets)
                            `-- Cron (cleanup expired uploads/sites)
```

## License

MIT
