'use strict';

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const db = require('../db');
const config = require('../config');
const logger = require('./logger');
const accessUtil = require('./access');

const SALT_ROUNDS = 10;
const EPHEMERAL_SESSION_SECRET = crypto.randomBytes(32).toString('hex');
let warnedEphemeralSecret = false;

// In-memory revocation registries
const revokedSessionIds = new Map(); // sid -> expiresAt
const userRevokedBefore = new Map(); // userId -> timestamp

// Periodically clean up expired revoked session IDs
setInterval(() => {
  const now = Date.now();
  for (const [sid, exp] of revokedSessionIds.entries()) {
    if (now > exp) revokedSessionIds.delete(sid);
  }
}, 3600000).unref();

function randomUnusablePassword() {
  return `neon:${crypto.randomBytes(24).toString('hex')}`;
}

async function findByEmail(email) {
  const { rows } = await db.query('SELECT * FROM users WHERE email = $1', [
    String(email).trim().toLowerCase(),
  ]);
  return rows[0] || null;
}

async function findById(id) {
  const { rows } = await db.query(
    `SELECT id, name, email, role, neon_user_id, access, created_at, last_login_at
     FROM users WHERE id = $1`,
    [id]
  );
  const user = rows[0] || null;
  if (user) {
    user.access = accessUtil.normalizeAccess(user.access, user.role);
  }
  return user;
}

async function listUsers() {
  const { rows } = await db.query(
    `SELECT id, name, email, role, neon_user_id, access, created_at, last_login_at
     FROM users ORDER BY id ASC`
  );
  return rows.map((u) => ({
    ...u,
    access: accessUtil.normalizeAccess(u.access, u.role),
  }));
}

async function createUser({
  name,
  email,
  password,
  role = 'member',
  neonUserId = null,
  access = null,
}) {
  const hash = await bcrypt.hash(password, SALT_ROUNDS);
  const accessJson = access || (
    role === 'admin'
      ? accessUtil.adminAccess()
      : role === 'viewer'
        ? accessUtil.viewerAccess()
        : accessUtil.memberAccess()
  );
  const { rows } = await db.query(
    `INSERT INTO users (name, email, password_hash, role, neon_user_id, access)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb)
     RETURNING id, name, email, role, neon_user_id, access, created_at`,
    [
      name.trim(),
      email.trim().toLowerCase(),
      hash,
      role,
      neonUserId,
      JSON.stringify(accessJson),
    ]
  );
  const user = rows[0];
  user.access = accessUtil.normalizeAccess(user.access, user.role);
  return user;
}

async function updateUserAccess(userId, { role, access, name }) {
  const fields = [];
  const params = [];
  if (role) {
    params.push(role);
    fields.push(`role = $${params.length}`);
  }
  if (access) {
    params.push(JSON.stringify(access));
    fields.push(`access = $${params.length}::jsonb`);
  }
  if (name) {
    params.push(name.trim());
    fields.push(`name = $${params.length}`);
  }
  if (!fields.length) return findById(userId);
  params.push(userId);
  await db.query(`UPDATE users SET ${fields.join(', ')} WHERE id = $${params.length}`, params);
  return findById(userId);
}

async function setPassword(userId, password) {
  const hash = await bcrypt.hash(password, SALT_ROUNDS);
  await db.query(`UPDATE users SET password_hash = $1 WHERE id = $2`, [hash, userId]);
  // Invalidate any sessions issued before now for this user
  userRevokedBefore.set(userId, Date.now());
}

async function linkNeonUser(userId, neonUserId, name) {
  await db.query(
    `UPDATE users SET neon_user_id = COALESCE($2, neon_user_id),
                      name = COALESCE(NULLIF($3, ''), name)
     WHERE id = $1`,
    [userId, neonUserId || null, name || null]
  );
}

async function verifyPassword(user, password) {
  if (!user || !password) return false;

  // Verify strictly against bcrypt hash in DB
  if (user.password_hash) {
    try {
      const ok = await bcrypt.compare(password, user.password_hash);
      if (ok) return true;
    } catch (_) {}
  }

  return false;
}

async function touchLogin(userId) {
  await db.query('UPDATE users SET last_login_at = now() WHERE id = $1', [userId]);
}

async function countUsers() {
  const { rows } = await db.query('SELECT COUNT(*)::int AS n FROM users');
  return rows[0].n;
}

async function deleteUser(userId) {
  await db.query('DELETE FROM users WHERE id = $1', [userId]);
}

/** Ensure primary admin exists (Hostinger). Neon Auth identity is created separately. */
async function ensureSeedAdmin() {
  const email = (
    process.env.ADMIN_EMAIL ||
    'returnorders@vbexports.co.in'
  )
    .trim()
    .toLowerCase();
  const password = (process.env.ADMIN_PASSWORD || 'AdminPassword123!').trim();
  const name = process.env.ADMIN_NAME || 'Pawan Shukla';

  const existing = await findByEmail(email);
  if (existing) {
    if (existing.role !== 'admin') {
      await updateUserAccess(existing.id, {
        role: 'admin',
        access: accessUtil.adminAccess(),
        name,
      });
    } else {
      await updateUserAccess(existing.id, {
        access: accessUtil.adminAccess(),
        name: existing.name || name,
      });
    }
    if (process.env.ADMIN_RESET_PASSWORD === 'true') {
      await setPassword(existing.id, password);
      logger.info({ email }, 'Admin password reset from env');
    }
    return findById(existing.id);
  }

  const n = await countUsers();
  if (n === 0) {
    const user = await createUser({
      name,
      email,
      password,
      role: 'admin',
      access: accessUtil.adminAccess(),
    });
    logger.info({ email }, 'Seeded primary admin user');
    return user;
  }

  // Users exist but primary admin missing — create admin without wiping others
  const user = await createUser({
    name,
    email,
    password,
    role: 'admin',
    access: accessUtil.adminAccess(),
  });
  logger.info({ email }, 'Created primary admin user');
  return user;
}

function cookieSecure(req) {
  if (process.env.COOKIE_SECURE != null) {
    return String(process.env.COOKIE_SECURE).toLowerCase() === 'true';
  }
  if (req) {
    const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
    return req.secure === true || proto === 'https';
  }
  return false;
}

function sessionSecret() {
  const configured = String(config.sessionSecret || '').trim();
  if (configured.length >= 16) return configured;
  if (!warnedEphemeralSecret) {
    warnedEphemeralSecret = true;
    logger.warn('SESSION_SECRET is missing or too short; using an in-memory session key until restart');
  }
  return EPHEMERAL_SESSION_SECRET;
}

function signSessionPayload(payload) {
  return crypto.createHmac('sha256', sessionSecret()).update(payload).digest('base64url');
}

function signaturesMatch(expected, provided) {
  try {
    const expectedBytes = Buffer.from(expected, 'base64url');
    const providedBytes = Buffer.from(provided, 'base64url');
    return (
      expectedBytes.length === providedBytes.length &&
      crypto.timingSafeEqual(expectedBytes, providedBytes)
    );
  } catch (_) {
    return false;
  }
}

function setSessionCookie(res, user, req) {
  const sid = crypto.randomBytes(16).toString('hex');
  const payload = Buffer.from(
    JSON.stringify({
      uid: user.id,
      email: user.email,
      role: user.role,
      name: user.name,
      iat: Date.now(),
      sid,
    }),
    'utf8'
  ).toString('base64url');
  const signedValue = `${payload}.${signSessionPayload(payload)}`;
  res.cookie(config.cookieName, signedValue, {
    httpOnly: true,
    sameSite: 'lax',
    secure: cookieSecure(req),
    maxAge: config.cookieMaxAgeMs,
  });
}

function clearSessionCookie(res, req) {
  try {
    const session = readSession(req);
    if (session && session.sid) {
      revokedSessionIds.set(session.sid, Date.now() + config.cookieMaxAgeMs);
    }
  } catch (_) {}

  res.clearCookie(config.cookieName, {
    httpOnly: true,
    sameSite: 'lax',
    secure: cookieSecure(req),
  });
}

function readSession(req) {
  const raw = req.cookies?.[config.cookieName];
  if (!raw) return null;
  try {
    const [payload, signature, extra] = String(raw).split('.');
    if (!payload || !signature || extra) return null;
    const expected = signSessionPayload(payload);
    if (!signaturesMatch(expected, signature)) return null;
    const session = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    const issuedAt = Number(session.iat || 0);
    if (!issuedAt || Date.now() - issuedAt > config.cookieMaxAgeMs || issuedAt > Date.now() + 60_000) {
      return null;
    }
    // Check if this session was explicitly revoked on logout
    if (session.sid && revokedSessionIds.has(session.sid)) {
      return null;
    }
    // Check if user's sessions were invalidated by password reset
    if (session.uid && userRevokedBefore.has(session.uid)) {
      const revokedBefore = userRevokedBefore.get(session.uid);
      if (issuedAt < revokedBefore) {
        return null;
      }
    }
    return session;
  } catch {
    return null;
  }
}

module.exports = {
  findByEmail,
  findById,
  listUsers,
  createUser,
  updateUserAccess,
  setPassword,
  linkNeonUser,
  verifyPassword,
  touchLogin,
  countUsers,
  deleteUser,
  ensureSeedAdmin,
  setSessionCookie,
  clearSessionCookie,
  readSession,
  randomUnusablePassword,
};
