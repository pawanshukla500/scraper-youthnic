'use strict';

/**
 * Shared credential check (Desktop Agent Protocol §2): Neon Auth first when
 * configured, then the local bcrypt hash — same order as the web POST /login.
 * Always runs a bcrypt compare (against a dummy hash for unknown users) so
 * the response time does not reveal whether the account exists.
 */

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const auth = require('./auth');
const neonAuth = require('./neonAuth');
const logger = require('./logger');

const DUMMY_HASH = bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), 10);

/**
 * @returns {Promise<{user: object, via: 'neon'|'local'}|null>}
 *   Null when the credentials do not match any account.
 */
async function authenticate(email, password) {
  const e = String(email || '').trim().toLowerCase();
  const p = String(password || '');

  if (e && p && neonAuth.neonAuthUrl()) {
    try {
      const neonSession = await neonAuth.signInNeonAuth({ email: e, password: p });
      const neonUser = neonSession.user || {};
      const user = await neonAuth.bridgeNeonUser({
        neonUserId: neonUser.id || null,
        email: neonUser.email || e,
        name: neonUser.name || e.split('@')[0],
      });
      if (user) return { user, via: 'neon' };
    } catch (err) {
      logger.warn({ err: err.message, email: e }, 'Neon Auth sign-in failed — trying local password');
    }
  }

  const local = e ? await auth.findByEmail(e) : null;
  let ok = false;
  try {
    ok = await bcrypt.compare(p, local?.password_hash || DUMMY_HASH);
  } catch (_) {
    ok = false;
  }
  if (!local || !ok) return null;
  return { user: (await auth.findById(local.id)) || local, via: 'local' };
}

module.exports = { authenticate };
