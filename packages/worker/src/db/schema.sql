-- vanish D1 schema

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  github_id INTEGER UNIQUE,
  email TEXT UNIQUE,
  github_username TEXT,
  tier TEXT NOT NULL DEFAULT 'free',
  stripe_customer_id TEXT,
  stripe_subscription_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  current_org_id TEXT
);

-- Organizations own sites, files, domains, keys and the plan. Every user has a
-- personal org with id 'porg_' || users.id.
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

CREATE TABLE IF NOT EXISTS api_keys (
  key_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key_prefix TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL DEFAULT 'default',
  source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('web', 'cli', 'manual')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_used_at TEXT,
  revoked_at TEXT,
  org_id TEXT,
  kind TEXT NOT NULL DEFAULT 'personal' CHECK (kind IN ('personal', 'service'))
);

CREATE INDEX IF NOT EXISTS idx_api_keys_user ON api_keys(user_id);
CREATE INDEX IF NOT EXISTS idx_api_keys_org ON api_keys(org_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_api_keys_active_web_user
  ON api_keys(user_id)
  WHERE source = 'web' AND revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS uploads (
  id TEXT PRIMARY KEY,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  filename TEXT NOT NULL,
  content_type TEXT,
  size_bytes INTEGER NOT NULL,
  expires_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  deleted_at TEXT,
  org_id TEXT
);

CREATE INDEX IF NOT EXISTS idx_uploads_user ON uploads(user_id);
CREATE INDEX IF NOT EXISTS idx_uploads_org ON uploads(org_id);
CREATE INDEX IF NOT EXISTS idx_uploads_expires ON uploads(expires_at) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_uploads_expires_datetime
  ON uploads(datetime(expires_at))
  WHERE expires_at IS NOT NULL AND deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS sites (
  id TEXT PRIMARY KEY,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  root_path TEXT NOT NULL,
  slug TEXT,
  upload_token TEXT,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  file_count INTEGER NOT NULL DEFAULT 0,
  expected_file_count INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT,
  published_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_activity_at TEXT NOT NULL DEFAULT (datetime('now')),
  deleted_at TEXT,
  org_id TEXT
);

CREATE INDEX IF NOT EXISTS idx_sites_user ON sites(user_id);
CREATE INDEX IF NOT EXISTS idx_sites_org ON sites(org_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sites_active_slug
  ON sites(slug)
  WHERE slug IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_sites_expires ON sites(expires_at) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_sites_expires_datetime
  ON sites(datetime(expires_at))
  WHERE expires_at IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_sites_draft_activity
  ON sites(COALESCE(last_activity_at, created_at))
  WHERE published_at IS NULL AND deleted_at IS NULL;
-- Slug lookups that include deleted sites (tombstones, `id = ? OR slug = ?`).
CREATE INDEX IF NOT EXISTS idx_sites_slug
  ON sites(slug)
  WHERE slug IS NOT NULL;

CREATE TABLE IF NOT EXISTS site_channels (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  channel TEXT NOT NULL,
  site_id TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  org_id TEXT,
  PRIMARY KEY (user_id, channel)
);

CREATE INDEX IF NOT EXISTS idx_site_channels_site ON site_channels(site_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_site_channels_org_channel
  ON site_channels(org_id, channel)
  WHERE org_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS domain_reservations (
  hostname TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  org_id TEXT
);

CREATE INDEX IF NOT EXISTS idx_domain_reservations_user ON domain_reservations(user_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_domain_reservations_org
  ON domain_reservations(org_id)
  WHERE org_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS custom_domains (
  hostname TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  channel TEXT NOT NULL,
  parent_hostname TEXT,
  managed_dns INTEGER NOT NULL DEFAULT 0 CHECK (managed_dns IN (0, 1)),
  provider_hostname_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending_dns'
    CHECK (status IN ('pending_dns', 'pending_tls', 'active', 'error', 'suspended', 'deleting')),
  dns_records TEXT NOT NULL DEFAULT '[]',
  last_error TEXT,
  verified_at TEXT,
  grace_expires_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  org_id TEXT,
  http_validation_attempted_for TEXT
);

CREATE INDEX IF NOT EXISTS idx_custom_domains_user ON custom_domains(user_id);
CREATE INDEX IF NOT EXISTS idx_custom_domains_org ON custom_domains(org_id, parent_hostname);
CREATE INDEX IF NOT EXISTS idx_custom_domains_parent ON custom_domains(user_id, parent_hostname);
CREATE INDEX IF NOT EXISTS idx_custom_domains_status ON custom_domains(status, grace_expires_at);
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

-- Prevent live sites from claiming a label held by a live collection (or a
-- cross-column id/slug label held by another live site).
CREATE TRIGGER IF NOT EXISTS trg_sites_collection_claim_insert
BEFORE INSERT ON sites
WHEN NEW.deleted_at IS NULL
  AND (
    EXISTS (
      SELECT 1
      FROM collections
      WHERE deleted_at IS NULL
        AND (
          id = NEW.id
          OR slug = NEW.id
          OR (NEW.slug IS NOT NULL AND (id = NEW.slug OR slug = NEW.slug))
        )
    )
    OR EXISTS (
      SELECT 1
      FROM sites
      WHERE deleted_at IS NULL
        AND (
          slug = NEW.id
          OR (NEW.slug IS NOT NULL AND id = NEW.slug)
        )
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'vanish_slug_claim_conflict');
END;

CREATE TRIGGER IF NOT EXISTS trg_sites_collection_claim_update
BEFORE UPDATE OF id, slug, deleted_at ON sites
WHEN NEW.deleted_at IS NULL
  AND (OLD.deleted_at IS NOT NULL OR NEW.id != OLD.id OR NEW.slug IS NOT OLD.slug)
  AND (
    EXISTS (
      SELECT 1
      FROM collections
      WHERE deleted_at IS NULL
        AND (
          id = NEW.id
          OR slug = NEW.id
          OR (NEW.slug IS NOT NULL AND (id = NEW.slug OR slug = NEW.slug))
        )
    )
    OR EXISTS (
      SELECT 1
      FROM sites
      WHERE deleted_at IS NULL
        AND id != OLD.id
        AND (
          slug = NEW.id
          OR (NEW.slug IS NOT NULL AND id = NEW.slug)
        )
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'vanish_slug_claim_conflict');
END;

-- Prevent domain reservations from claiming a label held by a live collection.
CREATE TRIGGER IF NOT EXISTS trg_domain_reservations_collection_claim_insert
BEFORE INSERT ON domain_reservations
WHEN EXISTS (
  SELECT 1
  FROM collections
  WHERE deleted_at IS NULL
    AND (id = NEW.slug OR slug = NEW.slug)
)
BEGIN
  SELECT RAISE(ABORT, 'vanish_slug_claim_conflict');
END;

CREATE TRIGGER IF NOT EXISTS trg_domain_reservations_collection_claim_update
BEFORE UPDATE OF slug ON domain_reservations
WHEN NEW.slug != OLD.slug
  AND EXISTS (
    SELECT 1
    FROM collections
    WHERE deleted_at IS NULL
      AND (id = NEW.slug OR slug = NEW.slug)
  )
BEGIN
  SELECT RAISE(ABORT, 'vanish_slug_claim_conflict');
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

CREATE TABLE IF NOT EXISTS site_access (
  site_id TEXT PRIMARY KEY REFERENCES sites(id) ON DELETE CASCADE,
  mode TEXT NOT NULL DEFAULT 'link' CHECK (mode IN ('link', 'password', 'email')),
  password_hash TEXT,
  password_salt TEXT,
  allowed_emails TEXT,
  policy_version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK (
    (mode = 'link' AND password_hash IS NULL AND password_salt IS NULL AND allowed_emails IS NULL)
    OR
    (mode = 'password' AND password_hash IS NOT NULL AND password_salt IS NOT NULL AND allowed_emails IS NULL)
    OR
    (mode = 'email' AND password_hash IS NULL AND password_salt IS NULL AND allowed_emails IS NOT NULL)
  )
);

CREATE TABLE IF NOT EXISTS upload_access (
  upload_id TEXT PRIMARY KEY REFERENCES uploads(id) ON DELETE CASCADE,
  mode TEXT NOT NULL DEFAULT 'link' CHECK (mode IN ('link', 'password', 'email')),
  password_hash TEXT,
  password_salt TEXT,
  allowed_emails TEXT,
  policy_version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK (
    (mode = 'link' AND password_hash IS NULL AND password_salt IS NULL AND allowed_emails IS NULL)
    OR
    (mode = 'password' AND password_hash IS NOT NULL AND password_salt IS NOT NULL AND allowed_emails IS NULL)
    OR
    (mode = 'email' AND password_hash IS NULL AND password_salt IS NULL AND allowed_emails IS NOT NULL)
  )
);

-- Stores hashes only; codes are single use, expire after a few minutes and
-- lock after repeated wrong attempts.
CREATE TABLE IF NOT EXISTS access_codes (
  id TEXT PRIMARY KEY,
  resource_type TEXT NOT NULL CHECK (resource_type IN ('site', 'upload')),
  resource_id TEXT NOT NULL,
  email_hash TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_access_codes_lookup
  ON access_codes(resource_type, resource_id, email_hash);
CREATE INDEX IF NOT EXISTS idx_access_codes_expires
  ON access_codes(expires_at);


CREATE TABLE IF NOT EXISTS site_files (
  site_id TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  content_type TEXT,
  size_bytes INTEGER NOT NULL,
  r2_key TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (site_id, path)
);

CREATE INDEX IF NOT EXISTS idx_site_files_r2_key
  ON site_files(site_id, r2_key);

CREATE TABLE IF NOT EXISTS site_settings (
  site_id TEXT PRIMARY KEY REFERENCES sites(id) ON DELETE CASCADE,
  presentation TEXT NOT NULL DEFAULT 'none' CHECK (presentation IN ('none', 'mobile', 'tablet', 'desktop')),
  clean_urls INTEGER NOT NULL DEFAULT 1 CHECK (clean_urls IN (0, 1)),
  spa_fallback INTEGER NOT NULL DEFAULT 0 CHECK (spa_fallback IN (0, 1)),
  rewrites_json TEXT,
  not_found_path TEXT,
  keep_until TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS site_versions (
  id TEXT PRIMARY KEY,
  site_id TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  number INTEGER NOT NULL CHECK (number >= 1),
  root_path TEXT NOT NULL,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  file_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  created_by TEXT,
  label TEXT,
  UNIQUE (site_id, number)
);

CREATE INDEX IF NOT EXISTS idx_site_versions_site
  ON site_versions(site_id, number DESC);

CREATE TABLE IF NOT EXISTS site_version_files (
  version_id TEXT NOT NULL REFERENCES site_versions(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  content_type TEXT,
  PRIMARY KEY (version_id, path)
);

CREATE INDEX IF NOT EXISTS idx_site_version_files_r2_key
  ON site_version_files(r2_key);

-- Aggregate-only visit counts by day and device class. No IP, cookie, or user agent stored.
CREATE TABLE IF NOT EXISTS site_visits (
  site_id TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  device TEXT NOT NULL CHECK (device IN ('mobile', 'tablet', 'desktop', 'other')),
  visits INTEGER NOT NULL DEFAULT 0 CHECK (visits >= 0),
  PRIMARY KEY (site_id, day, device)
);

CREATE INDEX IF NOT EXISTS idx_site_visits_day
  ON site_visits(day);

CREATE TABLE IF NOT EXISTS site_visit_marks (
  site_id TEXT PRIMARY KEY REFERENCES sites(id) ON DELETE CASCADE,
  first_visit_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_visit_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS collections (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  slug TEXT,
  title TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  deleted_at TEXT,
  org_id TEXT
);

CREATE INDEX IF NOT EXISTS idx_collections_user
  ON collections(user_id);
CREATE INDEX IF NOT EXISTS idx_collections_org
  ON collections(org_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_collections_active_slug
  ON collections(slug)
  WHERE slug IS NOT NULL AND deleted_at IS NULL;

-- Collections share the same <label>.vanish.sh namespace with live sites and
-- domain reservations. Keep every new or updated claim exclusive at the DB level.
CREATE TRIGGER IF NOT EXISTS trg_collections_slug_claim_insert
BEFORE INSERT ON collections
WHEN NEW.deleted_at IS NULL
  AND (
    EXISTS (
      SELECT 1
      FROM sites
      WHERE deleted_at IS NULL
        AND (
          id = NEW.id
          OR slug = NEW.id
          OR (NEW.slug IS NOT NULL AND (id = NEW.slug OR slug = NEW.slug))
        )
    )
    OR EXISTS (
      SELECT 1
      FROM domain_reservations
      WHERE slug = NEW.id
         OR (NEW.slug IS NOT NULL AND slug = NEW.slug)
    )
    OR EXISTS (
      SELECT 1
      FROM collections
      WHERE deleted_at IS NULL
        AND (
          id = NEW.id
          OR slug = NEW.id
          OR (NEW.slug IS NOT NULL AND (id = NEW.slug OR slug = NEW.slug))
        )
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'vanish_slug_claim_conflict');
END;

CREATE TRIGGER IF NOT EXISTS trg_collections_slug_claim_update
BEFORE UPDATE OF id, slug, deleted_at ON collections
WHEN NEW.deleted_at IS NULL
  AND (OLD.deleted_at IS NOT NULL OR NEW.id != OLD.id OR NEW.slug IS NOT OLD.slug)
  AND (
    EXISTS (
      SELECT 1
      FROM sites
      WHERE deleted_at IS NULL
        AND (
          id = NEW.id
          OR slug = NEW.id
          OR (NEW.slug IS NOT NULL AND (id = NEW.slug OR slug = NEW.slug))
        )
    )
    OR EXISTS (
      SELECT 1
      FROM domain_reservations
      WHERE slug = NEW.id
         OR (NEW.slug IS NOT NULL AND slug = NEW.slug)
    )
    OR EXISTS (
      SELECT 1
      FROM collections
      WHERE deleted_at IS NULL
        AND id != OLD.id
        AND (
          id = NEW.id
          OR slug = NEW.id
          OR (NEW.slug IS NOT NULL AND (id = NEW.slug OR slug = NEW.slug))
        )
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'vanish_slug_claim_conflict');
END;

CREATE TABLE IF NOT EXISTS collection_sites (
  collection_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
  site_id TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  position INTEGER NOT NULL DEFAULT 0,
  label TEXT,
  PRIMARY KEY (collection_id, site_id)
);

CREATE INDEX IF NOT EXISTS idx_collection_sites_order
  ON collection_sites(collection_id, position);
CREATE INDEX IF NOT EXISTS idx_collection_sites_site
  ON collection_sites(site_id);

CREATE TABLE IF NOT EXISTS pending_r2_deletions (
  r2_key TEXT PRIMARY KEY,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS bundles (
  id TEXT PRIMARY KEY,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  upload_token TEXT,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  file_count INTEGER NOT NULL DEFAULT 0,
  expected_file_count INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT,
  published_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  deleted_at TEXT,
  org_id TEXT
);

CREATE INDEX IF NOT EXISTS idx_bundles_user ON bundles(user_id);
CREATE INDEX IF NOT EXISTS idx_bundles_org ON bundles(org_id);
CREATE INDEX IF NOT EXISTS idx_bundles_expires ON bundles(expires_at) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_bundles_expires_datetime
  ON bundles(datetime(expires_at))
  WHERE expires_at IS NOT NULL AND deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS bundle_files (
  bundle_id TEXT NOT NULL REFERENCES bundles(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  filename TEXT NOT NULL,
  content_type TEXT,
  size_bytes INTEGER NOT NULL,
  r2_key TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (bundle_id, path)
);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  scope TEXT NOT NULL,
  owner TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  status INTEGER NOT NULL,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL DEFAULT (datetime('now', '+48 hours')),
  PRIMARY KEY (scope, owner, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_idempotency_expires ON idempotency_keys(expires_at);
CREATE INDEX IF NOT EXISTS idx_idempotency_expires_datetime
  ON idempotency_keys(datetime(expires_at));

-- Temporary sessions for CLI login flow
CREATE TABLE IF NOT EXISTS auth_sessions (
  session_id TEXT PRIMARY KEY,
  api_key TEXT,
  username TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_auth_sessions_expires_datetime
  ON auth_sessions(datetime(expires_at));

-- Privacy-light product funnel events. Properties must never include filenames,
-- paths, tokens, keys, email addresses, or content.
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  site_id TEXT REFERENCES sites(id) ON DELETE SET NULL,
  upload_id TEXT REFERENCES uploads(id) ON DELETE SET NULL,
  properties TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_events_name_created ON events(name, created_at);
CREATE INDEX IF NOT EXISTS idx_events_user_created ON events(user_id, created_at) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_events_site_name ON events(site_id, name) WHERE site_id IS NOT NULL;

-- Rate limiting
CREATE TABLE IF NOT EXISTS rate_limits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  identifier TEXT NOT NULL,
  action TEXT NOT NULL DEFAULT 'upload',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_rate_limits_lookup
  ON rate_limits(identifier, action, created_at);
CREATE INDEX IF NOT EXISTS idx_rate_limits_created
  ON rate_limits(created_at);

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
