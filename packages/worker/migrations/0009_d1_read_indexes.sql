-- Indexes for lookups that scanned whole tables (issue #114). Additive only.

-- Site lookups by slug, including deleted sites: `id = ? OR slug = ?`
-- searches, slug tombstones, slug claim triggers and site health.
CREATE INDEX IF NOT EXISTS idx_sites_slug
  ON sites(slug)
  WHERE slug IS NOT NULL;

-- "Is this R2 object still live?" probes in storage and version accounting.
CREATE INDEX IF NOT EXISTS idx_site_files_r2_key
  ON site_files(site_id, r2_key);

-- The hourly cleanup deletes rate limit rows by age.
CREATE INDEX IF NOT EXISTS idx_rate_limits_created
  ON rate_limits(created_at);
