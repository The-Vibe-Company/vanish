/**
 * Determine the rate limit identifier for a request.
 * Authenticated requests are identified by their org id (limits are shared by
 * the org), anonymous ones by IP.
 */
export function getRateLimitIdentifier(
  owner: { id: string } | null,
  cfConnectingIp: string | null,
  xForwardedFor: string | null,
): string {
  if (owner) return owner.id;
  const ip = cfConnectingIp || xForwardedFor?.split(',')[0]?.trim() || 'unknown';
  return `ip:${ip}`;
}
