-- Site platform contract: settings, versions, aggregate visit stats, and collections.
-- Additive only and backward compatible with currently deployed worker code.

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
  deleted_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_collections_user
  ON collections(user_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_collections_active_slug
  ON collections(slug)
  WHERE slug IS NOT NULL AND deleted_at IS NULL;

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
