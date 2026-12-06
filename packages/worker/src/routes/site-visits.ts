import { Hono } from 'hono';
import type { Env } from '../types.js';
import { structuredError } from '../lib/api-response.js';
import { DEFAULT_VISIT_DAYS, getSiteVisits, visitDayLimit } from '../lib/visits.js';
import { orgOwnsResource } from '../lib/orgs.js';
import { getSiteByIdentifier } from './sites.js';

const visits = new Hono<{ Bindings: Env }>();

visits.get('/sites/:id/visits', async (c) => {
  c.header('Cache-Control', 'private, no-store');
  const user = c.get('user');
  const dayLimit = visitDayLimit(c.get('tier'));
  if (!user || !dayLimit) {
    return c.json(structuredError('auth_required', 'Authentication required', 401, { hint: 'Run: vanish login' }), 401);
  }

  const site = await getSiteByIdentifier(c.env, c.req.param('id'));
  if (!site || !orgOwnsResource(c.get('org'), site)) {
    return c.json(structuredError('site_not_found', 'Site not found', 404), 404);
  }

  const raw = c.req.query('days');
  const daysRequested = raw === undefined ? DEFAULT_VISIT_DAYS : Number(raw);
  if ((raw !== undefined && !/^\d+$/.test(raw)) || !Number.isSafeInteger(daysRequested) || daysRequested < 1) {
    return c.json(structuredError('invalid_days', 'days must be a positive integer', 400), 400);
  }

  const daysApplied = Math.min(daysRequested, dayLimit);
  const report = await getSiteVisits(c.env.DB, site.id, daysApplied);
  return c.json({ ...report, daysRequested, daysApplied });
});

export default visits;
