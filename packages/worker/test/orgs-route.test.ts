import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index.js';
import { hashApiKey } from '../src/lib/api-key.js';
import type { Env, OrgPlan, OrgRole, Tier } from '../src/types.js';
import { createSqliteD1 } from './helpers/sqlite-d1.js';

const MB = 1024 * 1024;
const GB = 1024 * MB;

// Personal keys (bound to each user's personal org).
const ANA = 'vnsh_ana_personal_key';
const BEN = 'vnsh_ben_personal_key';
const CY = 'vnsh_cy_personal_key';
// Keys bound to the shared "acme" org.
const ANA_ACME = 'vnsh_ana_acme_key';
const BEN_ACME = 'vnsh_ben_acme_key';

describe('organizations', () => {
  let env: Env;
  let sqlite: DatabaseSync;
  let pending: Promise<unknown>[];

  beforeEach(async () => {
    const db = createSqliteD1();
    sqlite = db.sqlite;
    pending = [];
    env = {
      DB: db.d1,
      BUCKET: new MemoryBucket() as unknown as R2Bucket,
      BASE_URL: 'http://localhost:8787',
      SELF_HOSTED: 'false',
      DEFAULT_TIER: 'free',
    };

    await seedUser('ana', 'free', ANA, { email: 'ana@example.com' });
    await seedUser('ben', 'free', BEN, { email: 'ben@example.com' });
    await seedUser('cy', 'free', CY, { email: 'cy@example.com' });
    seedOrg('org_acme', 'acme', 'pro', [['ana', 'owner'], ['ben', 'member']]);
    await seedKey(ANA_ACME, 'ana', 'org_acme');
    await seedKey(BEN_ACME, 'ben', 'org_acme');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    sqlite.close();
  });

  it('lets any member list, update in place and delete a site a colleague published; outsiders get 404', async () => {
    const site = await publishSite(ANA_ACME, { 'index.html': '<h1>v1</h1>' }, { channel: 'demo' });
    expect(siteRow(site.id)).toMatchObject({ user_id: 'ana', org_id: 'org_acme' });

    // B (member) sees it in the org listing, by id and by channel.
    const listed = await json(await api(BEN_ACME, '/sites'));
    expect(listed.sites.map((s: { id: string }) => s.id)).toEqual([site.id]);
    expect((await api(BEN_ACME, `/sites/${site.id}`)).status).toBe(200);
    expect((await json(await api(BEN_ACME, '/sites/channels/demo'))).site.id).toBe(site.id);

    // Personal org listings stay separate.
    expect((await json(await api(ANA, '/sites'))).sites).toEqual([]);

    // A user outside the org cannot see or touch it.
    expect((await api(CY, `/sites/${site.id}`)).status).toBe(404);
    expect((await api(CY, `/sites/${site.id}/files`)).status).toBe(404);
    expect((await api(CY, `/sites/${site.id}/settings`, { method: 'PATCH', body: { presentation: 'mobile' } })).status).toBe(404);
    expect((await api(CY, `/sites/${site.id}`, { method: 'PATCH', body: { rootPath: 'index.html' } })).status).toBe(404);
    expect((await api(CY, `/sites/${site.id}/replacements`, {
      method: 'POST',
      body: { rootPath: 'index.html', fileCount: 1, totalBytes: 11 },
    })).status).toBe(404);
    expect((await api(CY, `/sites/${site.id}/access`)).status).toBe(404);
    expect((await api(CY, `/sites/${site.id}`, { method: 'DELETE' })).status).toBe(404);
    expect((await api(CY, '/sites/channels/demo')).status).toBe(404);
    expect((await json(await api(CY, '/sites'))).sites).toEqual([]);

    // B replaces the content in place: same id, same URL.
    const draft = await json(await api(BEN_ACME, `/sites/${site.id}/replacements`, {
      method: 'POST',
      body: { rootPath: 'index.html', fileCount: 1, totalBytes: 11 },
    }));
    expect((await uploadSiteFile(BEN_ACME, draft.id, draft.token, 'index.html', '<h1>v2</h1>')).status).toBe(200);
    const published = await api(BEN_ACME, `/sites/${site.id}/replacements/${draft.id}/publish`, {
      method: 'POST',
      headers: { 'X-Site-Token': draft.token },
      body: {},
    });
    expect(published.status).toBe(200);
    expect(await (await request(`/s/${site.id}/`)).text()).toBe('<h1>v2</h1>');
    expect(siteRow(site.id)).toMatchObject({ user_id: 'ana', org_id: 'org_acme' });

    // B also manages access settings on A's site.
    expect((await api(BEN_ACME, `/sites/${site.id}/settings`, { method: 'PATCH', body: { presentation: 'mobile' } })).status).toBe(200);

    // B deletes it; it is gone for A too.
    expect((await api(BEN_ACME, `/sites/${site.id}`, { method: 'DELETE' })).status).toBe(200);
    expect((await api(ANA_ACME, `/sites/${site.id}`)).status).toBe(404);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM site_channels WHERE site_id = ?').get(site.id)).toEqual({ n: 0 });
  });

  it('lets members read visit stats of a colleague site; outsiders get 404', async () => {
    const site = await publishSite(ANA_ACME, { 'index.html': '<h1>stats</h1>' });
    expect((await api(BEN_ACME, `/sites/${site.id}/visits`)).status).toBe(200);
    await seedUserTier('cy', 'pro');
    expect((await api(CY, `/sites/${site.id}/visits`)).status).toBe(404);
  });

  it('shares files and bundles across members and hides them from outsiders', async () => {
    const upload = await json(await uploadFile(ANA_ACME, 'a.png', 'png-bytes'));
    expect(sqlite.prepare('SELECT user_id, org_id FROM uploads WHERE id = ?').get(upload.id))
      .toEqual({ user_id: 'ana', org_id: 'org_acme' });

    const benUploads = await json(await api(BEN_ACME, '/uploads'));
    expect(benUploads.uploads.map((u: { id: string }) => u.id)).toEqual([upload.id]);
    expect((await json(await api(CY, '/uploads'))).uploads).toEqual([]);

    expect((await api(CY, `/f/${upload.id}.png`, { method: 'DELETE' })).status).toBe(404);
    expect((await api(BEN_ACME, `/f/${upload.id}.png`, { method: 'DELETE' })).status).toBe(200);

    const bundle = await json(await api(ANA_ACME, '/bundles', { method: 'POST', body: { fileCount: 1, totalBytes: 3 } }));
    expect((await api(BEN_ACME, `/bundles/${bundle.id}`)).status).toBe(200);
    expect((await api(CY, `/bundles/${bundle.id}`)).status).toBe(404);
    expect((await api(CY, `/bundles/${bundle.id}`, { method: 'DELETE' })).status).toBe(404);
    expect((await api(BEN_ACME, `/bundles/${bundle.id}`, { method: 'DELETE' })).status).toBe(200);
  });

  it('sums the storage quota per org, not per user, and enforces it at the limit', async () => {
    seedOrg('org_tiny', 'tiny', 'free', [['ana', 'owner'], ['ben', 'member']]);
    await seedKey('vnsh_ben_tiny', 'ben', 'org_tiny');
    await seedKey('vnsh_ana_tiny', 'ana', 'org_tiny');
    // Ana already uses everything but 10 bytes of the shared 50 MB.
    seedSiteRow('tiny-used', 'ana', 'org_tiny', 50 * MB - 10);

    const exact = await uploadFile('vnsh_ben_tiny', 'fits.png', '0123456789');
    expect(exact.status).toBe(201);

    const over = await uploadFile('vnsh_ben_tiny', 'over.png', 'x');
    expect(over.status).toBe(413);
    expect(await over.json()).toMatchObject({ code: 'storage_quota_exceeded', usedBytes: 50 * MB, maxTotalBytes: 50 * MB });

    const overSite = await api('vnsh_ana_tiny', '/sites', {
      method: 'POST',
      body: { rootPath: 'index.html', fileCount: 1, totalBytes: 1 },
    });
    expect(overSite.status).toBe(413);

    // Ben's own personal org has its own, untouched quota.
    expect((await uploadFile(BEN, 'mine.png', 'x')).status).toBe(201);

    const me = await json(await api('vnsh_ben_tiny', '/me'));
    expect(me).toMatchObject({ tier: 'free', org: { slug: 'tiny', plan: 'free', role: 'member' } });
    expect(me.stats.total_bytes).toBe(50 * MB);
    expect((await json(await api(BEN, '/me'))).stats.total_bytes).toBe(1);
  });

  it('applies rate limits per org', async () => {
    const first = await uploadFile(ANA_ACME, 'a.png', 'x');
    expect(first.headers.get('X-RateLimit-Limit')).toBe('500');
    expect(first.headers.get('X-RateLimit-Remaining')).toBe('499');
    const second = await uploadFile(BEN_ACME, 'b.png', 'x');
    expect(second.headers.get('X-RateLimit-Remaining')).toBe('498');
    // Ben's personal org has its own budget (free: 50/h).
    const personal = await uploadFile(BEN, 'c.png', 'x');
    expect(personal.headers.get('X-RateLimit-Limit')).toBe('50');
    expect(personal.headers.get('X-RateLimit-Remaining')).toBe('49');
  });

  describe('unlimited plan', () => {
    beforeEach(async () => {
      env.UNLIMITED_ORG_SLUGS = 'tvc, forced';
      seedOrg('org_big', 'big', 'unlimited', [['ana', 'owner']]);
      seedOrg('org_forced', 'forced', 'pro', [['ana', 'owner']]);
      await seedKey('vnsh_big', 'ana', 'org_big');
      await seedKey('vnsh_forced', 'ana', 'org_forced');
      // Every org already stores more than the whole Pro allowance.
      seedSiteRow('big-used', 'ana', 'org_big', 11 * GB);
      seedSiteRow('forced-used', 'ana', 'org_forced', 11 * GB);
      seedSiteRow('acme-used', 'ana', 'org_acme', 11 * GB);
    });

    it.each([['vnsh_big', 'big'], ['vnsh_forced', 'forced']])(
      '%s publishes beyond the Pro storage cap without expiry',
      async (key, slug) => {
        const site = await publishSite(key, { 'index.html': '<h1>big</h1>' });
        expect(site.draft.expires).toBeNull();
        expect(siteRow(site.id)).toMatchObject({ expires_at: null, org_id: `org_${slug}` });
        expect((await json(await api(key, `/sites/${site.id}`))).expires_at).toBeNull();

        // An explicit expiry is still allowed, well beyond Pro's 365 days.
        const dated = await api(key, '/sites', {
          method: 'POST',
          body: { rootPath: 'index.html', fileCount: 1, totalBytes: 5, days: 3650 },
        });
        expect(dated.status).toBe(201);
        const datedJson = await dated.json() as { expires: string };
        expect(new Date(datedJson.expires).getTime()).toBeGreaterThan(Date.now() + 3000 * 24 * 3600 * 1000);

        const upload = await uploadFile(key, 'big.png', 'x');
        expect(upload.status).toBe(201);
        expect(upload.headers.get('X-RateLimit-Limit')).toBe('5000');
        expect((await upload.json() as { expires_at: string | null }).expires_at ?? null).toBeNull();

        const me = await json(await api(key, '/me'));
        expect(me).toMatchObject({ tier: 'unlimited', org: { slug, plan: 'unlimited' } });
        expect(me.limits).toMatchObject({ maxTotalStorage: null, maxSiteFiles: 50000, maxFileSize: 5 * GB, rateLimit: 5000 });
      },
    );

    it('keeps the Pro cap for a regular Pro org', async () => {
      const response = await api(ANA_ACME, '/sites', {
        method: 'POST',
        body: { rootPath: 'index.html', fileCount: 1, totalBytes: 5 },
      });
      expect(response.status).toBe(413);
    });

    it('persists a plan forced by UNLIMITED_ORG_SLUGS so DB limits agree', async () => {
      expect(sqlite.prepare("SELECT plan FROM orgs WHERE id = 'org_forced'").get()).toEqual({ plan: 'pro' });
      await api('vnsh_forced', '/me');
      expect(sqlite.prepare("SELECT plan FROM orgs WHERE id = 'org_forced'").get()).toEqual({ plan: 'unlimited' });
    });

    it('refuses to create an org whose slug is forced unlimited', async () => {
      const response = await api(CY, '/orgs', { method: 'POST', body: { slug: 'tvc' } });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: 'org_slug_taken' });
    });

    it('lifts domain and route limits to 500 while Pro orgs stop at 20 routes', async () => {
      useDomainEnv();
      sqlite.prepare("DELETE FROM sites WHERE id = 'acme-used'").run(); // give the Pro org room to publish
      for (const [key, namespace] of [['vnsh_big', 'bigns'], ['vnsh_forced', 'forcedns'], [ANA_ACME, 'acmens']] as const) {
        // One user cannot reuse a channel name across orgs (site_channels PK), see below.
        await publishSite(key, { 'index.html': 'ok' }, { channel: `${namespace}-demo` });
        const reservation = await api(key, '/domains/reservation', { method: 'POST', body: { slug: namespace } });
        expect(reservation.status).toBe(201);
        for (let index = 0; index < 20; index++) {
          const created = await api(key, '/domains', {
            method: 'POST',
            body: { hostname: `r${index}.${namespace}.vanish.sh`, channel: `${namespace}-demo` },
          });
          expect(created.status).toBe(201);
        }
      }

      for (const [key, namespace] of [['vnsh_big', 'bigns'], ['vnsh_forced', 'forcedns']] as const) {
        const extra = await api(key, '/domains', {
          method: 'POST',
          body: { hostname: `r20.${namespace}.vanish.sh`, channel: `${namespace}-demo` },
        });
        expect(extra.status).toBe(201);
        expect(await json(await api(key, '/domains'))).toMatchObject({ limit: 500, routeLimit: 500 });
      }

      const capped = await api(ANA_ACME, '/domains', {
        method: 'POST',
        body: { hostname: 'r20.acmens.vanish.sh', channel: 'acmens-demo' },
      });
      expect(capped.status).toBe(409);
      expect(await capped.json()).toMatchObject({ code: 'domain_route_limit_exceeded', limit: 20 });
    });
  });

  it('refuses to silently move a channel name a user already holds in another org', async () => {
    await publishSite(ANA, { 'index.html': 'personal' }, { channel: 'demo' });
    const clash = await api(ANA_ACME, '/sites', {
      method: 'POST',
      body: { rootPath: 'index.html', fileCount: 1, totalBytes: 4, channel: 'demo' },
    });
    expect(clash.status).toBe(409);
    expect(await clash.json()).toMatchObject({ code: 'channel_used_in_other_org' });
    // A colleague may still use that name in the shared org.
    await publishSite(BEN_ACME, { 'index.html': 'team' }, { channel: 'demo' });
    expect((await json(await api(ANA, '/sites/channels/demo'))).site.id).not.toBe(
      (await json(await api(ANA_ACME, '/sites/channels/demo'))).site.id,
    );

    // Once the personal site behind the name expires, the name is free again.
    const stale = await publishSite(ANA, { 'index.html': 'old' }, { channel: 'old-name' });
    sqlite.prepare("UPDATE sites SET expires_at = datetime('now', '-1 hour') WHERE id = ?").run(stale.id);
    const reused = await api(ANA_ACME, '/sites', {
      method: 'POST',
      body: { rootPath: 'index.html', fileCount: 1, totalBytes: 4, channel: 'old-name' },
    });
    expect(reused.status).toBe(201);
  });

  describe('domains', () => {
    it('lets members route the org namespace to a channel a colleague published', async () => {
      useDomainEnv();
      await publishSite(ANA_ACME, { 'index.html': 'ok' }, { channel: 'demo' });
      expect((await api(ANA_ACME, '/domains/reservation', { method: 'POST', body: { slug: 'acmens' } })).status).toBe(201);

      const route = await api(BEN_ACME, '/domains', {
        method: 'POST',
        body: { hostname: 'preview.acmens.vanish.sh', channel: 'demo' },
      });
      expect(route.status).toBe(201);
      expect(sqlite.prepare('SELECT user_id, org_id FROM custom_domains WHERE hostname = ?').get('preview.acmens.vanish.sh'))
        .toEqual({ user_id: 'ben', org_id: 'org_acme' });

      // Ana's personal org can hold its own namespace too.
      await seedUserTier('ana', 'pro');
      expect((await api(ANA, '/domains/reservation', { method: 'POST', body: { slug: 'anans' } })).status).toBe(201);

      // Outsiders see nothing and cannot route under it.
      await seedUserTier('cy', 'pro');
      expect((await json(await api(CY, '/domains'))).domains).toEqual([]);
      expect((await api(CY, '/domains/preview.acmens.vanish.sh')).status).toBe(404);
      expect((await api(CY, '/domains', {
        method: 'POST',
        body: { hostname: 'steal.acmens.vanish.sh', channel: 'demo' },
      })).status).toBe(400);
    });
  });

  describe('keys and roles', () => {
    beforeEach(() => {
      sqlite.prepare("UPDATE org_members SET role = 'admin' WHERE org_id = 'org_acme' AND user_id = 'ben'").run();
      sqlite.prepare("INSERT INTO org_members (org_id, user_id, role) VALUES ('org_acme', 'cy', 'member')").run();
    });

    it('keeps a service key working after its creator leaves; members cannot create service keys or invite', async () => {
      const created = await api(BEN, '/keys', { method: 'POST', body: { org: 'acme', kind: 'service', name: 'ci' } });
      expect(created.status).toBe(201);
      const service = await json(created);
      expect(service).toMatchObject({ kind: 'service', org: 'acme' });

      const memberService = await api(CY, '/keys', { method: 'POST', body: { org: 'acme', kind: 'service' } });
      expect(memberService.status).toBe(403);
      expect(await memberService.json()).toMatchObject({ code: 'org_admin_required' });
      const memberInvite = await api(CY, '/orgs/acme/invites', { method: 'POST', body: { github_username: 'someone' } });
      expect(memberInvite.status).toBe(403);
      expect(await memberInvite.json()).toMatchObject({ code: 'org_admin_required' });

      // Ana (owner) removes Ben (admin, creator of the service key).
      expect((await api(ANA, '/orgs/acme/members/ben', { method: 'DELETE' })).status).toBe(200);

      // Ben's personal key bound to acme is revoked; his own personal org still works.
      expect((await api(BEN_ACME, '/sites')).status).toBe(401);
      expect((await api(BEN, '/sites')).status).toBe(200);
      expect((await api(BEN, '/orgs/acme')).status).toBe(404);

      // The service key still publishes into acme, as a member.
      const site = await publishSite(service.api_key, { 'index.html': 'ci' });
      expect(siteRow(site.id)).toMatchObject({ org_id: 'org_acme' });
      expect(await json(await api(service.api_key, '/me'))).toMatchObject({
        org: { slug: 'acme', role: 'member' },
        key_kind: 'service',
        tier: 'pro',
      });

      // Service keys never act as their creator: no profile, no personal billing.
      const serviceMe = await json(await api(service.api_key, '/me'));
      expect(serviceMe).toMatchObject({ id: null, username: null, email: null, orgs: [], billing: { has_billing_account: false } });
      expect((await api(service.api_key, '/billing/portal', { method: 'POST' })).status).toBe(403);
      expect((await api(service.api_key, '/billing/checkout', { method: 'POST' })).status).toBe(403);
      expect((await request(`/billing/portal?key=${service.api_key}`)).status).toBe(403);

      // Service keys cannot manage keys, orgs or members.
      expect((await api(service.api_key, '/keys', { method: 'POST', body: {} })).status).toBe(403);
      expect((await api(service.api_key, '/orgs/acme/invites', { method: 'POST', body: {} })).status).toBe(403);
      expect((await api(service.api_key, '/me/org', { method: 'POST', body: { org: 'acme' } })).status).toBe(403);

      // Owners see and can revoke org keys.
      const orgKeys = await json(await api(ANA, '/keys?org=acme'));
      expect(orgKeys.keys.find((k: { prefix: string }) => k.prefix === service.prefix)).toMatchObject({ kind: 'service', created_by: 'ben' });
      expect((await api(CY, '/keys?org=acme')).status).toBe(403);
      expect((await api(ANA, `/keys/${service.prefix}`, { method: 'DELETE' })).status).toBe(200);
      expect((await api(service.api_key, '/sites')).status).toBe(401);
    });

    it('invalidates invites when their issuer is removed or demoted, and lets admins list and revoke them', async () => {
      // An admin issues an open admin invite, is removed, and tries to rejoin with it.
      const open = await json(await api(BEN, '/orgs/acme/invites', { method: 'POST', body: { role: 'admin' } }));
      expect((await json(await api(ANA, '/orgs/acme/invites'))).invites.map((i: { id: string }) => i.id)).toEqual([open.invite.id]);
      expect((await api(CY, '/orgs/acme/invites')).status).toBe(403);
      expect((await api(ANA, '/orgs/acme/members/ben', { method: 'DELETE' })).status).toBe(200);
      expect((await api(BEN, '/orgs/invites/accept', { method: 'POST', body: { token: open.token } })).status).toBe(404);

      // Invites issued by someone who was later demoted stop working.
      await seedUser('dee', 'free', 'vnsh_dee');
      sqlite.prepare("UPDATE org_members SET role = 'admin' WHERE org_id = 'org_acme' AND user_id = 'cy'").run();
      const fromCy = await json(await api(CY, '/orgs/acme/invites', { method: 'POST', body: {} }));
      expect((await api(ANA, '/orgs/acme/members/cy', { method: 'PATCH', body: { role: 'member' } })).status).toBe(200);
      const revoked = await api('vnsh_dee', '/orgs/invites/accept', { method: 'POST', body: { token: fromCy.token } });
      expect(revoked.status).toBe(410);
      expect(await revoked.json()).toMatchObject({ code: 'invite_revoked' });

      // Owners revoke pending invites explicitly.
      const pending = await json(await api(ANA, '/orgs/acme/invites', { method: 'POST', body: {} }));
      expect((await api(ANA, `/orgs/acme/invites/${pending.invite.id}`, { method: 'DELETE' })).status).toBe(200);
      expect((await api(ANA, `/orgs/acme/invites/${pending.invite.id}`, { method: 'DELETE' })).status).toBe(404);
      expect((await api('vnsh_dee', '/orgs/invites/accept', { method: 'POST', body: { token: pending.token } })).status).toBe(404);
    });

    it('invites by GitHub username, enforces the invitee, and protects the last owner', async () => {
      await seedUser('dee', 'free', 'vnsh_dee', { email: 'dee@example.com', githubUsername: 'Dee-Dev' });

      const invite = await json(await api(BEN, '/orgs/acme/invites', {
        method: 'POST',
        body: { github_username: 'dee-dev', role: 'admin' },
      }));
      expect(invite.token).toMatch(/^vnsi_/);
      expect(sqlite.prepare('SELECT token_hash FROM org_invites WHERE id = ?').get(invite.invite.id))
        .toEqual({ token_hash: await hashApiKey(invite.token) });

      // Admins cannot mint owners.
      expect((await api(BEN, '/orgs/acme/invites', { method: 'POST', body: { role: 'owner' } })).status).toBe(403);

      const wrong = await api(CY, '/orgs/invites/accept', { method: 'POST', body: { token: invite.token } });
      expect(wrong.status).toBe(403);
      const accepted = await api('vnsh_dee', '/orgs/invites/accept', { method: 'POST', body: { token: invite.token } });
      expect(accepted.status).toBe(200);
      expect(await accepted.json()).toMatchObject({ org: { slug: 'acme', role: 'admin' } });
      expect((await api('vnsh_dee', '/orgs/invites/accept', { method: 'POST', body: { token: invite.token } })).status).toBe(409);

      const expiredInvite = await json(await api(ANA, '/orgs/acme/invites', { method: 'POST', body: {} }));
      sqlite.prepare("UPDATE org_invites SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(expiredInvite.invite.id);
      expect((await api('vnsh_dee', '/orgs/invites/accept', { method: 'POST', body: { token: expiredInvite.token } })).status).toBe(410);

      const members = await json(await api(CY, '/orgs/acme'));
      expect(members.members.map((m: { user_id: string; role: string }) => [m.user_id, m.role])).toEqual([
        ['ana', 'owner'], ['ben', 'admin'], ['dee', 'admin'], ['cy', 'member'],
      ]);
      expect(members.members[0].email).toBeUndefined(); // members do not see emails

      // The last owner can neither leave nor be demoted; admins cannot touch owners.
      expect((await api(ANA, '/orgs/acme/members/ana', { method: 'DELETE' })).status).toBe(409);
      expect((await api(ANA, '/orgs/acme/members/ana', { method: 'PATCH', body: { role: 'member' } })).status).toBe(409);
      expect((await api(BEN, '/orgs/acme/members/ana', { method: 'DELETE' })).status).toBe(403);
      expect((await api(BEN, '/orgs/acme/members/cy', { method: 'PATCH', body: { role: 'owner' } })).status).toBe(403);
      expect((await api(CY, '/orgs/acme/members/ben', { method: 'DELETE' })).status).toBe(403);

      // After transferring ownership, Ana may leave.
      expect((await api(ANA, '/orgs/acme/members/dee', { method: 'PATCH', body: { role: 'owner' } })).status).toBe(200);
      expect((await api(ANA, '/orgs/acme/members/ana', { method: 'DELETE' })).status).toBe(200);
      expect((await api(ANA_ACME, '/sites')).status).toBe(401);

      // Members may leave on their own.
      expect((await api(CY, '/orgs/acme/members/cy', { method: 'DELETE' })).status).toBe(200);
    });
  });

  describe('org management', () => {
    it('creates orgs, lists memberships and switches the web session org', async () => {
      const created = await api(CY, '/orgs', { method: 'POST', body: { slug: 'Cy-Labs', name: 'Cy Labs' } });
      expect(created.status).toBe(201);
      expect(await created.json()).toMatchObject({ org: { slug: 'cy-labs', name: 'Cy Labs', plan: 'free', personal: false, role: 'owner' } });

      expect((await api(BEN, '/orgs', { method: 'POST', body: { slug: 'cy-labs' } })).status).toBe(409);
      expect((await api(BEN, '/orgs', { method: 'POST', body: { slug: 'Not valid!' } })).status).toBe(400);
      expect((await api(BEN, '/orgs', { method: 'POST', body: { slug: 'personal' } })).status).toBe(400);
      expect((await request('/orgs')).status).toBe(401);

      const listed = await json(await api(ANA, '/orgs'));
      expect(listed.orgs).toEqual([
        { slug: '~ana', name: 'ana', plan: 'free', personal: true, role: 'owner', current: true },
        { slug: 'acme', name: 'acme', plan: 'pro', personal: false, role: 'owner', current: false },
      ]);

      // Dashboard/web keys follow users.current_org_id.
      const web = 'vnsh_ana_web';
      await seedKey(web, 'ana', null, 'personal', 'web');
      await publishSite(ANA_ACME, { 'index.html': 'team' });
      expect(await json(await api(web, '/me'))).toMatchObject({ tier: 'free', org: { slug: '~ana', personal: true } });
      expect((await json(await api(web, '/sites'))).sites).toEqual([]);

      expect((await api(web, '/me/org', { method: 'POST', body: { org: 'cy-labs' } })).status).toBe(404);
      const switched = await api(web, '/me/org', { method: 'POST', body: { org: 'acme' } });
      expect(switched.status).toBe(200);
      const me = await json(await api(web, '/me'));
      expect(me).toMatchObject({ tier: 'pro', org: { slug: 'acme', role: 'owner' } });
      expect(me.orgs.find((o: { slug: string }) => o.slug === 'acme')).toMatchObject({ current: true });
      expect((await json(await api(web, '/sites'))).sites).toHaveLength(1);

      // Keys created without an explicit org bind to the active org.
      const key = await json(await api(web, '/keys', { method: 'POST', body: { name: 'laptop' } }));
      expect(key).toMatchObject({ org: 'acme', kind: 'personal' });

      // CLI keys stay bound to their own org regardless of the web session.
      expect(await json(await api(ANA, '/me'))).toMatchObject({ org: { slug: '~ana' } });

      // Leaving the org sends web sessions back to the personal org.
      expect((await api(web, '/me/org', { method: 'POST', body: { org: 'personal' } })).status).toBe(200);
      expect(await json(await api(web, '/me'))).toMatchObject({ org: { slug: '~ana' } });
    });

    it('refuses invites into personal orgs and leaving a personal org', async () => {
      expect((await api(ANA, '/orgs/personal/invites', { method: 'POST', body: {} })).status).toBe(400);
      expect((await api(ANA, '/orgs/~ana/members/ana', { method: 'DELETE' })).status).toBe(400);
      expect((await api(ANA, '/keys', { method: 'POST', body: { kind: 'service' } })).status).toBe(400);
    });

    it('scopes Idempotency-Key by (org, user, key) so personal and org keys never replay across orgs', async () => {
      // Site creation with the same Idempotency-Key in personal org then team org.
      const personalSite = await api(ANA, '/sites', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'deploy-1' },
        body: { rootPath: 'index.html', fileCount: 1, totalBytes: 4 },
      });
      expect(personalSite.status).toBe(201);
      const personalBody = await json(personalSite);

      const teamSite = await api(ANA_ACME, '/sites', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'deploy-1' },
        body: { rootPath: 'index.html', fileCount: 1, totalBytes: 4 },
      });
      expect(teamSite.status).toBe(201);
      const teamBody = await json(teamSite);
      expect(teamBody.id).not.toBe(personalBody.id);
      expect(teamBody.idempotentReplay).toBeUndefined();
      expect(siteRow(personalBody.id)).toMatchObject({ org_id: 'porg_ana' });
      expect(siteRow(teamBody.id)).toMatchObject({ org_id: 'org_acme' });

      // Retrying with the same org key DOES replay the org's response.
      const teamReplay = await api(ANA_ACME, '/sites', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'deploy-1' },
        body: { rootPath: 'index.html', fileCount: 1, totalBytes: 4 },
      });
      expect(teamReplay.status).toBe(201);
      expect(await json(teamReplay)).toMatchObject({ id: teamBody.id, idempotentReplay: true });

      // File uploads with the same Idempotency-Key stay isolated per org.
      const uploadPersonal = await request('/upload', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ANA}`,
          'Idempotency-Key': 'upload-1',
          'X-Filename': 'a.png',
          'Content-Type': 'image/png',
          'Content-Length': '3',
        },
        body: 'png',
      });
      const uploadTeam = await request('/upload', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ANA_ACME}`,
          'Idempotency-Key': 'upload-1',
          'X-Filename': 'a.png',
          'Content-Type': 'image/png',
          'Content-Length': '3',
        },
        body: 'png',
      });
      expect(uploadPersonal.status).toBe(201);
      expect(uploadTeam.status).toBe(201);
      expect((await json(uploadTeam)).id).not.toBe((await json(uploadPersonal)).id);

      // Bundles with the same Idempotency-Key stay isolated per org.
      const bundlePersonal = await api(ANA, '/bundles', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'bundle-1' },
        body: { fileCount: 1, totalBytes: 3 },
      });
      const bundleTeam = await api(ANA_ACME, '/bundles', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'bundle-1' },
        body: { fileCount: 1, totalBytes: 3 },
      });
      expect(bundlePersonal.status).toBe(201);
      expect(bundleTeam.status).toBe(201);
      expect((await json(bundleTeam)).id).not.toBe((await json(bundlePersonal)).id);
    });

    it('enforces the last-owner guard atomically without revoking keys or invites on rejection', async () => {
      // Create a pending invite issued by Ana, then try to delete the sole owner Ana.
      const invite = await json(await api(ANA, '/orgs/acme/invites', { method: 'POST', body: {} }));
      const denied = await api(ANA, '/orgs/acme/members/ana', { method: 'DELETE' });
      expect(denied.status).toBe(409);
      expect(await json(denied)).toMatchObject({ code: 'last_owner' });

      // Ana's org key and pending invite must remain intact after the rejected DELETE.
      expect((await api(ANA_ACME, '/sites')).status).toBe(200);
      expect((await json(await api(ANA, '/orgs/acme/invites'))).invites.map((i: { id: string }) => i.id))
        .toEqual([invite.invite.id]);

      // Two owners concurrently leaving: one succeeds and the second hits 409 last_owner.
      sqlite.prepare("UPDATE org_members SET role = 'owner' WHERE org_id = 'org_acme' AND user_id = 'ben'").run();
      const [leaveAna, leaveBen] = await Promise.all([
        api(ANA, '/orgs/acme/members/ana', { method: 'DELETE' }),
        api(BEN, '/orgs/acme/members/ben', { method: 'DELETE' }),
      ]);
      expect([leaveAna.status, leaveBen.status].sort()).toEqual([200, 409]);
      const remainingOwners = sqlite.prepare(
        "SELECT COUNT(*) AS n FROM org_members WHERE org_id = 'org_acme' AND role = 'owner'",
      ).get() as { n: number };
      expect(remainingOwners.n).toBe(1);

      // Two owners concurrently demoting themselves: one succeeds and the second hits 409 last_owner.
      sqlite.prepare("INSERT OR REPLACE INTO org_members (org_id, user_id, role) VALUES ('org_acme', 'ana', 'owner'), ('org_acme', 'ben', 'owner')").run();
      const [demoteAna, demoteBen] = await Promise.all([
        api(ANA, '/orgs/acme/members/ana', { method: 'PATCH', body: { role: 'member' } }),
        api(BEN, '/orgs/acme/members/ben', { method: 'PATCH', body: { role: 'member' } }),
      ]);
      expect([demoteAna.status, demoteBen.status].sort()).toEqual([200, 409]);
      const ownersAfterPatch = sqlite.prepare(
        "SELECT COUNT(*) AS n FROM org_members WHERE org_id = 'org_acme' AND role = 'owner'",
      ).get() as { n: number };
      expect(ownersAfterPatch.n).toBe(1);
    });

    it('runs service keys as the org for channels and never leaks channel names to former members', async () => {
      // Promote Ben to admin so he can create a service key for acme, plus a personal channel in acme.
      sqlite.prepare("UPDATE org_members SET role = 'admin' WHERE org_id = 'org_acme' AND user_id = 'ben'").run();
      const service = await json(await api(BEN, '/keys', { method: 'POST', body: { org: 'acme', kind: 'service', name: 'ci' } }));
      const legacyInAcme = await publishSite(BEN_ACME, { 'index.html': 'acme-legacy' }, { channel: 'legacy-ch' });

      // Remove Ben from acme; Ben is now a former member.
      expect((await api(ANA, '/orgs/acme/members/ben', { method: 'DELETE' })).status).toBe(200);

      // 1) Ben uses channel "secret-a" in his personal org; acme's service key (created by Ben) can also use "secret-a" without collision or leak.
      const benPersonalA = await publishSite(BEN, { 'index.html': 'ben-a' }, { channel: 'secret-a' });
      const acmeServiceA = await publishSite(service.api_key, { 'index.html': 'acme-a' }, { channel: 'secret-a' });
      expect((await json(await api(BEN, '/sites/channels/secret-a'))).site.id).toBe(benPersonalA.id);
      expect((await json(await api(ANA_ACME, '/sites/channels/secret-a'))).site.id).toBe(acmeServiceA.id);

      // 2) Service key publishes "secret-b" in acme; former member Ben can publish "secret-b" in his personal org with no channel_used_in_other_org leak.
      const acmeServiceB = await publishSite(service.api_key, { 'index.html': 'acme-b' }, { channel: 'secret-b' });
      const benPersonalB = await publishSite(BEN, { 'index.html': 'ben-b' }, { channel: 'secret-b' });
      expect((await json(await api(ANA_ACME, '/sites/channels/secret-b'))).site.id).toBe(acmeServiceB.id);
      expect((await json(await api(BEN, '/sites/channels/secret-b'))).site.id).toBe(benPersonalB.id);

      // 3) Duplicate channel inside acme itself still returns channel_already_exists.
      const dupInAcme = await api(service.api_key, '/sites', {
        method: 'POST',
        body: { rootPath: 'index.html', fileCount: 1, totalBytes: 4, channel: 'secret-b' },
      });
      expect(dupInAcme.status).toBe(409);
      expect(await json(dupInAcme)).toMatchObject({ code: 'channel_already_exists' });

      // 4) Channel Ben created in acme before leaving was transferred to a remaining member, so Ben can reuse the name personally without breaking acme.
      const benPersonalLegacy = await publishSite(BEN, { 'index.html': 'ben-legacy' }, { channel: 'legacy-ch' });
      expect((await json(await api(ANA_ACME, '/sites/channels/legacy-ch'))).site.id).toBe(legacyInAcme.id);
      expect((await json(await api(BEN, '/sites/channels/legacy-ch'))).site.id).toBe(benPersonalLegacy.id);
    });
  });

  it('keeps the anonymous flow unchanged', async () => {
    const draft = await json(await request('/sites', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rootPath: 'index.html', fileCount: 1, totalBytes: 4 }),
    }));
    const hours = (new Date(draft.expires).getTime() - Date.now()) / 3600_000;
    expect(hours).toBeGreaterThan(23.9);
    expect(hours).toBeLessThanOrEqual(24);
    expect((await uploadSiteFile(undefined, draft.id, draft.token, 'index.html', 'anon')).status).toBe(200);
    expect((await request(`/sites/${draft.id}/publish`, { method: 'POST', headers: { 'X-Site-Token': draft.token } })).status).toBe(200);
    expect(await (await request(`/s/${draft.id}/`)).text()).toBe('anon');
    expect(siteRow(draft.id)).toMatchObject({ user_id: null, org_id: null });

    const upload = await uploadFile(undefined, 'anon.png', 'img');
    expect(upload.status).toBe(201);
    expect(upload.headers.get('X-RateLimit-Limit')).toBe('10');
    const uploaded = await upload.json() as { id: string };
    expect(sqlite.prepare('SELECT user_id, org_id FROM uploads WHERE id = ?').get(uploaded.id)).toEqual({ user_id: null, org_id: null });
    expect((await uploadFile(undefined, 'doc.pdf', 'pdf')).status).toBe(400);

    expect((await request('/me')).status).toBe(401);
    expect((await request('/orgs')).status).toBe(401);
    // Anonymous sites cannot be deleted by a logged-in stranger without the token.
    expect((await api(CY, `/sites/${draft.id}`, { method: 'DELETE' })).status).toBe(403);
  });

  // --- helpers -------------------------------------------------------------

  async function seedUser(
    id: string,
    tier: Tier,
    key: string,
    options: { email?: string; githubUsername?: string } = {},
  ) {
    sqlite.prepare('INSERT INTO users (id, github_username, email, tier) VALUES (?, ?, ?, ?)')
      .run(id, options.githubUsername ?? id, options.email ?? null, tier);
    await seedKey(key, id, null);
  }

  async function seedUserTier(id: string, tier: Tier) {
    sqlite.prepare('UPDATE orgs SET plan = ? WHERE id = ?').run(tier, `porg_${id}`);
  }

  async function seedKey(
    key: string,
    userId: string,
    orgId: string | null,
    kind: 'personal' | 'service' = 'personal',
    source: 'manual' | 'web' | 'cli' = 'manual',
  ) {
    sqlite.prepare('INSERT INTO api_keys (key_hash, user_id, org_id, kind, key_prefix, source) VALUES (?, ?, ?, ?, ?, ?)')
      .run(await hashApiKey(key), userId, orgId, kind, key.slice(0, 12), source);
  }

  function seedOrg(id: string, slug: string, plan: OrgPlan, members: Array<[string, OrgRole]>) {
    sqlite.prepare('INSERT INTO orgs (id, slug, name, plan) VALUES (?, ?, ?, ?)').run(id, slug, slug, plan);
    for (const [userId, role] of members) {
      sqlite.prepare('INSERT INTO org_members (org_id, user_id, role) VALUES (?, ?, ?)').run(id, userId, role);
    }
  }

  function seedSiteRow(id: string, userId: string, orgId: string, sizeBytes: number) {
    sqlite.prepare(`
      INSERT INTO sites (id, user_id, org_id, name, root_path, size_bytes, file_count, expected_file_count, published_at, expires_at)
      VALUES (?, ?, ?, ?, 'index.html', ?, 1, 1, datetime('now'), datetime('now', '+1 day'))
    `).run(id, userId, orgId, id, sizeBytes);
  }

  function siteRow(id: string) {
    return sqlite.prepare('SELECT user_id, org_id, expires_at FROM sites WHERE id = ?').get(id);
  }

  function useDomainEnv() {
    env.BASE_URL = 'https://vanish.sh';
    env.CLOUDFLARE_API_TOKEN = 'cf-token';
    env.CLOUDFLARE_ZONE_ID = 'zone-1';
    env.CUSTOM_DOMAIN_FALLBACK_HOST = 'fallback.vanish.sh';
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'GET') {
        return Response.json({ success: true, result: [] });
      }
      const body = init?.body ? JSON.parse(String(init.body)) as { hostname?: string } : {};
      return Response.json({
        success: true,
        result: { id: `cf-${body.hostname}`, hostname: body.hostname, status: 'active', ssl: { status: 'active' } },
      });
    }));
  }

  async function publishSite(key: string, files: Record<string, string>, options: { channel?: string } = {}) {
    const entries = Object.entries(files);
    const created = await api(key, '/sites', {
      method: 'POST',
      body: {
        rootPath: entries[0][0],
        fileCount: entries.length,
        totalBytes: entries.reduce((sum, [, body]) => sum + byteLength(body), 0),
        ...(options.channel ? { channel: options.channel } : {}),
      },
    });
    expect(created.status).toBe(201);
    const draft = await created.json() as { id: string; token: string; expires: string | null };
    for (const [path, body] of entries) {
      expect((await uploadSiteFile(key, draft.id, draft.token, path, body)).status).toBe(200);
    }
    const published = await api(key, `/sites/${draft.id}/publish`, { method: 'POST', headers: { 'X-Site-Token': draft.token } });
    expect(published.status).toBe(200);
    return { id: draft.id, draft };
  }

  async function uploadSiteFile(key: string | undefined, siteId: string, token: string, path: string, body: string) {
    return request(`/sites/${siteId}/files?path=${encodeURIComponent(path)}`, {
      method: 'PUT',
      headers: {
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
        'X-Site-Token': token,
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(byteLength(body)),
      },
      body,
    });
  }

  async function uploadFile(key: string | undefined, filename: string, body: string) {
    return request('/upload', {
      method: 'POST',
      headers: {
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
        'X-Filename': filename,
        'Content-Type': filename.endsWith('.png') ? 'image/png' : 'application/pdf',
        'Content-Length': String(byteLength(body)),
      },
      body,
    });
  }

  async function api(key: string, path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) {
    return request(path, {
      method: init.method ?? 'GET',
      headers: {
        Authorization: `Bearer ${key}`,
        ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...init.headers,
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
  }

  async function request(path: string, init?: RequestInit) {
    const ctx = {
      waitUntil: (promise: Promise<unknown>) => { pending.push(promise); },
      passThroughOnException: () => {},
    } as unknown as ExecutionContext;
    const origin = new URL(env.BASE_URL).origin;
    return worker.fetch(new Request(`${origin}${path}`, init), env, ctx);
  }
});

// Test-only: response bodies are asserted structurally.
type Json = any;
async function json(response: Response): Promise<Json> {
  return response.json();
}

function byteLength(body: string): number {
  return new TextEncoder().encode(body).byteLength;
}

class MemoryBucket {
  objects = new Map<string, ArrayBuffer>();

  async put(key: string, body: ArrayBuffer | ReadableStream | string) {
    this.objects.set(key, await new Response(body as BodyInit).arrayBuffer());
    return {};
  }

  async get(key: string) {
    const object = this.objects.get(key);
    return object ? { body: new Response(object).body, size: object.byteLength, httpMetadata: {}, writeHttpMetadata() {} } : null;
  }

  async head(key: string) {
    return this.objects.has(key) ? {} : null;
  }

  async delete(key: string | string[]) {
    for (const k of Array.isArray(key) ? key : [key]) this.objects.delete(k);
  }

  async list() {
    return { objects: [], truncated: false };
  }
}
