#!/usr/bin/env node
/**
 * Seeds a local `npm run dev:worker` instance for the dashboard end-to-end
 * check (dashboard.e2e.mjs). Not part of `npm test`.
 *
 *   cd packages/worker
 *   npx wrangler d1 migrations apply vanish-db --local
 *   npx wrangler dev --port 8787 --var BASE_URL:http://localhost:8787 &
 *   node test/e2e/seed-dashboard.mjs   # prints the dashboard key as JSON
 *
 * Creates alice (Pro personal space) owning the team org "tvc" (forced to the
 * unlimited plan by UNLIMITED_ORG_SLUGS), bob as a tvc member, three published
 * sites in alice's personal space (one with three versions and 30 days of
 * visits by device) and one site in tvc.
 */
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const API = process.env.VANISH_API_URL || 'http://localhost:8787';
const workerDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const repoDir = resolve(workerDir, '..', '..');
const work = mkdtempSync(join(tmpdir(), 'vanish-dash-'));

const key = () => 'vnsh_' + randomBytes(32).toString('base64url').slice(0, 43);
const sha = (s) => createHash('sha256').update(s).digest('hex');
const q = (s) => `'${String(s).replace(/'/g, "''")}'`;

function sql(statements) {
  const file = join(work, `seed-${Date.now()}.sql`);
  writeFileSync(file, statements.join('\n'));
  execFileSync('npx', ['wrangler', 'd1', 'execute', 'vanish-db', '--local', '--file', file], { cwd: workerDir, stdio: 'pipe' });
}

const alice = { id: 'u_alice', key: key(), cli: key() };
const bob = { id: 'u_bob', key: key() };
sql([
  `INSERT INTO users (id, github_id, email, github_username, tier) VALUES ('u_alice', 1001, 'alice@example.com', 'alice', 'pro');`,
  `INSERT INTO users (id, github_id, email, github_username, tier) VALUES ('u_bob', 1002, 'bob@example.com', 'bob', 'free');`,
  `INSERT INTO api_keys (key_hash, user_id, key_prefix, name, source) VALUES (${q(sha(alice.key))}, 'u_alice', ${q(alice.key.slice(0, 15))}, 'browser', 'web');`,
  `INSERT INTO api_keys (key_hash, user_id, key_prefix, name, source) VALUES (${q(sha(bob.key))}, 'u_bob', ${q(bob.key.slice(0, 15))}, 'browser', 'web');`,
  `INSERT OR IGNORE INTO orgs (id, slug, name, plan, personal) VALUES ('org_tvc', 'tvc', 'The Vibe Company', 'unlimited', 0);`,
  `INSERT INTO org_members (org_id, user_id, role) SELECT id, 'u_alice', 'owner' FROM orgs WHERE slug = 'tvc' UNION ALL SELECT id, 'u_bob', 'member' FROM orgs WHERE slug = 'tvc';`,
]);

function page(dir, title, color) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'index.html'), `<!doctype html><html><head><meta name="viewport" content="width=device-width"><title>${title}</title></head>
<body style="margin:0;font-family:system-ui;background:${color};color:#fff;display:grid;place-items:center;min-height:100vh"><main style="text-align:center"><h1 style="font-size:3rem;margin:0">${title}</h1><p>Seeded demo for the dashboard check</p></main></body></html>`);
  return dir;
}

function publish(dir, extra, apiKey) {
  const out = execFileSync('npx', ['tsx', 'packages/cli/src/index.ts', 'site', dir, '--root', 'index.html', '--json', '--no-clipboard', ...extra], {
    cwd: repoDir,
    env: { ...process.env, VANISH_API_URL: API, VANISH_API_KEY: apiKey },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).toString();
  return JSON.parse(out.slice(out.indexOf('{')));
}

async function api(path, apiKey, init = {}) {
  const res = await fetch(API + path, { ...init, headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', ...(init.headers || {}) } });
  return res.json();
}

// Alice's personal space (Pro).
const launch = publish(page(join(work, 'launch-v1'), 'Launch v1', '#1d4ed8'), ['--slug', 'launch-deck'], alice.key);
publish(page(join(work, 'launch-v2'), 'Launch v2', '#15803d'), ['--update', launch.id], alice.key);
publish(page(join(work, 'launch-v3'), 'Launch v3', '#b45309'), ['--update', launch.id], alice.key);
const portfolio = publish(page(join(work, 'portfolio'), 'Portfolio', '#7c3aed'), [], alice.key);
publish(page(join(work, 'pricing'), 'Pricing test', '#be123c'), [], alice.key);
await api(`/sites/${portfolio.id}/settings`, alice.key, { method: 'PATCH', body: JSON.stringify({ spaFallback: true, rewrites: [{ source: '/docs/*', destination: '/index.html' }] }) });

// 30 days of visits by device for the launch site.
const rows = [];
for (let i = 0; i < 30; i++) {
  const day = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
  const wave = Math.round(8 + 6 * Math.sin(i / 3));
  const counts = { mobile: wave + (i % 4), tablet: Math.max(0, Math.round(wave / 4) - (i % 3)), desktop: Math.round(wave * 1.3), other: i % 6 === 0 ? 1 : 0 };
  for (const [device, visits] of Object.entries(counts)) {
    if (visits > 0) rows.push(`(${q(launch.id)}, ${q(day)}, ${q(device)}, ${visits})`);
  }
}
sql([
  `INSERT INTO site_visits (site_id, day, device, visits) VALUES ${rows.join(', ')};`,
  `INSERT INTO site_visit_marks (site_id, first_visit_at, last_visit_at) VALUES (${q(launch.id)}, datetime('now', '-30 days'), datetime('now', '-2 hours'));`,
]);

// A site in the tvc org (unlimited plan).
await api('/me/org', alice.key, { method: 'POST', body: JSON.stringify({ org: 'tvc' }) });
const tvcSite = publish(page(join(work, 'tvc'), 'TVC handbook', '#0f766e'), [], alice.key);
await api('/me/org', alice.key, { method: 'POST', body: JSON.stringify({ org: 'personal' }) });

console.log(JSON.stringify({ api: API, aliceKey: alice.key, bobKey: bob.key, launch: launch.id, portfolio: portfolio.id, tvcSite: tvcSite.id }, null, 2));
