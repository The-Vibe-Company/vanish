-- Slug lookups that include deleted sites: `id = ? OR slug = ?` searches,
-- slug tombstones, the slug claim triggers and site health (issue #114).
-- Building it writes one row per site with a slug. Additive only.
CREATE INDEX IF NOT EXISTS idx_sites_slug
  ON sites(slug)
  WHERE slug IS NOT NULL;
