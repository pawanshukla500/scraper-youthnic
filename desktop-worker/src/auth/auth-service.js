'use strict';

/**
 * Desktop sign-in (Protocol §8): the agent client signs in against the web
 * server (admin-only device token). When the server is unreachable AND a
 * direct databaseUrl is configured in worker-config.json, login falls back
 * to the legacy DB bcrypt check (admin role required, mode 'offline-db').
 * A saved agent token + cached grant keeps the app usable offline
 * ('degraded'). The local /api/auth/* contract and the legacy token file
 * shape ({success, user, token}) are preserved for the existing UI.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const db = require('../db/db-client');
const bootGrant = require('../agent/boot-grant');

function resolveDataDir() {
  if (process.env.WORKER_DATA_DIR) {
    return path.resolve(process.env.WORKER_DATA_DIR);
  }
  const candidates = [
    path.resolve(__dirname, '..', '..', 'data'),
    path.resolve(__dirname, '..', '..', '..', 'data'),
    path.resolve(process.cwd(), 'data'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return candidates[0];
}

const baseDataDir = resolveDataDir();
const tokenFilePath = path.join(baseDataDir, 'auth-token.json');
const secretFilePath = path.join(baseDataDir, '.signing-secret');

function getSecretKey() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  try {
    if (fs.existsSync(secretFilePath)) {
      const s = fs.readFileSync(secretFilePath, 'utf8').trim();
      if (s.length >= 32) return s;
    }
    const gen = crypto.randomBytes(32).toString('hex');
    ensureTokenDir();
    fs.writeFileSync(secretFilePath, gen, { encoding: 'utf8', mode: 0o600 });
    return gen;
  } catch (_) {
    return 'flipkart-desktop-worker-auth-secret-key-32b#';
  }
}

const SECRET_KEY = getSecretKey();

function signPayload(payloadStr) {
  return crypto.createHmac('sha256', SECRET_KEY).update(payloadStr).digest('hex');
}

function ensureTokenDir() {
  const dir = path.dirname(tokenFilePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

/** Direct-DB fallback is only available when the operator configured a databaseUrl themselves. */
function hasDirectDatabaseConfigured() {
  if (process.env.DESKTOP_DATABASE_URL) return true;
  const candidates = [
    ...(process.env.WORKER_CONFIG_PATH ? [path.resolve(process.env.WORKER_CONFIG_PATH)] : []),
    path.resolve(__dirname, '..', '..', 'worker-config.json'),
    path.resolve(__dirname, '..', '..', '..', 'worker-config.json'),
    path.resolve(process.cwd(), 'worker-config.json'),
  ];
  for (const c of candidates) {
    try {
      const cfg = JSON.parse(fs.readFileSync(c, 'utf8'));
      // The shipped worker-config.json carries the local default; that is "not configured", not a direct database.
      if (cfg && cfg.databaseUrl && !bootGrant.isPlaceholderDatabaseUrl(cfg.databaseUrl)) return true;
    } catch (_) {}
  }
  return false;
}

class AuthService {
  constructor() {
    this.currentUser = null;
    this.agentClient = null;
    this.loadSavedToken();
  }

  setAgentClient(client) {
    this.agentClient = client || null;
  }

  loadSavedToken() {
    try {
      if (fs.existsSync(tokenFilePath)) {
        const raw = fs.readFileSync(tokenFilePath, 'utf8');
        const parsed = JSON.parse(raw);
        if (this.isTokenValid(parsed)) {
          this.currentUser = parsed.user;
          return parsed.user;
        }
      }
    } catch (_) {}
    this.currentUser = null;
    return null;
  }

  isTokenValid(tokenObj) {
    if (!tokenObj || !tokenObj.token || !tokenObj.user || !tokenObj.expiresAt) return false;
    if (Date.now() > tokenObj.expiresAt) return false;
    const expectedSig = signPayload(`${tokenObj.user.id}:${tokenObj.user.email}:${tokenObj.expiresAt}`);
    const bufA = Buffer.from(expectedSig);
    const bufB = Buffer.from(String(tokenObj.token || ''));
    return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
  }

  /** Persist the legacy local token the UI/session checks understand. */
  persistLocalToken(safeUser, mode) {
    const expiresAt = Date.now() + 90 * 24 * 60 * 60 * 1000;
    const token = signPayload(`${safeUser.id}:${safeUser.email}:${expiresAt}`);
    ensureTokenDir();
    fs.writeFileSync(tokenFilePath, JSON.stringify({
      token,
      expiresAt,
      issuedAt: Date.now(),
      user: safeUser,
      mode: mode || 'local',
    }, null, 2), 'utf8');
    this.currentUser = safeUser;
    return token;
  }

  async login(email, password) {
    if (!email || !password) {
      return { success: false, error: 'Email and password are required.' };
    }
    const cleanEmail = String(email).trim().toLowerCase();

    if (this.agentClient) {
      const agentResult = await this.agentClient.login(cleanEmail, password);
      if (agentResult.ok) {
        const safeUser = {
          id: agentResult.user.id,
          name: agentResult.user.name || 'User',
          email: agentResult.user.email,
          role: agentResult.user.role || 'member',
        };
        const token = this.persistLocalToken(safeUser, 'agent');
        return { success: true, user: safeUser, token, mode: 'agent' };
      }
      // Credential/permission rejections are final; only an unreachable
      // server may fall back to the direct-database check below.
      const firewalled = agentResult.code === 'firewall_challenge';
      if (firewalled && !hasDirectDatabaseConfigured()) {
        return { success: false, code: 'firewall_challenge', error: agentResult.error };
      }
      if (agentResult.code === 'server_waking') {
        if (!hasDirectDatabaseConfigured()) {
          return { success: false, code: 'server_waking', error: agentResult.error };
        }
      }
      if (!firewalled && (agentResult.status === 429 || agentResult.code === 'rate_limited')) {
        return { success: false, code: 'rate_limited', error: 'Too many failed sign-in attempts. Wait a few minutes and try again.' };
      }
      const missingDesktopApi = !firewalled && (
        agentResult.status === 404 ||
        (agentResult.status === 401 && (!agentResult.code || agentResult.code === 'server_error'))
      );
      if (missingDesktopApi) {
        const srv = this.agentClient.serverUrl || 'the configured web server';
        return {
          success: false,
          code: 'server_outdated',
          error: `The server at ${srv} returned HTTP ${agentResult.status} without Desktop Agent support. Update the web server deployment or check Server URL.`,
        };
      }
      const rejected = !firewalled && (agentResult.status === 401 || agentResult.status === 403 || agentResult.status === 400);
      if (rejected) {
        if (agentResult.code === 'not_admin') {
          return { success: false, code: 'not_admin', error: 'Desktop agent access is admin-only. Use an admin account.' };
        }
        if (agentResult.code === 'https_required') {
          return { success: false, code: 'https_required', error: 'The server only accepts desktop sign-in over HTTPS. Check the server address.' };
        }
        return { success: false, code: 'invalid_credentials', error: 'Invalid email or password. Please use your web dashboard credentials.' };
      }
    }

    if (!hasDirectDatabaseConfigured()) {
      return { success: false, code: 'unreachable', error: 'Cannot reach the server. Check your internet connection and the server address, then try again.' };
    }
    return this.loginViaDirectDatabase(cleanEmail, password);
  }

  /** Legacy fallback: bcrypt check against the directly-configured database (admin only). */
  async loginViaDirectDatabase(cleanEmail, password) {
    try {
      await db.ensureSchema();
      const { rows } = await db.query(
        `SELECT id, name, email, password_hash, role, access FROM users WHERE LOWER(email) = $1 LIMIT 1`,
        [cleanEmail]
      );
      const user = rows[0];
      let isValid = false;
      if (user?.password_hash) {
        try {
          isValid = await bcrypt.compare(password, user.password_hash);
        } catch (_) {}
      }
      if (!user || !isValid) {
        return { success: false, error: 'Invalid email or password. Please use your web dashboard credentials.' };
      }
      if (user.role !== 'admin') {
        return { success: false, error: 'Offline sign-in is admin-only. Use an admin account.' };
      }
      try {
        await db.query(`UPDATE users SET last_login_at = now() WHERE id = $1`, [user.id]);
      } catch (_) {}
      const safeUser = {
        id: user.id,
        name: user.name || 'User',
        email: user.email,
        role: user.role || 'member',
      };
      const token = this.persistLocalToken(safeUser, 'offline-db');
      return { success: true, user: safeUser, token, mode: 'offline-db' };
    } catch (err) {
      return { success: false, error: `Server unreachable and direct database sign-in failed: ${err.message}` };
    }
  }

  getSavedUser() {
    if (this.agentClient?.user) return this.agentClient.user;
    if (this.currentUser) return this.currentUser;
    return this.loadSavedToken();
  }

  clearLocalAgentSession() {
    try {
      if (fs.existsSync(tokenFilePath)) {
        const parsed = JSON.parse(fs.readFileSync(tokenFilePath, 'utf8'));
        if (parsed && parsed.mode === 'agent') {
          fs.unlinkSync(tokenFilePath);
          this.currentUser = null;
          return true;
        }
      }
    } catch (_) {}
    return false;
  }

  async logout() {
    this.currentUser = null;
    try {
      if (fs.existsSync(tokenFilePath)) fs.unlinkSync(tokenFilePath);
    } catch (_) {}
    if (this.agentClient) {
      await this.agentClient.logout().catch(() => {});
    }
    return { success: true };
  }
}

module.exports = new AuthService();
