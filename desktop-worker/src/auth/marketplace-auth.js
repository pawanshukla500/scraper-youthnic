'use strict';

/**
 * Marketplace authentication (Protocol §9): restore saved cookies → bounded
 * human-like auto login (cool-down persisted, CAPTCHA stops auto) → manual
 * visible-browser fallback with polling. Sessions persist to
 * data/sessions/<marketplace>.json + the marketplace_sessions table (and,
 * for Flipkart, the legacy seller_sessions rows the web app reads).
 *
 * browser-service.js keeps its proven Flipkart helpers; the Flipkart
 * adapter below wraps them so existing callers keep working.
 */

const fs = require('fs');
const path = require('path');
const db = require('../db/db-client');
const browserService = require('../scraper/browser-service');
const { createSecureStore } = require('../agent/secure-store');
const { otpGate } = require('./otp-gate');
const { resolveDataDir, resolveConfigPath, resolvePersistentBackupDir, isIsolatedDataDirOverride } = require('../utils/data-dir');

const COOLDOWN_MS = [60 * 60 * 1000, 4 * 60 * 60 * 1000, 12 * 60 * 60 * 1000];
const MAX_AUTO_ATTEMPTS = 2;
const MANUAL_TIMEOUT_MS = 15 * 60 * 1000;
const MANUAL_POLL_MS = 2500;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// One data directory for everything this module keeps on disk (sessions and the encrypted marketplace logins),
// so WORKER_DATA_DIR moves all of it - tests must never write into the real data folder.
const dataDir = resolveDataDir();

function resolveSessionsDir() {
  return path.join(dataDir, 'sessions');
}

const sessionsDir = resolveSessionsDir();
const credentialsStore = createSecureStore({ dataDir });
const backupRoot = resolvePersistentBackupDir();
const backupStore = backupRoot ? createSecureStore({ dataDir: backupRoot }) : null;

function mirrorCredentialsToBackup(all) {
  if (!backupStore || isIsolatedDataDirOverride()) return;
  try { backupStore.save('marketplace-credentials', all); } catch (_) {}
}

function loadCredentialsFromBackup() {
  if (!backupStore || isIsolatedDataDirOverride()) return null;
  try { return backupStore.load('marketplace-credentials'); } catch (_) { return null; }
}

let schemaReady = null;
function ensureSessionsTable() {
  if (!schemaReady) {
    schemaReady = db.query(`
      CREATE TABLE IF NOT EXISTS marketplace_sessions (
        id                 BIGSERIAL PRIMARY KEY,
        marketplace        TEXT NOT NULL,
        account_key        TEXT NOT NULL,
        cookies_json       JSONB NOT NULL DEFAULT '[]'::jsonb,
        local_storage      JSONB NOT NULL DEFAULT '{}'::jsonb,
        user_agent         TEXT,
        state              TEXT NOT NULL DEFAULT 'missing'
                           CHECK (state IN ('valid','expired','missing','needs_manual','login_failed')),
        login_method       TEXT,
        fail_count         INT NOT NULL DEFAULT 0,
        next_attempt_at    TIMESTAMPTZ,
        last_error         TEXT,
        last_login_at      TIMESTAMPTZ,
        last_validated_at  TIMESTAMPTZ,
        updated_by_device  TEXT,
        created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (marketplace, account_key)
      )`).catch((err) => {
      schemaReady = null;
      throw err;
    });
  }
  return schemaReady;
}

function sessionFilePath(marketplace) {
  return path.join(sessionsDir, `${marketplace}.json`);
}

function isPlaceholderCred(email, password) {
  return /^seller@local$/i.test(String(email || '').trim()) || String(password || '').trim() === 'local';
}

function saveCredentials(marketplace, creds) {
  const existing = credentialsStore.load('marketplace-credentials') || loadCredentialsFromBackup() || {};
  if (creds === null) {
    delete existing[marketplace];
    credentialsStore.save('marketplace-credentials', existing);
    mirrorCredentialsToBackup(existing);
    return;
  }
  const prev = existing[marketplace] || {};
  const nextEmail = creds?.email === null
    ? ''
    : (String(creds?.email || '').trim() && !isPlaceholderCred(creds.email, '') ? String(creds.email).trim() : (prev.email || ''));
  const nextPassword = creds?.password === null
    ? ''
    : (String(creds?.password || '') && String(creds.password) !== 'local' ? String(creds.password) : (prev.password || ''));
  const nextPhone = creds?.pricePhone === null
    ? ''
    : (String(creds?.pricePhone || '').trim() || prev.pricePhone || '');

  existing[marketplace] = {
    email: nextEmail,
    password: nextPassword,
    pricePhone: nextPhone,
  };
  credentialsStore.save('marketplace-credentials', existing);
  mirrorCredentialsToBackup(existing);
}

function getConfiguredCredentials(marketplace) {
  let allStored = credentialsStore.load('marketplace-credentials');
  if ((!allStored || !allStored[marketplace] || !allStored[marketplace].email) && backupStore) {
    const backedUp = loadCredentialsFromBackup();
    if (backedUp && backedUp[marketplace] && (backedUp[marketplace].email || backedUp[marketplace].password)) {
      allStored = { ...(allStored || {}), [marketplace]: backedUp[marketplace] };
      try { credentialsStore.save('marketplace-credentials', allStored); } catch (_) {}
    }
  }
  const stored = (allStored || {})[marketplace] || {};
  const envMap = {
    flipkart: { email: process.env.FLIPKART_EMAIL, password: process.env.FLIPKART_PASSWORD, pricePhone: process.env.FLIPKART_PRICE_PHONE },
    amazon: { email: process.env.AMAZON_EMAIL, password: process.env.AMAZON_PASSWORD },
    myntra: { email: process.env.MYNTRA_EMAIL, password: process.env.MYNTRA_PASSWORD },
  };
  const fromEnv = envMap[marketplace] || {};
  const envEmail = isPlaceholderCred(fromEnv.email, '') ? '' : String(fromEnv.email || '').trim();
  const envPassword = isPlaceholderCred('', fromEnv.password) ? '' : String(fromEnv.password || '');
  const creds = {
    email: (isPlaceholderCred(stored.email, '') ? '' : String(stored.email || '').trim()) || envEmail || '',
    password: (isPlaceholderCred('', stored.password) ? '' : String(stored.password || '')) || envPassword || '',
    pricePhone: stored.pricePhone || fromEnv.pricePhone || '',
  };
  if (isPlaceholderCred(creds.email, creds.password)) return { email: '', password: '', pricePhone: creds.pricePhone };
  return creds;
}

async function readDbState(marketplace, accountKey = 'default') {
  try {
    await ensureSessionsTable();
    const { rows } = await db.query(
      `SELECT marketplace, account_key, state, login_method, fail_count, next_attempt_at,
              last_error, last_login_at, last_validated_at, updated_at,
              COALESCE(jsonb_array_length(cookies_json), 0) AS cookie_count
       FROM marketplace_sessions WHERE marketplace = $1 AND account_key = $2`,
      [marketplace, accountKey]
    );
    return rows[0] || null;
  } catch (_) {
    return null;
  }
}

function readSessionFile(marketplace) {
  const candidates = [sessionFilePath(marketplace)];
  if (backupRoot && !isIsolatedDataDirOverride()) {
    candidates.push(path.join(backupRoot, 'sessions', `${marketplace}.json`));
  }
  for (const file of candidates) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && Array.isArray(parsed.cookies) && parsed.cookies.length > 0) return parsed;
    } catch (_) {}
  }
  return null;
}

async function clearCooldown(marketplace, { accountKey = 'default' } = {}) {
  try {
    await ensureSessionsTable();
    await db.query(
      `UPDATE marketplace_sessions
       SET fail_count = 0, next_attempt_at = NULL, last_error = NULL, updated_at = now()
       WHERE marketplace = $1 AND account_key = $2`,
      [marketplace, accountKey]
    );
  } catch (_) {}
}

async function upsertDbSession({ marketplace, accountKey, cookies, localStorage, userAgent, state, loginMethod, failCount, nextAttemptAt, lastError, updatedByDevice }) {
  await ensureSessionsTable();
  await db.query(
    `INSERT INTO marketplace_sessions
       (marketplace, account_key, cookies_json, local_storage, user_agent, state, login_method,
        fail_count, next_attempt_at, last_error, last_login_at, last_validated_at, updated_by_device, updated_at)
     VALUES ($1, $2, $3::jsonb, $4::jsonb, $5, $6, $7, $8, $9, $10,
             CASE WHEN $6 = 'valid' THEN now() END, CASE WHEN $6 = 'valid' THEN now() END, $11, now())
     ON CONFLICT (marketplace, account_key) DO UPDATE SET
       -- State-only updates pass empty cookies/storage; never wipe a stored session that way.
       cookies_json = CASE WHEN EXCLUDED.cookies_json = '[]'::jsonb THEN marketplace_sessions.cookies_json ELSE EXCLUDED.cookies_json END,
       local_storage = CASE WHEN EXCLUDED.local_storage = '{}'::jsonb THEN marketplace_sessions.local_storage ELSE EXCLUDED.local_storage END,
       user_agent = EXCLUDED.user_agent,
       state = EXCLUDED.state,
       login_method = EXCLUDED.login_method,
       fail_count = EXCLUDED.fail_count,
       next_attempt_at = EXCLUDED.next_attempt_at,
       last_error = EXCLUDED.last_error,
       last_login_at = CASE WHEN EXCLUDED.state = 'valid' THEN now() ELSE marketplace_sessions.last_login_at END,
       last_validated_at = CASE WHEN EXCLUDED.state = 'valid' THEN now() ELSE marketplace_sessions.last_validated_at END,
       updated_by_device = EXCLUDED.updated_by_device,
       updated_at = now()`,
    [
      marketplace, accountKey, JSON.stringify(cookies || []), JSON.stringify(localStorage || {}),
      userAgent || null, state, loginMethod || null, failCount || 0,
      nextAttemptAt ? new Date(nextAttemptAt) : null, lastError || null, updatedByDevice || null,
    ]
  );
}

async function recordFailure(marketplace, accountKey, message, notify) {
  const prev = await readDbState(marketplace, accountKey);
  const failCount = (prev?.fail_count || 0) + 1;
  const cooldown = COOLDOWN_MS[Math.min(failCount - 1, COOLDOWN_MS.length - 1)];
  const nextAttemptAt = new Date(Date.now() + cooldown);
  try {
    await upsertDbSession({
      marketplace, accountKey, cookies: prev ? undefined : [], localStorage: {},
      state: 'login_failed', loginMethod: prev?.login_method || null,
      failCount, nextAttemptAt, lastError: String(message || 'Login failed').slice(0, 500),
    });
  } catch (_) {}
  if (notify) notify(`${marketplace} auto-login failed (attempt ${failCount}); next auto attempt after ${nextAttemptAt.toISOString()}.`);
  return { failCount, nextAttemptAt };
}

async function recordSuccess(marketplace, accountKey, method) {
  try {
    const prev = await readDbState(marketplace, accountKey);
    await upsertDbSession({
      marketplace, accountKey,
      cookies: undefined, localStorage: {},
      state: 'valid', loginMethod: method, failCount: 0, nextAttemptAt: null, lastError: null,
    });
    void prev;
  } catch (_) {}
}

async function capturePageSession(page, marketplace = null) {
  let cookies = [];
  let localStorageData = {};
  let userAgent = null;
  let cdp = null;
  try {
    const target = typeof page.target === 'function' ? page.target() : null;
    if (target && typeof target.createCDPSession === 'function') {
      cdp = await target.createCDPSession();
      const res = await cdp.send('Network.getAllCookies');
      const all = Array.isArray(res?.cookies) ? res.cookies : [];
      const domainMatch = marketplace === 'amazon'
        ? /amazon\./i
        : (marketplace === 'myntra' ? /myntra\./i : /flipkart\.com/i);
      const filtered = all.filter((c) => c && c.domain && domainMatch.test(c.domain));
      if (filtered.length > 0) cookies = filtered;
    }
  } catch (_) {} finally {
    if (cdp) { try { await cdp.detach(); } catch (_) {} }
  }
  if (!cookies.length) {
    try { cookies = await page.cookies(); } catch (_) {}
  }
  try {
    localStorageData = await page.evaluate(() => {
      const out = {};
      for (let i = 0; i < localStorage.length; i += 1) {
        const k = localStorage.key(i);
        out[k] = localStorage.getItem(k);
      }
      return out;
    });
  } catch (_) {}
  try { userAgent = await page.evaluate(() => navigator.userAgent); } catch (_) {}
  return { cookies: cookies || [], localStorage: localStorageData || {}, userAgent };
}

async function persistSession(marketplace, page, { accountKey = 'default', method, notify, updatedByDevice } = {}) {
  const captured = await capturePageSession(page, marketplace);
  const payload = {
    marketplace, accountKey, savedAt: new Date().toISOString(),
    cookies: captured.cookies, localStorage: captured.localStorage, userAgent: captured.userAgent,
  };
  try {
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(sessionFilePath(marketplace), JSON.stringify(payload, null, 2), 'utf8');
  } catch (_) {}
  if (backupRoot && !isIsolatedDataDirOverride()) {
    try {
      const backupSessions = path.join(backupRoot, 'sessions');
      fs.mkdirSync(backupSessions, { recursive: true });
      fs.writeFileSync(path.join(backupSessions, `${marketplace}.json`), JSON.stringify(payload, null, 2), 'utf8');
    } catch (_) {}
  }
  try {
    await upsertDbSession({
      marketplace, accountKey, cookies: captured.cookies, localStorage: captured.localStorage,
      userAgent: captured.userAgent, state: 'valid', loginMethod: method || 'manual',
      failCount: 0, nextAttemptAt: null, lastError: null, updatedByDevice,
    });
  } catch (_) {}
  if (marketplace === 'flipkart') {
    // Legacy rows the web app reads (seller_sessions) via the proven helper.
    await browserService.syncSessionCookies(page, notify).catch(() => {});
  }
  if (notify) notify(`Persisted ${captured.cookies.length} ${marketplace} session cookies (method: ${method || 'manual'}).`);
  return { cookieCount: captured.cookies.length };
}

async function injectSession(page, cookies, localStorageData) {
  const now = Date.now() / 1000;
  const sanitized = (cookies || [])
    .filter((c) => c && c.name && (!c.expires || c.expires <= 0 || c.expires > now))
    .map((c) => {
      const copy = { ...c };
      if (copy.expires && copy.expires < 0) delete copy.expires;
      if (copy.sameSite && !['Strict', 'Lax', 'None'].includes(copy.sameSite)) delete copy.sameSite;
      return copy;
    });
  if (sanitized.length > 0) {
    await page.setCookie(...sanitized);
  }
  if (localStorageData && typeof localStorageData === 'object' && Object.keys(localStorageData).length > 0) {
    await page.evaluateOnNewDocument((data) => {
      for (const [k, v] of Object.entries(data)) {
        try { localStorage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v)); } catch (_) {}
      }
    }, localStorageData).catch(() => {});
  }
  return sanitized.length;
}

/**
 * Restore cookies/localStorage onto a page. Order: managed session file →
 * marketplace_sessions DB → (Flipkart only) legacy browser-service restore
 * (flipkart-session files + seller_sessions). Returns {restored, count, source}.
 */
async function restoreSession(marketplace, page, { accountKey = 'default', notify } = {}) {
  if (!page || (typeof page.isClosed === 'function' && page.isClosed())) {
    return { restored: false, count: 0, source: 'none' };
  }
  const fileSession = readSessionFile(marketplace);
  if (fileSession && fileSession.cookies.length > 0) {
    const count = await injectSession(page, fileSession.cookies, fileSession.localStorage);
    if (notify) notify(`Restored ${count} ${marketplace} cookies from session file.`);
    return { restored: count > 0, count, source: 'file' };
  }
  try {
    await ensureSessionsTable();
    const { rows } = await db.query(
      `SELECT cookies_json, local_storage FROM marketplace_sessions
       WHERE marketplace = $1 AND account_key = $2 AND state = 'valid'`,
      [marketplace, accountKey]
    );
    if (rows[0]) {
      const cookies = typeof rows[0].cookies_json === 'string' ? JSON.parse(rows[0].cookies_json) : (rows[0].cookies_json || []);
      const localStorageData = typeof rows[0].local_storage === 'string' ? JSON.parse(rows[0].local_storage) : (rows[0].local_storage || {});
      if (cookies.length > 0) {
        const count = await injectSession(page, cookies, localStorageData);
        if (notify) notify(`Restored ${count} ${marketplace} cookies from marketplace_sessions.`);
        return { restored: count > 0, count, source: 'database' };
      }
    }
  } catch (_) {}
  if (marketplace === 'flipkart') {
    const legacy = await browserService.restoreSessionCookies(page, notify).catch(() => ({ restored: false, count: 0 }));
    if (legacy?.restored) return { restored: true, count: legacy.count, source: 'legacy' };
  }
  return { restored: false, count: 0, source: 'none' };
}

async function clearSession(marketplace, { accountKey = 'default' } = {}) {
  try { fs.unlinkSync(sessionFilePath(marketplace)); } catch (_) {}
  try {
    await ensureSessionsTable();
    await db.query(`DELETE FROM marketplace_sessions WHERE marketplace = $1 AND account_key = $2`, [marketplace, accountKey]);
  } catch (_) {}
}

async function getSessionStatus(marketplace, { accountKey = 'default' } = {}) {
  const dbState = await readDbState(marketplace, accountKey);
  const fileSession = readSessionFile(marketplace);
  let cookieCount = dbState ? Number(dbState.cookie_count || 0) : 0;
  let expiresAt = null;
  const cookies = dbState?.cookie_count != null ? null : fileSession?.cookies;
  if (!dbState && fileSession) cookieCount = fileSession.cookies.length;
  const sourceCookies = cookies || (dbState && fileSession ? fileSession.cookies : null);
  if (Array.isArray(sourceCookies)) {
    const expiries = sourceCookies.map((c) => c.expires).filter((e) => typeof e === 'number' && e > 0);
    if (expiries.length) expiresAt = new Date(Math.max(...expiries) * 1000).toISOString();
  }
  if (dbState) {
    return {
      state: dbState.state,
      method: dbState.login_method || null,
      cookieCount,
      expiresAt,
      lastValidatedAt: dbState.last_validated_at || null,
      lastError: dbState.last_error || null,
      nextAttemptAt: dbState.next_attempt_at || null,
      failCount: Number(dbState.fail_count || 0),
    };
  }
  return {
    state: fileSession ? 'needs_manual' : 'missing',
    method: fileSession ? 'cookies' : null,
    cookieCount,
    expiresAt,
    lastValidatedAt: fileSession?.savedAt || null,
    lastError: null,
    nextAttemptAt: null,
    failCount: 0,
  };
}

// ---------------------------------------------------------------------------
// Login adapters (Protocol §9.5)
// ---------------------------------------------------------------------------

async function humanType(page, selectorList, text, notify, label) {
  for (const sel of selectorList) {
    try {
      const el = await page.$(sel);
      if (!el) continue;
      await el.click();
      await sleep(200 + Math.random() * 300);
      await page.keyboard.down('Control');
      await page.keyboard.press('KeyA');
      await page.keyboard.up('Control');
      await page.keyboard.press('Backspace');
      if (notify) notify(`Typing ${label} with human cadence…`);
      for (const ch of String(text)) {
        await page.keyboard.type(ch);
        await sleep(35 + Math.random() * 45);
        if (Math.random() < 0.06) await sleep(200 + Math.random() * 250);
      }
      await sleep(400 + Math.random() * 400);
      return true;
    } catch (_) {}
  }
  return false;
}

async function clickFirst(page, selectorList, textRe) {
  for (const sel of selectorList) {
    try {
      const el = await page.$(sel);
      if (el) {
        await el.click();
        return true;
      }
    } catch (_) {}
  }
  if (textRe) {
    try {
      return await page.evaluate((re) => {
        const btns = Array.from(document.querySelectorAll('button, a, input[type="submit"], [role="button"]'));
        const btn = btns.find((b) => re.test((b.innerText || b.value || '').trim()));
        if (btn) { btn.click(); return true; }
        return false;
      }, textRe);
    } catch (_) {}
  }
  return false;
}

async function detectCaptcha(page, patterns) {
  try {
    return await page.evaluate((pats) => {
      const text = document.body ? document.body.innerText.toLowerCase() : '';
      const frames = Array.from(document.querySelectorAll('iframe')).map((f) => f.src || '');
      return pats.some((p) => text.includes(p)) || frames.some((s) => /captcha|recaptcha|hcaptcha/i.test(s));
    }, patterns);
  } catch (_) {
    return false;
  }
}

/** Browser could not even open the page (DNS, offline, refused, proxy...). Redirect aborts are normal and excluded. */
function isNetworkNavigationError(err) {
  const msg = String((err && err.message) || err || '');
  return /net::ERR_(?!ABORTED)[A-Z_]+/.test(msg);
}

function hostOf(url) {
  try { return new URL(url).host; } catch (_) { return String(url); }
}

/**
 * Per-PC override of a marketplace's login/home address: worker-config.json ->
 *   "marketplaceLogin": { "myntra": { "loginUrl": "https://...", "homeUrl": "https://..." } }
 * (the MYNTRA_LOGIN_URL / MYNTRA_HOME_URL environment variables still win).
 */
function configuredLogin(id) {
  const candidates = [
    resolveConfigPath(),
    path.resolve(__dirname, '..', '..', 'worker-config.json'),
    path.resolve(__dirname, '..', '..', '..', 'worker-config.json'),
    path.resolve(process.cwd(), 'worker-config.json'),
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      const entry = JSON.parse(fs.readFileSync(c, 'utf8')).marketplaceLogin;
      if (entry && entry[id] && typeof entry[id] === 'object') return entry[id];
    } catch (_) { /* next candidate */ }
  }
  return {};
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

class FormLoginAdapter {
  constructor(cfg) {
    this.id = cfg.id;
    this.loginUrl = cfg.loginUrl;
    this.homeUrl = cfg.homeUrl;
    this.selectors = cfg.selectors || {};
    this.successUrlRe = cfg.successUrlRe || null;
    this.loggedInCheck = cfg.loggedInCheck || null;
    this.captchaPatterns = cfg.captchaPatterns || ['enter the characters', 'captcha'];
  }

  async isLoggedIn(page) {
    try {
      if (!page || (typeof page.isClosed === 'function' && page.isClosed())) return false;
      const url = page.url() || '';
      if (this.successUrlRe && this.successUrlRe.test(url)) return true;
      if (this.loggedInCheck) return Boolean(await this.loggedInCheck(page));
      return false;
    } catch (_) {
      return false;
    }
  }

  async autoLogin(page, { email, password, notify, otpProvider }) {
    notify(`Auto login (${this.id}) for ${email}…`);
    const navError = await page.goto(this.loginUrl, { waitUntil: 'domcontentloaded', timeout: 60000 }).then(() => null, (err) => err);
    if (navError && isNetworkNavigationError(navError)) {
      const code = (String(navError.message).match(/net::ERR_[A-Z_]+/) || ['network error'])[0];
      return {
        ok: false,
        network: true,
        error: `Cannot open ${hostOf(this.loginUrl)} (${code}). Check this PC's internet connection, or the ${this.id} login address in worker-config.json (marketplaceLogin.${this.id}.loginUrl).`,
      };
    }
    await sleep(2000);

    const typedUser = await humanType(page, this.selectors.username || [], email, notify, 'username');
    if (!typedUser) {
      // Adapter-specific hook (e.g. click a Login CTA first) then retry once.
      if (this.preLoginStep) await this.preLoginStep(page, notify).catch(() => {});
      const retry = await humanType(page, this.selectors.username || [], email, notify, 'username');
      if (!retry) return { ok: false, error: 'Username field not found' };
    }
    if (this.selectors.next) {
      await clickFirst(page, this.selectors.next, null).catch(() => {});
      await sleep(1800);
    }
    if (await detectCaptcha(page, this.captchaPatterns)) {
      notify('CAPTCHA detected — stopping auto login.');
      return { ok: false, captcha: true, error: 'CAPTCHA detected' };
    }
    const typedPass = await humanType(page, this.selectors.password || [], password, notify, 'password');
    if (!typedPass) return { ok: false, error: 'Password field not found' };
    await clickFirst(page, this.selectors.submit || [], /^(login|sign in|submit)$/i);
    await sleep(3000);

    if (await this.isLoggedIn(page)) return { ok: true };
    if (this.otpDetect && otpProvider) {
      const needsOtp = await this.otpDetect(page).catch(() => false);
      if (needsOtp) {
        const code = await otpProvider(this.id).catch(() => null);
        if (code) {
          await humanType(page, this.selectors.otp || ["input[name='otp']", "input[type='text'][maxlength='6']"], String(code), notify, 'OTP');
          await clickFirst(page, this.selectors.submit || [], /verify|submit|login/i);
          await sleep(3000);
        }
      }
    }
    return { ok: Boolean(await this.isLoggedIn(page)), error: 'Credentials submitted but session not authenticated' };
  }
}

function buildAdapters() {
  const flipkart = {
    id: 'flipkart',
    loginUrl: 'https://seller.flipkart.com',
    homeUrl: 'https://seller.flipkart.com',
    async isLoggedIn(page) {
      return browserService.checkIsLoggedIn(page);
    },
    async autoLogin(page, { notify }) {
      notify('Auto login (flipkart) via seller credentials…');
      try {
        await browserService.performHumanLogin(page, notify);
      } catch (err) {
        return { ok: false, error: err.message };
      }
      await sleep(3000);
      const ok = await browserService.checkIsLoggedIn(page);
      return { ok, error: ok ? undefined : 'Seller session still not authenticated after auto login' };
    },
  };

  const amazon = new FormLoginAdapter({
    id: 'amazon',
    // /gp/sign-in.html redirects to the full /ap/signin?openid... form; the bare /ap/signin URL is a 404.
    loginUrl: process.env.AMAZON_LOGIN_URL || configuredLogin('amazon').loginUrl || 'https://www.amazon.in/gp/sign-in.html',
    homeUrl: process.env.AMAZON_HOME_URL || configuredLogin('amazon').homeUrl || 'https://www.amazon.in/gp/css/home.html',
    selectors: {
      username: ["input[name='email']", "input[type='email']", '#ap_email'],
      next: ['#continue'],
      password: ["input[name='password']", "input[type='password']", '#ap_password'],
      submit: ['#signInSubmit', '#auth-signin-button'],
      otp: ["input[name='otpCode']", '#auth-signin-button'],
    },
    successUrlRe: /amazon\.in\/(gp\/css\/home|your-account|ap\/map|gp\/your-account)/i,
    loggedInCheck: async (page) => page.evaluate(() => {
      const el = document.querySelector('#nav-link-accountList, #nav-your-account');
      return Boolean(el && /hello|account/i.test(el.innerText || ''));
    }).catch(() => false),
    captchaPatterns: ['enter the characters you see below', 'type the characters'],
  });

  // The default Myntra partner address is a guess (it does not resolve from every network): set the portal your team
  // really signs in to with worker-config.json -> marketplaceLogin.myntra.loginUrl (or MYNTRA_LOGIN_URL).
  const myntraLoginUrl = process.env.MYNTRA_LOGIN_URL || configuredLogin('myntra').loginUrl || 'https://partner.myntra.com/auth/login';
  const myntraHomeUrl = process.env.MYNTRA_HOME_URL || configuredLogin('myntra').homeUrl || 'https://partner.myntra.com/';
  const myntra = new FormLoginAdapter({
    id: 'myntra',
    loginUrl: myntraLoginUrl,
    homeUrl: myntraHomeUrl,
    selectors: {
      username: ["input[name='email']", "input[name='username']", "input[type='email']", "input[placeholder*='email' i]", "input[type='text']"],
      password: ["input[name='password']", "input[type='password']", "input[placeholder*='password' i]"],
      submit: ["button[type='submit']"],
    },
    successUrlRe: new RegExp(`${escapeRegExp(hostOf(myntraHomeUrl))}/(dashboard|home|seller|orders|catalog)`, 'i'),
    loggedInCheck: async (page) => page.evaluate(() => {
      const text = document.body ? document.body.innerText : '';
      return /logout|sign out|dashboard/i.test(text) && !/partner login|sign in to continue/i.test(text);
    }).catch(() => false),
  });

  const adapters = { flipkart, amazon, myntra };

  const fakeBase = process.env.MARKETPLACE_FAKE_BASE_URL;
  if (fakeBase) {
    adapters.fake = new FormLoginAdapter({
      id: 'fake',
      loginUrl: `${fakeBase}/login`,
      homeUrl: `${fakeBase}/dashboard`,
      selectors: {
        username: ["input[name='username']"],
        password: ["input[name='password']"],
        submit: ["button[type='submit']"],
      },
      successUrlRe: /\/dashboard/i,
      loggedInCheck: async (page) => page.evaluate(() => Boolean(document.querySelector('[data-fake-auth="in"]'))).catch(() => false),
    });
  }
  return adapters;
}

let adapterCache = null;
function getAdapter(marketplace) {
  if (!adapterCache) adapterCache = buildAdapters();
  return adapterCache[String(marketplace || '').toLowerCase()] || null;
}

// ---------------------------------------------------------------------------
// ensureSession (Protocol §9)
// ---------------------------------------------------------------------------

async function ensureSession({
  marketplace,
  browser,
  page,
  notify = () => {},
  otpProvider = (id) => otpGate.request(id),
  allowManual = true,
  skipAuto = false,
  headless = false,
  accountKey = 'default',
  credentials,
  onManual,
  manualTimeoutMs = MANUAL_TIMEOUT_MS,
  pollMs = MANUAL_POLL_MS,
  shouldAbort = null,
  updatedByDevice,
} = {}) {
  const adapter = getAdapter(marketplace);
  if (!adapter) {
    return { ok: false, state: 'login_failed', method: null, cookieCount: 0, error: `Unknown marketplace: ${marketplace}` };
  }
  const creds = credentials || getConfiguredCredentials(marketplace);
  const ownBrowser = !browser && !page;
  let ownedBrowser = browser || null;

  const done = async (result) => {
    if (ownBrowser && ownedBrowser && !result.page) {
      await ownedBrowser.close().catch(() => {});
    }
    return result;
  };

  try {
    if (!page) {
      ownedBrowser = await browserService.createHeadlessBrowser({ headless });
      const pages = await ownedBrowser.pages().catch(() => []);
      page = pages[0] || (await ownedBrowser.newPage());
    }

    // 1) Restore saved session and validate like a human landing on the site.
    const restored = await restoreSession(marketplace, page, { accountKey, notify });
    if (restored.restored) {
      await page.goto(adapter.homeUrl, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
      await sleep(2000);
      if (await adapter.isLoggedIn(page)) {
        const persisted = await persistSession(marketplace, page, { accountKey, method: 'cookies', notify, updatedByDevice });
        return done({ ok: true, state: 'valid', method: 'cookies', cookieCount: persisted.cookieCount, page });
      }
      notify(`${marketplace} saved session is expired — trying auto login.`);
    }

    // 2) Auto login: bounded attempts, persisted cool-down, CAPTCHA stops auto.
    const dbState = await readDbState(marketplace, accountKey);
    const inCooldown = dbState?.next_attempt_at && new Date(dbState.next_attempt_at).getTime() > Date.now();
    let autoAttempted = false;
    let lastAutoError = null;
    let networkFailure = false; // the login page could not be opened at all: not a credential problem, no cool-down
    let failureRecorded = false; // tracked locally: a stale next_attempt_at from an earlier failure must not hide this one
    if (creds.email && creds.password && !inCooldown && !skipAuto) {
      for (let attempt = 1; attempt <= MAX_AUTO_ATTEMPTS; attempt += 1) {
        autoAttempted = true;
        const res = await adapter.autoLogin(page, { email: creds.email, password: creds.password, notify, otpProvider });
        if (res.ok || (await adapter.isLoggedIn(page))) {
          const persisted = await persistSession(marketplace, page, { accountKey, method: 'auto', notify, updatedByDevice });
          return done({ ok: true, state: 'valid', method: 'auto', cookieCount: persisted.cookieCount, page });
        }
        lastAutoError = res.error || 'Auto login did not authenticate';
        if (res.network) {
          networkFailure = true;
          break;
        }
        if (res.captcha) {
          await recordFailure(marketplace, accountKey, 'CAPTCHA detected during auto login', notify);
          failureRecorded = true;
          break;
        }
        notify(`${marketplace} auto login attempt ${attempt} failed: ${lastAutoError}`);
        if (attempt < MAX_AUTO_ATTEMPTS) await sleep(3000);
      }
      if (lastAutoError && !failureRecorded && !networkFailure) {
        await recordFailure(marketplace, accountKey, lastAutoError, notify);
      }
    } else if (inCooldown) {
      notify(`${marketplace} auto login is in cool-down until ${dbState.next_attempt_at}.`);
    } else if (!creds.email || !creds.password) {
      notify(`No ${marketplace} credentials configured — manual login required.`);
    }

    if (networkFailure) {
      // A visible window could not load the page either, and a cool-down would only delay the fix.
      notify(`${marketplace}: ${lastAutoError}`);
      try {
        await upsertDbSession({ marketplace, accountKey, state: 'login_failed', lastError: String(lastAutoError).slice(0, 500), updatedByDevice });
      } catch (_) {}
      return done({ ok: false, state: 'login_failed', method: null, cookieCount: 0, error: lastAutoError, page });
    }

    // 3) Manual fallback in a visible browser; poll until signed in.
    if (allowManual && !headless) {
      if (typeof shouldAbort === 'function' && shouldAbort()) {
        return done({ ok: false, state: 'aborted', aborted: true, method: null, cookieCount: 0, page });
      }
      if (typeof onManual === 'function') onManual();
      notify(`Please sign in to ${marketplace} in the opened browser window (15 min).`);
      const start = Date.now();
      while (Date.now() - start < manualTimeoutMs) {
        if (typeof shouldAbort === 'function' && shouldAbort()) {
          return done({ ok: false, state: 'aborted', aborted: true, method: null, cookieCount: 0, page });
        }
        if (page.isClosed && page.isClosed()) break;
        if (await adapter.isLoggedIn(page)) {
          const persisted = await persistSession(marketplace, page, { accountKey, method: 'manual', notify, updatedByDevice });
          return done({ ok: true, state: 'valid', method: 'manual', cookieCount: persisted.cookieCount, page });
        }
        await sleep(pollMs);
      }
      if (typeof shouldAbort === 'function' && shouldAbort()) {
        return done({ ok: false, state: 'aborted', aborted: true, method: null, cookieCount: 0, page });
      }
      try {
        await upsertDbSession({ marketplace, accountKey, state: 'needs_manual', lastError: 'Manual sign-in not completed' });
      } catch (_) {}
      return done({ ok: false, state: 'needs_manual', method: null, cookieCount: 0, page });
    }

    const state = allowManual ? 'needs_manual' : 'login_failed';
    if (headless) notify(`Headless run cannot do manual ${marketplace} login — state: needs_manual.`);
    return done({ ok: false, state, method: null, cookieCount: 0, page });
  } catch (err) {
    notify(`ensureSession(${marketplace}) error: ${err.message}`);
    try {
      await upsertDbSession({ marketplace, accountKey, state: 'login_failed', lastError: String(err.message).slice(0, 500), updatedByDevice });
    } catch (_) {}
    return done({ ok: false, state: 'login_failed', method: null, cookieCount: 0, error: err.message, page });
  }
}

/** Restore-and-validate only (no auto login, no manual prompt). */
async function validateSession(marketplace, { browser, page, notify = () => {}, accountKey = 'default', headless = true, updatedByDevice } = {}) {
  const adapter = getAdapter(marketplace);
  if (!adapter) return { ok: false, state: 'login_failed', method: null, cookieCount: 0, error: `Unknown marketplace: ${marketplace}` };
  const ownBrowser = !browser && !page;
  let ownedBrowser = browser || null;
  let targetPage = page;
  try {
    if (!targetPage) {
      ownedBrowser = await browserService.createHeadlessBrowser({ headless });
      const pages = await ownedBrowser.pages().catch(() => []);
      targetPage = pages[0] || (await ownedBrowser.newPage());
    }
    const restored = await restoreSession(marketplace, targetPage, { accountKey, notify });
    if (!restored.restored) {
      const status = await getSessionStatus(marketplace, { accountKey });
      return { ok: false, ...status, page: targetPage };
    }
    await targetPage.goto(adapter.homeUrl, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    await sleep(1500);
    if (await adapter.isLoggedIn(targetPage)) {
      const persisted = await persistSession(marketplace, targetPage, { accountKey, method: 'cookies', notify, updatedByDevice });
      return { ok: true, state: 'valid', method: 'cookies', cookieCount: persisted.cookieCount, page: targetPage };
    }
    try {
      await upsertDbSession({ marketplace, accountKey, state: 'expired', lastError: 'Saved session no longer authenticates' });
    } catch (_) {}
    return { ok: false, state: 'expired', method: restored.source === 'file' ? 'cookies' : null, cookieCount: restored.count, page: targetPage };
  } catch (err) {
    return { ok: false, state: 'login_failed', method: null, cookieCount: 0, error: err.message, page: targetPage };
  } finally {
    if (ownBrowser && ownedBrowser) await ownedBrowser.close().catch(() => {});
  }
}

async function syncLocalSessionToDb(marketplace = 'flipkart', { accountKey = 'default', method = 'cookies', updatedByDevice } = {}) {
  let fileSession = readSessionFile(marketplace);
  if (!fileSession && marketplace === 'flipkart') {
    const legacy = browserService.loadSavedSessionFile();
    if (legacy && Array.isArray(legacy.cookies) && legacy.cookies.length > 0) {
      fileSession = { cookies: legacy.cookies, localStorage: legacy.localStorage || {}, userAgent: legacy.userAgent || null };
    }
  }
  if (!fileSession || !Array.isArray(fileSession.cookies) || fileSession.cookies.length === 0) {
    return { synced: false, cookieCount: 0 };
  }
  await upsertDbSession({
    marketplace,
    accountKey,
    cookies: fileSession.cookies,
    localStorage: fileSession.localStorage || {},
    userAgent: fileSession.userAgent || null,
    state: 'valid',
    loginMethod: method,
    failCount: 0,
    nextAttemptAt: null,
    lastError: null,
    updatedByDevice,
  });
  return { synced: true, cookieCount: fileSession.cookies.length };
}

module.exports = {
  ensureSession,
  validateSession,
  getSessionStatus,
  persistSession,
  restoreSession,
  clearSession,
  clearCooldown,
  saveCredentials,
  getConfiguredCredentials,
  getAdapter,
  FormLoginAdapter,
  syncLocalSessionToDb,
  _internals: { isNetworkNavigationError, configuredLogin },
  otpGate,
  COOLDOWN_MS,
  MAX_AUTO_ATTEMPTS,
};
