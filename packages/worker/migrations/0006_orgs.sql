-- Organizations own sites, files, domains, keys and the plan.
--
-- Additive and backward compatible with the previously deployed worker:
-- * every user gets a personal org whose id is derived from the user id
--   ('porg_' || users.id), so legacy writes can always be attributed;
-- * resource tables keep user_id (now "created by") and gain a nullable
--   org_id, backfilled here and kept filled by AFTER INSERT triggers for rows
--   written by code that does not know about orgs yet;
-- * users.tier stays the billing source of truth for personal plans and is
--   mirrored onto the personal org (an ops-assigned 'unlimited' plan is never
--   downgraded by that mirror).

CREATE TABLE IF NOT EXISTS orgs (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  plan TEXT NOT NULL DEFAULT 'free' CHECK (plan IN ('free', 'pro', 'unlimited')),
  personal INTEGER NOT NULL DEFAULT 0 CHECK (personal IN (0, 1)),
  stripe_customer_id TEXT,
  stripe_subscription_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS org_members (
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'admin', 'member')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (org_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_org_members_user ON org_members(user_id);

-- Invite tokens are stored as SHA-256 hashes only.
CREATE TABLE IF NOT EXISTS org_invites (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  email TEXT,
  github_username TEXT,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'admin', 'member')),
  token_hash TEXT NOT NULL UNIQUE,
  invited_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL,
  accepted_at TEXT,
  accepted_by TEXT REFERENCES users(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_org_invites_org ON org_invites(org_id);

-- Personal orgs for every existing user, plan and Stripe ids copied.
INSERT OR IGNORE INTO orgs (id, slug, name, plan, personal, stripe_customer_id, stripe_subscription_id, created_at, updated_at)
SELECT
  'porg_' || id,
  '~' || id,
  COALESCE(github_username, email, 'Personal'),
  CASE WHEN tier IN ('free', 'pro', 'unlimited') THEN tier ELSE 'free' END,
  1,
  stripe_customer_id,
  stripe_subscription_id,
  created_at,
  datetime('now')
FROM users;

INSERT OR IGNORE INTO org_members (org_id, user_id, role, created_at)
SELECT 'porg_' || id, id, 'owner', created_at FROM users;

-- The Vibe Company: unlimited, owned by StanGirard when that account exists.
INSERT OR IGNORE INTO orgs (id, slug, name, plan, personal)
VALUES ('org_tvc', 'tvc', 'The Vibe Company', 'unlimited', 0);

INSERT OR IGNORE INTO org_members (org_id, user_id, role)
SELECT 'org_tvc', id, 'owner'
FROM users
WHERE lower(github_username) = 'stangirard'
ORDER BY created_at ASC
LIMIT 1;

-- New users (including ones created by the previous worker during deploy)
-- always get their personal org.
CREATE TRIGGER IF NOT EXISTS trg_users_personal_org
AFTER INSERT ON users
BEGIN
  INSERT OR IGNORE INTO orgs (id, slug, name, plan, personal, stripe_customer_id, stripe_subscription_id)
  VALUES (
    'porg_' || NEW.id,
    '~' || NEW.id,
    COALESCE(NEW.github_username, NEW.email, 'Personal'),
    CASE WHEN NEW.tier IN ('free', 'pro', 'unlimited') THEN NEW.tier ELSE 'free' END,
    1,
    NEW.stripe_customer_id,
    NEW.stripe_subscription_id
  );
  INSERT OR IGNORE INTO org_members (org_id, user_id, role)
  VALUES ('porg_' || NEW.id, NEW.id, 'owner');
END;

-- Billing still writes users.tier; mirror it onto the personal org.
CREATE TRIGGER IF NOT EXISTS trg_users_personal_org_plan
AFTER UPDATE OF tier, stripe_customer_id, stripe_subscription_id ON users
BEGIN
  UPDATE orgs
  SET plan = CASE
        WHEN plan = 'unlimited' THEN plan
        WHEN NEW.tier IN ('free', 'pro', 'unlimited') THEN NEW.tier
        ELSE 'free'
      END,
      stripe_customer_id = NEW.stripe_customer_id,
      stripe_subscription_id = NEW.stripe_subscription_id,
      updated_at = datetime('now')
  WHERE id = 'porg_' || NEW.id;
END;

ALTER TABLE users ADD COLUMN current_org_id TEXT;
ALTER TABLE api_keys ADD COLUMN org_id TEXT;
ALTER TABLE api_keys ADD COLUMN kind TEXT NOT NULL DEFAULT 'personal' CHECK (kind IN ('personal', 'service'));
ALTER TABLE uploads ADD COLUMN org_id TEXT;
ALTER TABLE sites ADD COLUMN org_id TEXT;
ALTER TABLE site_channels ADD COLUMN org_id TEXT;
ALTER TABLE custom_domains ADD COLUMN org_id TEXT;
ALTER TABLE bundles ADD COLUMN org_id TEXT;
ALTER TABLE collections ADD COLUMN org_id TEXT;

-- Domain triggers are rebuilt org-aware below. Drop every trigger that
-- references domain_reservations before that table is rebuilt.
DROP TRIGGER IF EXISTS trg_custom_domains_route_limit;
DROP TRIGGER IF EXISTS trg_domain_reservations_site_claim_insert;
DROP TRIGGER IF EXISTS trg_domain_reservations_site_claim_update;
DROP TRIGGER IF EXISTS trg_sites_namespace_claim_insert;
DROP TRIGGER IF EXISTS trg_sites_namespace_claim_update;
DROP TRIGGER IF EXISTS trg_custom_domains_parent_ownership_insert;
DROP TRIGGER IF EXISTS trg_custom_domains_parent_ownership_update;
DROP TRIGGER IF EXISTS trg_domain_reservations_children_delete;
DROP TRIGGER IF EXISTS trg_custom_domains_children_deleting;
DROP TRIGGER IF EXISTS trg_custom_domains_children_delete;
-- One custom domain per org (or more on unlimited) is enforced by trigger now.
DROP INDEX IF EXISTS idx_custom_domains_one_entitled_per_user;

-- domain_reservations.user_id was UNIQUE (one namespace per user). Namespaces
-- now belong to orgs, so the table is rebuilt without that constraint.
CREATE TABLE domain_reservations_v6 (
  hostname TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  org_id TEXT
);

INSERT INTO domain_reservations_v6 (hostname, slug, user_id, created_at, updated_at, org_id)
SELECT hostname, slug, user_id, created_at, updated_at, 'porg_' || user_id
FROM domain_reservations;

DROP TABLE domain_reservations;
ALTER TABLE domain_reservations_v6 RENAME TO domain_reservations;

-- Backfill org_id from the owner's personal org.
UPDATE api_keys SET org_id = 'porg_' || user_id WHERE org_id IS NULL;
UPDATE uploads SET org_id = 'porg_' || user_id WHERE org_id IS NULL AND user_id IS NOT NULL;
UPDATE sites SET org_id = 'porg_' || user_id WHERE org_id IS NULL AND user_id IS NOT NULL;
UPDATE site_channels SET org_id = 'porg_' || user_id WHERE org_id IS NULL;
UPDATE custom_domains SET org_id = 'porg_' || user_id WHERE org_id IS NULL;
UPDATE bundles SET org_id = 'porg_' || user_id WHERE org_id IS NULL AND user_id IS NOT NULL;
UPDATE collections SET org_id = 'porg_' || user_id WHERE org_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_api_keys_org ON api_keys(org_id);
CREATE INDEX IF NOT EXISTS idx_uploads_org ON uploads(org_id);
CREATE INDEX IF NOT EXISTS idx_sites_org ON sites(org_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_site_channels_org_channel
  ON site_channels(org_id, channel)
  WHERE org_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_custom_domains_org ON custom_domains(org_id, parent_hostname);
CREATE INDEX IF NOT EXISTS idx_domain_reservations_user ON domain_reservations(user_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_domain_reservations_org
  ON domain_reservations(org_id)
  WHERE org_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_bundles_org ON bundles(org_id);
CREATE INDEX IF NOT EXISTS idx_collections_org ON collections(org_id);

-- Rows written without org_id (previous worker during deploy) belong to the
-- creator's personal org.
CREATE TRIGGER IF NOT EXISTS trg_api_keys_default_org
AFTER INSERT ON api_keys
WHEN NEW.org_id IS NULL
BEGIN
  UPDATE api_keys SET org_id = 'porg_' || NEW.user_id WHERE key_hash = NEW.key_hash;
END;

CREATE TRIGGER IF NOT EXISTS trg_uploads_default_org
AFTER INSERT ON uploads
WHEN NEW.org_id IS NULL AND NEW.user_id IS NOT NULL
BEGIN
  UPDATE uploads SET org_id = 'porg_' || NEW.user_id WHERE id = NEW.id;
END;

CREATE TRIGGER IF NOT EXISTS trg_sites_default_org
AFTER INSERT ON sites
WHEN NEW.org_id IS NULL AND NEW.user_id IS NOT NULL
BEGIN
  UPDATE sites SET org_id = 'porg_' || NEW.user_id WHERE id = NEW.id;
END;

CREATE TRIGGER IF NOT EXISTS trg_site_channels_default_org
AFTER INSERT ON site_channels
WHEN NEW.org_id IS NULL
BEGIN
  UPDATE site_channels SET org_id = 'porg_' || NEW.user_id
  WHERE user_id = NEW.user_id AND channel = NEW.channel;
END;

CREATE TRIGGER IF NOT EXISTS trg_custom_domains_default_org
AFTER INSERT ON custom_domains
WHEN NEW.org_id IS NULL
BEGIN
  UPDATE custom_domains SET org_id = 'porg_' || NEW.user_id WHERE hostname = NEW.hostname;
END;

CREATE TRIGGER IF NOT EXISTS trg_domain_reservations_default_org
AFTER INSERT ON domain_reservations
WHEN NEW.org_id IS NULL
BEGIN
  UPDATE domain_reservations SET org_id = 'porg_' || NEW.user_id WHERE hostname = NEW.hostname;
END;

CREATE TRIGGER IF NOT EXISTS trg_bundles_default_org
AFTER INSERT ON bundles
WHEN NEW.org_id IS NULL AND NEW.user_id IS NOT NULL
BEGIN
  UPDATE bundles SET org_id = 'porg_' || NEW.user_id WHERE id = NEW.id;
END;

CREATE TRIGGER IF NOT EXISTS trg_collections_default_org
AFTER INSERT ON collections
WHEN NEW.org_id IS NULL
BEGIN
  UPDATE collections SET org_id = 'porg_' || NEW.user_id WHERE id = NEW.id;
END;

-- Domain limits are per org: 1 custom domain and 20 routes, 500 of each on
-- the unlimited plan.
CREATE TRIGGER IF NOT EXISTS trg_custom_domains_root_limit
BEFORE INSERT ON custom_domains
WHEN NEW.parent_hostname IS NULL
  AND NEW.status != 'deleting'
  AND (
    SELECT COUNT(*) FROM custom_domains
    WHERE org_id = COALESCE(NEW.org_id, 'porg_' || NEW.user_id)
      AND parent_hostname IS NULL
      AND status != 'deleting'
  ) >= (
    CASE WHEN EXISTS (
      SELECT 1 FROM orgs
      WHERE id = COALESCE(NEW.org_id, 'porg_' || NEW.user_id) AND plan = 'unlimited'
    ) THEN 500 ELSE 1 END
  )
BEGIN
  SELECT RAISE(ABORT, 'domain_limit_exceeded');
END;

CREATE TRIGGER IF NOT EXISTS trg_custom_domains_route_limit
BEFORE INSERT ON custom_domains
WHEN NEW.parent_hostname IS NOT NULL
  AND (
    SELECT COUNT(*) FROM custom_domains
    WHERE org_id = COALESCE(NEW.org_id, 'porg_' || NEW.user_id)
      AND parent_hostname IS NOT NULL
      AND status != 'deleting'
  ) >= (
    CASE WHEN EXISTS (
      SELECT 1 FROM orgs
      WHERE id = COALESCE(NEW.org_id, 'porg_' || NEW.user_id) AND plan = 'unlimited'
    ) THEN 500 ELSE 20 END
  )
BEGIN
  SELECT RAISE(ABORT, 'domain_route_limit_exceeded');
END;

-- A namespace and a live site share the same <slug>.vanish.sh routing space.
-- Keep that claim exclusive in the database so concurrent API requests cannot
-- pass independent preflight reads and both commit.
CREATE TRIGGER IF NOT EXISTS trg_domain_reservations_site_claim_insert
BEFORE INSERT ON domain_reservations
WHEN EXISTS (
  SELECT 1
  FROM sites
  WHERE deleted_at IS NULL
    AND (id = NEW.slug OR slug = NEW.slug)
)
BEGIN
  SELECT RAISE(ABORT, 'namespace_site_claim_conflict');
END;

CREATE TRIGGER IF NOT EXISTS trg_domain_reservations_site_claim_update
BEFORE UPDATE OF slug ON domain_reservations
WHEN EXISTS (
  SELECT 1
  FROM sites
  WHERE deleted_at IS NULL
    AND (id = NEW.slug OR slug = NEW.slug)
)
BEGIN
  SELECT RAISE(ABORT, 'namespace_site_claim_conflict');
END;

CREATE TRIGGER IF NOT EXISTS trg_sites_namespace_claim_insert
BEFORE INSERT ON sites
WHEN NEW.deleted_at IS NULL
  AND EXISTS (
    SELECT 1
    FROM domain_reservations
    WHERE slug = NEW.id
       OR (NEW.slug IS NOT NULL AND slug = NEW.slug)
  )
BEGIN
  SELECT RAISE(ABORT, 'site_namespace_claim_conflict');
END;

CREATE TRIGGER IF NOT EXISTS trg_sites_namespace_claim_update
BEFORE UPDATE OF id, slug, deleted_at ON sites
WHEN NEW.deleted_at IS NULL
  AND EXISTS (
    SELECT 1
    FROM domain_reservations
    WHERE slug = NEW.id
       OR (NEW.slug IS NOT NULL AND slug = NEW.slug)
  )
BEGIN
  SELECT RAISE(ABORT, 'site_namespace_claim_conflict');
END;

-- Child routes must still have a parent owned by the same org when their
-- INSERT commits. managed_dns identifies reserved vanish.sh parents;
-- customer-owned parents are represented by a non-child custom_domains row.
CREATE TRIGGER IF NOT EXISTS trg_custom_domains_parent_ownership_insert
BEFORE INSERT ON custom_domains
WHEN NEW.parent_hostname IS NOT NULL
  AND NOT (
    (
      NEW.managed_dns = 1
      AND EXISTS (
        SELECT 1
        FROM domain_reservations
        WHERE hostname = NEW.parent_hostname
          AND org_id = COALESCE(NEW.org_id, 'porg_' || NEW.user_id)
      )
    )
    OR
    (
      NEW.managed_dns = 0
      AND EXISTS (
        SELECT 1
        FROM custom_domains
        WHERE hostname = NEW.parent_hostname
          AND org_id = COALESCE(NEW.org_id, 'porg_' || NEW.user_id)
          AND parent_hostname IS NULL
          AND status != 'deleting'
      )
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'domain_parent_not_owned');
END;

CREATE TRIGGER IF NOT EXISTS trg_custom_domains_parent_ownership_update
BEFORE UPDATE OF user_id, org_id, parent_hostname, managed_dns ON custom_domains
WHEN NEW.parent_hostname IS NOT NULL
  AND NOT (
    (
      NEW.managed_dns = 1
      AND EXISTS (
        SELECT 1
        FROM domain_reservations
        WHERE hostname = NEW.parent_hostname
          AND org_id = COALESCE(NEW.org_id, 'porg_' || NEW.user_id)
      )
    )
    OR
    (
      NEW.managed_dns = 0
      AND EXISTS (
        SELECT 1
        FROM custom_domains
        WHERE hostname = NEW.parent_hostname
          AND org_id = COALESCE(NEW.org_id, 'porg_' || NEW.user_id)
          AND parent_hostname IS NULL
          AND status != 'deleting'
      )
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'domain_parent_not_owned');
END;

-- Parent removal is conditional on there being no live child route. These
-- guards close the race between the route-level count and the later write.
CREATE TRIGGER IF NOT EXISTS trg_domain_reservations_children_delete
BEFORE DELETE ON domain_reservations
WHEN EXISTS (
  SELECT 1
  FROM custom_domains
  WHERE org_id = COALESCE(OLD.org_id, 'porg_' || OLD.user_id)
    AND parent_hostname = OLD.hostname
    AND status != 'deleting'
)
BEGIN
  SELECT RAISE(ABORT, 'domain_parent_not_empty');
END;

CREATE TRIGGER IF NOT EXISTS trg_custom_domains_children_deleting
BEFORE UPDATE OF status ON custom_domains
WHEN OLD.parent_hostname IS NULL
  AND OLD.status != 'deleting'
  AND NEW.status = 'deleting'
  AND EXISTS (
    SELECT 1
    FROM custom_domains
    WHERE org_id = COALESCE(OLD.org_id, 'porg_' || OLD.user_id)
      AND parent_hostname = OLD.hostname
      AND status != 'deleting'
  )
BEGIN
  SELECT RAISE(ABORT, 'domain_parent_not_empty');
END;

CREATE TRIGGER IF NOT EXISTS trg_custom_domains_children_delete
BEFORE DELETE ON custom_domains
WHEN OLD.parent_hostname IS NULL
  AND EXISTS (
    SELECT 1
    FROM custom_domains
    WHERE org_id = COALESCE(OLD.org_id, 'porg_' || OLD.user_id)
      AND parent_hostname = OLD.hostname
      AND status != 'deleting'
  )
BEGIN
  SELECT RAISE(ABORT, 'domain_parent_not_empty');
END;
