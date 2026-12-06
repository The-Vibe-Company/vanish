import type { Context } from 'hono';

// An org service key may manage org resources, but cannot move its creator's personal hostname.
export function siteSlugActorId(c: Context): string | null {
  return c.get('apiKeyKind') === 'personal' ? c.get('user')?.id ?? null : null;
}

// The expressions are SQL parameters or columns from the calling statement.
export function siteSlugTombstoneExists(slug: string, org: string, actor = 'NULL'): string {
  return `EXISTS (
    SELECT 1 FROM sites AS retired
    WHERE (retired.slug = ${slug} OR retired.id = ${slug})
      AND datetime(retired.deleted_at) > datetime('now', '-400 days')
      AND (retired.org_id IS NULL OR retired.org_id IS NOT ${org})
      AND NOT (
        ${org} IS NOT NULL AND ${actor} IS NOT NULL AND retired.user_id IS ${actor}
        AND retired.org_id IS ('porg_' || retired.user_id)
      )
  )`;
}

export async function isSlugTombstonedFor(
  db: D1Database, slug: string, orgId: string | null, actorId: string | null = null,
): Promise<boolean> {
  const row = await db.prepare(`SELECT ${siteSlugTombstoneExists('?1', '?2', '?3')} AS reserved`)
    .bind(slug, orgId, actorId).first<{ reserved: number }>();
  return row?.reserved === 1;
}

export const SLUG_ADJECTIVES = [
  'amber', 'brave', 'calm', 'clear', 'cosmic', 'crisp', 'daring', 'dusky',
  'fuzzy', 'gentle', 'golden', 'happy', 'hidden', 'lively', 'lucky', 'mellow',
  'neon', 'nimble', 'quiet', 'rapid', 'silver', 'solar', 'tiny', 'velvet',
];
export const SLUG_NOUNS = [
  'atlas', 'brook', 'canyon', 'comet', 'delta', 'ember', 'field', 'forest',
  'harbor', 'island', 'lagoon', 'meadow', 'nova', 'orbit', 'pixel', 'river',
  'signal', 'spark', 'stone', 'summit', 'tempo', 'valley', 'wave', 'willow',
];

// Match the generator for records created before explicit slug choices were recorded.
export function generatedSlugSql(slug: string): string {
  return `(
    (length(${slug}) = 17 AND ${slug} GLOB 'site-*' AND substr(${slug}, 6) NOT GLOB '*[^a-z0-9]*')
    OR EXISTS (
      SELECT 1 FROM json_each('${JSON.stringify(SLUG_ADJECTIVES)}') a
      JOIN json_each('${JSON.stringify(SLUG_NOUNS)}') n
        ON ${slug} GLOB a.value || '-' || n.value || '-[a-z0-9][a-z0-9]'
      WHERE a.value = substr(${slug}, 1, instr(${slug}, '-') - 1)
    )
  )`;
}

export function markCustomSiteSlug(db: D1Database, siteId: string): D1PreparedStatement {
  return db.prepare(`
    INSERT OR IGNORE INTO events (id, name, user_id, site_id)
    SELECT 'site_custom_slug:' || id, 'site_custom_slug', user_id, id FROM sites
    WHERE id = ? AND deleted_at IS NULL AND (expires_at IS NULL OR julianday(expires_at) > julianday('now'))
  `).bind(siteId);
}
