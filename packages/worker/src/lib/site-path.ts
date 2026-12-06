/**
 * Small reserved set for child subdomain labels under a customer-owned custom
 * domain or reserved vanish.sh namespace (e.g. `docs.studio.example.com` and
 * `app.studio.vanish.sh` remain allowed).
 */
export const RESERVED_CHILD_LABELS = new Set([
  'api',
  'auth',
  'dashboard',
  'f',
  'sites',
  'static',
  'upload',
  'www',
]);

export const RESERVED_SITE_SLUGS = new Set([
  ...RESERVED_CHILD_LABELS,
  'admin',
  'app',
  'assets',
  'billing',
  'blog',
  'cdn',
  'collections',
  'demo',
  'dev',
  'docs',
  'help',
  'login',
  'mail',
  's',
  'staging',
  'status',
  'support',
  'test',
  'tvc',
  'vanish',
]);

export function normalizeSitePath(input: string): string | null {
  let path = input.trim().replaceAll('\\', '/');

  while (path.startsWith('./')) {
    path = path.slice(2);
  }

  if (!path || path.startsWith('/') || /[\x00-\x1F\x7F]/.test(path)) {
    return null;
  }

  const segments = path.split('/');
  if (segments.some(segment => !segment || segment === '.' || segment === '..')) {
    return null;
  }

  return segments.join('/');
}

export function normalizeSiteSlug(input: string): string | null {
  const slug = input.trim().toLowerCase();

  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(slug)) {
    return null;
  }

  if (RESERVED_SITE_SLUGS.has(slug)) {
    return null;
  }

  return slug;
}
