import { Hono } from 'hono';
import { nanoid } from 'nanoid';
import type { Env } from '../types.js';
import { TIER_LIMITS, BLOCKED_EXTENSIONS, ALLOWED_IMAGE_EXTENSIONS, isPaidTier } from '../types.js';
import { requestOrgId } from '../lib/orgs.js';
import { calculateExpiry } from '../lib/expiry.js';
import { guessContentType } from '../lib/content-type.js';
import { getActiveStorageBytes } from '../lib/storage.js';
import { getSizedRequestBody } from '../lib/request-body.js';
import { describeAccess, getUploadAccess, prepareAccessPolicy } from '../lib/site-access.js';
import {
  getIdempotencyKey,
  getIdempotencyOwner,
  getIdempotentReplay,
  clearIdempotencyReservation,
  completeIdempotentResponse,
  reserveIdempotencyKey,
  structuredError,
} from '../lib/api-response.js';

const upload = new Hono<{ Bindings: Env }>();

upload.post('/upload', async (c) => {
  const tier = c.get('tier');
  const user = c.get('user');
  const limits = TIER_LIMITS[tier];
  const orgId = requestOrgId(c);
  const idempotencyKey = getIdempotencyKey(c.req.raw);
  const idempotencyOwner = getIdempotencyOwner(
    user,
    c.req.header('CF-Connecting-IP') || null,
    c.req.header('X-Forwarded-For') || null,
    orgId,
    c.get('apiKeyKind'),
  );

  if ((c.req.header('Idempotency-Key') || c.req.header('X-Idempotency-Key')) && !idempotencyKey) {
    return c.json(structuredError('invalid_idempotency_key', 'Invalid idempotency key', 400), 400);
  }

  if (idempotencyKey) {
    const replay = await getIdempotentReplay(c.env, 'upload', idempotencyOwner, idempotencyKey);
    if (replay) {
      return c.json(replay.body, replay.status as 200 | 201);
    }
  }

  // Get filename from header or query param
  const filename = c.req.header('X-Filename')
    || c.req.query('filename')
    || 'upload';

  // Check blocked extensions
  const ext = filename.includes('.') ? '.' + filename.split('.').pop()!.toLowerCase() : '';
  if (BLOCKED_EXTENSIONS.has(ext)) {
    return c.json(structuredError('blocked_file_type', `File type ${ext} is not allowed`, 400), 400);
  }

  if (c.req.header('X-Access-Mode') && c.req.header('X-Access-Mode') !== 'link' && !user) {
    return c.json(structuredError('auth_required', 'Access protection requires login', 401), 401);
  }

  // Image-only restriction for anonymous tier
  if (limits.imageOnly) {
    if (!ext || !ALLOWED_IMAGE_EXTENSIONS.has(ext)) {
      return c.json(structuredError(
        'anonymous_image_only',
        'Anonymous uploads are limited to images only. Allowed: png, jpg, gif, webp, svg, avif, heic. Login for other file types: vanish login',
        400,
        { hint: 'Login for other file types: vanish login', upgradeRequired: true },
      ), 400);
    }
  }

  const requestBody = getSizedRequestBody(c.req.raw, limits.maxFileSize);
  if (!requestBody.ok && requestBody.reason === 'length_required') {
    return c.json(structuredError('length_required', 'Content-Length header is required for uploads', 411), 411);
  }
  if (!requestBody.ok && requestBody.reason === 'invalid_length') {
    return c.json(structuredError('invalid_content_length', 'Content-Length header must be a valid non-negative integer', 400), 400);
  }
  if (!requestBody.ok && requestBody.reason === 'empty') {
    return c.json(structuredError('empty_file', 'Empty file', 400), 400);
  }
  if (!requestBody.ok) {
    const maxMB = Math.round(limits.maxFileSize / (1024 * 1024));
    return c.json({
      ...structuredError('file_too_large', `File too large. Max ${maxMB}MB for ${tier} tier.`, 413, {
        limits: { maxBytes: limits.maxFileSize },
        upgradeRequired: !isPaidTier(tier),
      }),
      maxBytes: limits.maxFileSize,
    }, 413);
  }
  const { body, size } = requestBody;

  // Check total storage quota
  if (limits.maxTotalStorage && orgId) {
    const currentUsage = await getActiveStorageBytes(c.env, orgId);
    if (currentUsage + size > limits.maxTotalStorage) {
      const maxMB = Math.round(limits.maxTotalStorage / (1024 * 1024));
      const usedMB = Math.round(currentUsage / (1024 * 1024));
      return c.json({
        ...structuredError('storage_quota_exceeded', `Storage quota exceeded. ${usedMB}MB used of ${maxMB}MB for ${tier} tier.`, 413, {
          limits: { maxTotalBytes: limits.maxTotalStorage, usedBytes: currentUsage },
          upgradeRequired: !isPaidTier(tier),
        }),
        maxTotalBytes: limits.maxTotalStorage,
        usedBytes: currentUsage,
      }, 413);
    }
  }

  // Detect content type
  const contentType = c.req.header('Content-Type') === 'application/octet-stream'
    ? guessContentType(filename)
    : c.req.header('Content-Type') || guessContentType(filename);

  // Validate content type for image-only tiers
  if (limits.imageOnly && !contentType.startsWith('image/')) {
    return c.json(structuredError(
      'anonymous_image_only',
      `Anonymous uploads are limited to images only. Detected type: ${contentType}. Login to upload other files: vanish login`,
      400,
      { hint: 'Login to upload other files: vanish login', upgradeRequired: true },
    ), 400);
  }

  // Parse optional custom TTL (days) — paid tiers only
  const daysParam = c.req.header('X-Expires-Days') || c.req.query('days');
  let customDays: number | undefined;
  if (daysParam !== undefined && daysParam !== null) {
    const parsed = parseInt(daysParam, 10);
    if (isNaN(parsed) || parsed < 1) {
      return c.json(structuredError('invalid_days', 'Invalid days parameter. Must be a positive integer.', 400), 400);
    }
    if (!limits.customTtl) {
      return c.json(structuredError(
        'custom_ttl_requires_pro',
        `Custom TTL is only available on paid plans. Current tier: ${tier}.`,
        403,
        { hint: 'Upgrade with: vanish upgrade', upgradeRequired: true },
      ), 403);
    }
    if (parsed > limits.maxCustomExpiryDays) {
      return c.json(structuredError('custom_ttl_too_long', `Maximum custom TTL is ${limits.maxCustomExpiryDays} days.`, 400), 400);
    }
    customDays = parsed;
  }

  const id = nanoid(12);
  const expiresAt = calculateExpiry(tier, customDays);

  // Optional protection, applied in the same batch as the upload row so the
  // file is never briefly public. The password header is percent-encoded.
  const accessMode = c.req.header('X-Access-Mode');
  const preparedAccess = accessMode
    ? await prepareAccessPolicy(c.env, { kind: 'upload', id }, {
      mode: accessMode,
      password: decodeHeaderValue(c.req.header('X-Access-Password')),
      emails: c.req.header('X-Access-Emails'),
    }, user ? tier : null)
    : null;
  if (preparedAccess && !preparedAccess.ok) {
    return c.json(structuredError(preparedAccess.code, preparedAccess.error, preparedAccess.status), preparedAccess.status);
  }

  if (idempotencyKey) {
    const reservation = await reserveIdempotencyKey(c.env, 'upload', idempotencyOwner, idempotencyKey);
    if (!reservation.ok) {
      return c.json(reservation.body, reservation.status as 200 | 201 | 409);
    }
  }

  try {
    // Stream directly to R2 so large uploads do not consume Worker isolate memory.
    await c.env.BUCKET.put(id, body, {
      httpMetadata: {
        contentType: contentType,
      },
      customMetadata: {
        filename,
        uploadedBy: user?.id || 'anonymous',
      },
    });

    // Record in D1
    const insertUpload = c.env.DB.prepare(`
      INSERT INTO uploads (id, user_id, org_id, filename, content_type, size_bytes, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).bind(id, user?.id || null, orgId, filename, contentType, size, expiresAt);
    if (preparedAccess?.ok) {
      await c.env.DB.batch([insertUpload, preparedAccess.statement]);
    } else {
      await insertUpload.run();
    }
  } catch (err) {
    if (idempotencyKey) {
      await clearIdempotencyReservation(c.env, 'upload', idempotencyOwner, idempotencyKey).catch(clearErr => {
        console.error('Failed to clear upload idempotency reservation:', clearErr);
      });
    }
    throw err;
  }

  const fileExt = filename.includes('.') ? filename.split('.').pop()!.toLowerCase() : '';
  const url = fileExt ? `${c.env.BASE_URL}/f/${id}.${fileExt}` : `${c.env.BASE_URL}/f/${id}`;

  const result = {
    url,
    id,
    filename,
    size,
    expires: expiresAt,
    tier,
    deletable: Boolean(user),
    ...(preparedAccess?.ok ? { access: { uploadId: id, ...describeAccess(await getUploadAccess(c.env, id), false) } } : {}),
  };

  if (idempotencyKey) {
    try {
      await completeIdempotentResponse(c.env, 'upload', idempotencyOwner, idempotencyKey, 201, result);
    } catch (err) {
      console.error('Failed to record upload idempotency response:', err);
    }
  }

  return c.json(result, 201);
});

export default upload;

function decodeHeaderValue(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
