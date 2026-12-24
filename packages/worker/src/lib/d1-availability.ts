import type { Context } from 'hono';
import { structuredError } from './api-response.js';

/** Seconds a client should wait before retrying while D1 refuses queries. */
export const D1_RETRY_AFTER_SECONDS = 60;

// Errors that describe the statement itself (a bug or a guarded conflict), not
// D1 being unable to answer. These keep their usual handling.
const STATEMENT_ERROR = /constraint failed|SQLITE_CONSTRAINT|SQLITE_MISMATCH|SQLITE_RANGE|no such (?:table|column|function)|syntax error|too many SQL variables|datatype mismatch|_conflict|_not_owned|_not_empty|_limit_exceeded|D1_TYPE_ERROR|D1_COLUMN_NOTFOUND/i;
// D1 prefixes its errors with D1_* (D1_ERROR: ..., D1_EXEC_ERROR: ...) and names
// itself in limit and overload messages ("D1 DB is overloaded").
const D1_ERROR = /^D1_[A-Z_]*ERROR\b|\bD1\b/;

/** Whether an error means D1 refused to answer (limits, overload, outage). */
export function isD1UnavailableError(error: unknown): boolean {
  const messages: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current; depth++) {
    if (current instanceof Error) {
      messages.push(current.message);
      current = (current as Error & { cause?: unknown }).cause;
    } else {
      messages.push(String(current));
      break;
    }
  }
  if (messages.some(message => STATEMENT_ERROR.test(message))) return false;
  return messages.some(message => D1_ERROR.test(message));
}

function wantsJson(accept: string | undefined): boolean {
  const value = accept?.toLowerCase() ?? '';
  return value.includes('application/json') || !value.includes('text/html');
}

/**
 * HTTP 503 with Retry-After for a request D1 could not answer. Browsers get a
 * short page; API clients get the structured error body.
 */
export function temporarilyUnavailable(c: Context): Response {
  const headers = new Headers({
    'Retry-After': String(D1_RETRY_AFTER_SECONDS),
    'Cache-Control': 'no-store',
    'X-Robots-Tag': 'noindex, nofollow, noarchive',
    'Access-Control-Allow-Origin': '*',
    Vary: 'Accept',
  });
  if (wantsJson(c.req.header('Accept'))) {
    headers.set('Content-Type', 'application/json; charset=utf-8');
    return new Response(JSON.stringify(structuredError(
      'temporarily_unavailable',
      'Temporarily unavailable. Try again in a minute.',
      503,
      { retryable: true },
    )), { status: 503, headers });
  }
  headers.set('Content-Type', 'text/html; charset=utf-8');
  return new Response(
    '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="robots" content="noindex">'
    + '<title>Temporarily unavailable</title><h1>Temporarily unavailable</h1>'
    + '<p>This page cannot be loaded right now. Try again in a minute.</p></html>',
    { status: 503, headers },
  );
}
