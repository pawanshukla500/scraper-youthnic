'use strict';

/**
 * Device authentication (Protocol §2): `fdw_` bearer tokens (only the sha256
 * hash is stored), sliding 90-day TTL with one-time rotation when <30 days
 * remain, HTTPS gate, and the login rate limiter (5 failures / 15 min per
 * IP+email, in-memory).
 */

const crypto = require('crypto');
const store = require('./desktopStore');
const { requestIsLoopback } = require('./desktopGrant');
const logger = require('./logger');

const TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const REFRESH_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const SEEN_THROTTLE_MS = 30_000;

function generateToken() {
  return `fdw_${crypto.randomBytes(32).toString('base64url')}`;
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token), 'utf8').digest('hex');
}

function tokenExpiry(from = new Date()) {
  return new Date(from.getTime() + TOKEN_TTL_MS);
}

function sendError(res, status, code, error, extra = {}) {
  return res.status(status).json({ ok: false, code, error, ...extra });
}

/** Plaintext rate-limit state, resettable by tests (Protocol §2). */
const loginFailures = new Map();
const RATE_LIMIT = 5;
const RATE_WINDOW_MS = 15 * 60 * 1000;

function rateLimitKey(req, email) {
  const ip = String(req?.ip || req?.socket?.remoteAddress || 'unknown');
  return `${ip}|${String(email || '').trim().toLowerCase()}`;
}

function checkRateLimit(key) {
  const hit = loginFailures.get(key);
  if (!hit) return { limited: false, retryAfterSec: 0 };
  if (Date.now() > hit.resetAt) {
    loginFailures.delete(key);
    return { limited: false, retryAfterSec: 0 };
  }
  if (hit.fails >= RATE_LIMIT) {
    return { limited: true, retryAfterSec: Math.max(1, Math.ceil((hit.resetAt - Date.now()) / 1000)) };
  }
  return { limited: false, retryAfterSec: 0 };
}

function recordLoginFailure(key) {
  const now = Date.now();
  const hit = loginFailures.get(key);
  if (!hit || now > hit.resetAt) {
    loginFailures.set(key, { fails: 1, resetAt: now + RATE_WINDOW_MS });
  } else {
    hit.fails += 1;
  }
}

function recordLoginSuccess(key) {
  loginFailures.delete(key);
}

function resetRateLimits() {
  loginFailures.clear();
}

/**
 * Production requires HTTPS for /api/desktop/* except loopback requesters;
 * ALLOW_INSECURE_DESKTOP_API=true overrides (tests set it).
 */
function httpsGate(req, res, next) {
  if (String(process.env.ALLOW_INSECURE_DESKTOP_API || '').toLowerCase() === 'true') return next();
  if (requestIsLoopback(req)) return next();
  const proto = String(req.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  if (req.secure === true || proto === 'https') return next();
  return sendError(res, 403, 'https_required', 'HTTPS is required for the desktop API');
}

const lastSeenTouch = new Map();

async function requireDevice(req, res, next) {
  try {
    const header = String(req.headers?.authorization || '');
    const match = header.match(/^Bearer\s+(fdw_[A-Za-z0-9_-]+)\s*$/i);
    if (!match) return sendError(res, 401, 'invalid_token', 'A desktop device token is required');

    const device = await store.findDeviceByTokenHash(hashToken(match[1]));
    if (!device || device.revoked_at) {
      return sendError(res, 401, 'invalid_token', 'Invalid desktop device token');
    }
    const expiresAt = new Date(device.token_expires_at).getTime();
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      return sendError(res, 401, 'token_expired', 'Desktop device token has expired');
    }
    if (device.user_role !== 'admin') {
      return sendError(res, 403, 'not_admin', 'Desktop agent access is admin-only');
    }

    req.device = {
      deviceId: device.device_id,
      deviceName: device.device_name,
      platform: device.platform,
      appVersion: device.app_version,
      expiresAt: device.token_expires_at,
    };
    req.user = { id: device.user_id, name: device.user_name, email: device.user_email, role: device.user_role };

    // Sliding TTL: rotate when <30 days remain, and whenever the caller still holds the previous token (it
    // missed the last rotation), so it converges on the current one. The previous token stays valid for 24 h
    // (see rotateDeviceToken), so concurrent requests and lost responses never lock the desktop out.
    if (expiresAt - Date.now() < REFRESH_WINDOW_MS || device.via_previous_token) {
      const freshToken = generateToken();
      const freshExpiry = tokenExpiry();
      await store.rotateDeviceToken(device.device_id, hashToken(freshToken), freshExpiry);
      const tokenRefresh = { token: freshToken, expiresAt: freshExpiry.toISOString() };
      const originalJson = res.json.bind(res);
      res.json = (data) => {
        if (data && typeof data === 'object' && !Array.isArray(data)) {
          return originalJson({ ...data, tokenRefresh });
        }
        return originalJson(data);
      };
    }

    const lastTouch = lastSeenTouch.get(device.device_id) || 0;
    if (Date.now() - lastTouch > SEEN_THROTTLE_MS) {
      lastSeenTouch.set(device.device_id, Date.now());
      store.touchDeviceSeen(device.device_id, req.ip || req.socket?.remoteAddress).catch((err) => {
        logger.warn({ err: err.message }, 'Desktop device last-seen update failed');
      });
    }
    return next();
  } catch (err) {
    logger.warn({ err: err.message }, 'Desktop device auth failed');
    return sendError(res, 503, 'server_error', 'Desktop authentication unavailable');
  }
}

module.exports = {
  TOKEN_TTL_MS,
  REFRESH_WINDOW_MS,
  generateToken,
  hashToken,
  tokenExpiry,
  sendError,
  rateLimitKey,
  checkRateLimit,
  recordLoginFailure,
  recordLoginSuccess,
  resetRateLimits,
  httpsGate,
  requireDevice,
};
