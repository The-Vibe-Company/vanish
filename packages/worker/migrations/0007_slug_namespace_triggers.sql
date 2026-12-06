-- Enforce cross-table public slug exclusivity in SQLite and drop the legacy
-- users.tier -> personal org mirror trigger added in 0006_orgs.sql.
--
-- Additive and safe on existing production data:
-- * BEFORE INSERT / BEFORE UPDATE triggers only guard future writes, so any
--   pre-existing cross-table duplicates in production do not cause this
--   migration to fail and no existing rows are mutated.
-- * To inspect any pre-existing cross-table duplicates before/after deploy:
--     WITH claims(kind, id, label) AS (
--       SELECT 'site_id', id, id FROM sites WHERE deleted_at IS NULL
--       UNION ALL
--       SELECT 'site_slug', id, slug FROM sites WHERE deleted_at IS NULL AND slug IS NOT NULL
--       UNION ALL
--       SELECT 'collection_id', id, id FROM collections WHERE deleted_at IS NULL
--       UNION ALL
--       SELECT 'collection_slug', id, slug FROM collections WHERE deleted_at IS NULL AND slug IS NOT NULL
--       UNION ALL
--       SELECT 'reservation', hostname, slug FROM domain_reservations
--     )
--     SELECT label, COUNT(DISTINCT kind || ':' || id) AS holders
--     FROM claims GROUP BY label HAVING holders > 1;
-- * Tombstones (30-day deleted collections, 400-day retired site slugs) remain
--   enforced in application code (lib/slug-namespace.ts).
-- * Billing now writes directly to orgs, so trg_users_personal_org_plan is dead.

DROP TRIGGER IF EXISTS trg_users_personal_org_plan;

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
