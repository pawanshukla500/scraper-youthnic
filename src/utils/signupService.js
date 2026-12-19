'use strict';

/**
 * Self-signup with admin approval (Protocol §7): creates a member account
 * with pending access (no marketplaces/panels) until an admin approves it
 * in /admin/users. Used by POST /register (page) and POST /api/auth/signup.
 */

const auth = require('./auth');
const accessUtil = require('./access');
const neonAuth = require('./neonAuth');
const logger = require('./logger');

const RATE_LIMIT_PER_HOUR = 5;
const RATE_WINDOW_MS = 60 * 60 * 1000;
const attemptsByIp = new Map();

function signupError(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

function checkRateLimit(ip) {
  const key = String(ip || 'unknown');
  const now = Date.now();
  const hit = attemptsByIp.get(key);
  if (!hit || now > hit.resetAt) {
    attemptsByIp.set(key, { count: 1, resetAt: now + RATE_WINDOW_MS });
    return { limited: false, retryAfterSec: 0 };
  }
  hit.count += 1;
  if (hit.count > RATE_LIMIT_PER_HOUR) {
    return { limited: true, retryAfterSec: Math.max(1, Math.ceil((hit.resetAt - now) / 1000)) };
  }
  return { limited: false, retryAfterSec: 0 };
}

function resetSignupRateLimits() {
  attemptsByIp.clear();
}

function validatePassword(password) {
  const p = String(password || '');
  if (p.length < 10 || !/[A-Za-z]/.test(p) || !/\d/.test(p)) {
    throw signupError(400, 'weak_password', 'Password must be at least 10 characters and include a letter and a number');
  }
}

/**
 * @returns {Promise<{user: object, honeypot?: false}|{honeypot: true, user: null}>}
 * Throws signupError with .status/.code on validation/duplicate/rate-limit.
 */
async function signup({ name, email, password, honeypot }, ip) {
  // Honeypot filled → pretend success, create nothing.
  if (honeypot && String(honeypot).trim()) return { honeypot: true, user: null };

  const { limited, retryAfterSec } = checkRateLimit(ip);
  if (limited) {
    const err = signupError(429, 'rate_limited', 'Too many signup attempts — try again later');
    err.retryAfterSec = retryAfterSec;
    throw err;
  }

  const cleanName = String(name || '').trim();
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!cleanName || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    throw signupError(400, 'bad_request', 'A name and a valid email are required');
  }
  validatePassword(password);

  if (await auth.findByEmail(cleanEmail)) {
    throw signupError(409, 'email_exists', 'An account with this email already exists');
  }

  const user = await auth.createUser({
    name: cleanName,
    email: cleanEmail,
    password: String(password),
    role: 'member',
    access: accessUtil.pendingAccess(),
  });

  if (neonAuth.neonAuthUrl()) {
    try {
      await neonAuth.createNeonAuthUser({ name: cleanName, email: cleanEmail, password: String(password) });
    } catch (err) {
      logger.warn({ err: err.message, email: cleanEmail }, 'Neon Auth signup identity create failed (best effort)');
    }
  }

  try {
    const { notify } = require('./notify');
    await notify('new_signup', `New signup awaiting approval: ${cleanEmail}`, {
      userId: user.id,
      email: cleanEmail,
      name: cleanName,
    });
  } catch (err) {
    logger.warn({ err: err.message }, 'Signup admin notification failed (best effort)');
  }

  logger.info({ userId: user.id, email: cleanEmail }, 'New signup created pending approval');
  return { user, honeypot: false };
}

module.exports = { signup, validatePassword, checkRateLimit, resetSignupRateLimits, RATE_LIMIT_PER_HOUR };
