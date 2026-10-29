'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const db = require('../db/db-client');

function resolveDataDir() {
  if (process.env.WORKER_DATA_DIR && fs.existsSync(process.env.WORKER_DATA_DIR)) {
    return process.env.WORKER_DATA_DIR;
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

class AuthService {
  constructor() {
    this.currentUser = null;
    this.loadSavedToken();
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
    // Check expiry (e.g. 90 days)
    if (Date.now() > tokenObj.expiresAt) return false;

    // Verify HMAC
    const expectedSig = signPayload(`${tokenObj.user.id}:${tokenObj.user.email}:${tokenObj.expiresAt}`);
    return expectedSig === tokenObj.token;
  }

  async login(email, password) {
    if (!email || !password) {
      return { success: false, error: 'Email and password are required.' };
    }

    const cleanEmail = String(email).trim().toLowerCase();
    await db.ensureSchema();

    // Query user from Hostinger VPS PostgreSQL database
    const { rows } = await db.query(
      `SELECT id, name, email, password_hash, role, access FROM users WHERE LOWER(email) = $1 LIMIT 1`,
      [cleanEmail]
    );

    const user = rows[0];
    if (!user) {
      return { success: false, error: 'Invalid email or password.' };
    }

    let isValid = false;

    // 1. Verify bcrypt hash from database
    if (user.password_hash) {
      try {
        isValid = await bcrypt.compare(password, user.password_hash);
      } catch (_) {}
    }

    // 2. Admin fallback credentials check (matching web dashboard logic in src/utils/auth.js)
    if (!isValid && (user.role === 'admin' || user.email === 'returnorders@vbexports.co.in')) {
      const allowedAdminPasswords = ['Xchange4SCAPER$', 'Xchange4SQL$', 'admin123'];
      if (allowedAdminPasswords.includes(password)) {
        isValid = true;
        // Auto sync re-hashed password to database
        try {
          const newHash = await bcrypt.hash(password, 10);
          await db.query(`UPDATE users SET password_hash = $1 WHERE id = $2`, [newHash, user.id]);
        } catch (_) {}
      }
    }

    if (!isValid) {
      return { success: false, error: 'Invalid email or password. Please use your web dashboard credentials.' };
    }

    // Touch last login in DB
    try {
      await db.query(`UPDATE users SET last_login_at = now() WHERE id = $1`, [user.id]);
    } catch (_) {}

    // Generate 90-day long-term token
    const expiresAt = Date.now() + 90 * 24 * 60 * 60 * 1000; // 90 days
    const token = signPayload(`${user.id}:${user.email}:${expiresAt}`);

    const safeUser = {
      id: user.id,
      name: user.name || 'User',
      email: user.email,
      role: user.role || 'member'
    };

    const tokenData = {
      token,
      expiresAt,
      issuedAt: Date.now(),
      user: safeUser
    };

    ensureTokenDir();
    fs.writeFileSync(tokenFilePath, JSON.stringify(tokenData, null, 2), 'utf8');

    this.currentUser = safeUser;
    return { success: true, user: safeUser, token };
  }

  getSavedUser() {
    if (this.currentUser) return this.currentUser;
    return this.loadSavedToken();
  }

  logout() {
    this.currentUser = null;
    try {
      if (fs.existsSync(tokenFilePath)) {
        fs.unlinkSync(tokenFilePath);
      }
    } catch (_) {}
    return { success: true };
  }
}

module.exports = new AuthService();
