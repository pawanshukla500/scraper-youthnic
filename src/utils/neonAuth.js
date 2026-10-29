'use strict';

/**
 * Neon Auth verification + Hostinger user bridge.
 * Neon = identity only. Hostinger Postgres = roles / panel access / app data.
 */

const config = require('../config');
const logger = require('./logger');
const auth = require('./auth');
const access = require('./access');

function neonAuthUrl() {
  return (
    process.env.NEON_AUTH_URL ||
    process.env.VITE_NEON_AUTH_URL ||
    ''
  ).replace(/\/$/, '');
}

function appOrigin() {
  return (process.env.APP_PUBLIC_URL || 'https://scraper.youthnic.shop').replace(/\/$/, '');
}

/** Origin Neon Auth already trusts for server-side admin user creation */
function neonTrustedOrigin() {
  const base = neonAuthUrl();
  try {
    return new URL(base).origin;
  } catch {
    return appOrigin();
  }
}

/**
 * Verify a Neon Auth session token against Neon Auth HTTP API.
 */
async function verifyNeonSessionToken(token) {
  const base = neonAuthUrl();
  if (!base) throw new Error('NEON_AUTH_URL is not configured');
  if (!token) throw new Error('Missing Neon Auth session token');

  const res = await fetch(`${base}/get-session`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      Origin: appOrigin(),
    },
  });
  if (!res.ok) {
    throw new Error(`Neon Auth session verify failed (${res.status})`);
  }
  const data = await res.json();
  const user = data?.user || data?.data?.user;
  const session = data?.session || data?.data?.session || data;
  if (!user?.email) throw new Error('Neon Auth response missing user');
  return { user, session };
}

/**
 * Upsert Hostinger user from a verified Neon Auth identity.
 */
async function bridgeNeonUser({ neonUserId, email, name, role }) {
  const existing = await auth.findByEmail(email);
  if (existing) {
    await auth.linkNeonUser(existing.id, neonUserId, name);
    await auth.touchLogin(existing.id);
    return auth.findById(existing.id);
  }

  const created = await auth.createUser({
    name: name || email.split('@')[0],
    email,
    password: auth.randomUnusablePassword(),
    role: role || 'member',
    neonUserId,
    access: role === 'admin' ? access.adminAccess() : access.memberAccess(),
  });
  await auth.touchLogin(created.id);
  return auth.findById(created.id);
}

/**
 * Create user in Neon Auth (server-side sign-up) then Hostinger profile.
 */
async function createNeonAuthUser({ name, email, password }) {
  const base = neonAuthUrl();
  if (!base) throw new Error('NEON_AUTH_URL is not configured');

  const res = await fetch(`${base}/sign-up/email`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      // Neon Console must also trust APP_PUBLIC_URL for browser login.
      // Server-side seed uses the Neon Auth host origin (already trusted).
      Origin: neonTrustedOrigin(),
    },
    body: JSON.stringify({
      name,
      email,
      password,
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (res.ok || res.status === 422 || /already|exists/i.test(String(body.message || body.code || ''))) {
    return { ok: res.ok, status: res.status, body };
  }
  throw new Error(body.message || body.code || `HTTP ${res.status}`);
}

/**
 * Server-side Neon Auth email/password sign-in (avoids browser Invalid origin).
 */
async function signInNeonAuth({ email, password }) {
  const base = neonAuthUrl();
  if (!base) throw new Error('NEON_AUTH_URL is not configured');

  const res = await fetch(`${base}/sign-in/email`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Origin: neonTrustedOrigin(),
    },
    body: JSON.stringify({ email, password }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw Object.assign(new Error(body.message || body.code || 'Invalid email or password'), {
      status: res.status === 401 ? 401 : 400,
      body,
    });
  }
  return body;
}

async function requestNeonPasswordReset(email) {
  const base = neonAuthUrl();
  if (!base) throw new Error('NEON_AUTH_URL is not configured');
  const res = await fetch(`${base}/forget-password`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Origin: neonTrustedOrigin(),
    },
    body: JSON.stringify({
      email,
      redirectTo: `${appOrigin()}/auth-app/auth/reset-password`,
    }),
  });
  return res.ok;
}

module.exports = {
  neonAuthUrl,
  verifyNeonSessionToken,
  bridgeNeonUser,
  createNeonAuthUser,
  signInNeonAuth,
  requestNeonPasswordReset,
  appOrigin,
  neonTrustedOrigin,
};
