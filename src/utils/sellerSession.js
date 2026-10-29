'use strict';

const offerDb = require('../db/offerDb');
const logger = require('./logger');
const settings = require('./settings');
const { launchBrowser, closeBrowser, restoreSession } = require('../scraper/browser');
const { waitForDashboard } = require('../scraper/login');

/**
 * Parse cookies from multiple common formats:
 * 1. JSON array (from Cookie-Editor, EditThisCookie, Puppeteer export)
 * 2. Raw Cookie Header ("connect.sid=s%3A...; T=...; is_login=true")
 * 3. Raw connect.sid token string ("s:...")
 */
function parseSellerCookies(input, defaultDomain = 'seller.flipkart.com') {
  if (!input || typeof input !== 'string') return [];
  const trimmed = input.trim();
  const futureExpiry = Date.now() / 1000 + 30 * 86400; // 30 days default

  // 1. JSON format
  if (trimmed.startsWith('[') || (trimmed.startsWith('{') && trimmed.includes('cookies'))) {
    try {
      const parsed = JSON.parse(trimmed);
      const arr = Array.isArray(parsed) ? parsed : (parsed.cookies || [parsed]);
      return arr
        .map((c) => {
          const name = String(c.name || '').trim();
          const value = String(c.value || '').trim();
          if (!name || !value) return null;
          let domain = c.domain || defaultDomain;
          if (!domain.includes('flipkart.com')) domain = defaultDomain;
          return {
            name,
            value,
            domain,
            path: c.path || '/',
            httpOnly: c.httpOnly ?? (name === 'connect.sid' || name === 'T'),
            secure: c.secure ?? true,
            sameSite: ['Strict', 'Lax', 'None'].includes(c.sameSite) ? c.sameSite : 'Lax',
            expires: c.expires && c.expires > 0 ? Number(c.expires) : futureExpiry,
          };
        })
        .filter(Boolean);
    } catch (_) {
      /* fall through to raw string */
    }
  }

  // 2. Cookie header format: "key=value; key2=value2"
  if (trimmed.includes('=')) {
    const parts = trimmed.split(';').map((p) => p.trim()).filter(Boolean);
    const result = [];
    for (const part of parts) {
      const eqIdx = part.indexOf('=');
      if (eqIdx > 0) {
        const name = part.slice(0, eqIdx).trim();
        const value = part.slice(eqIdx + 1).trim();
        if (name && value) {
          const domain = name.startsWith('_') || name === 'T' || name === 's_nr' ? '.flipkart.com' : defaultDomain;
          result.push({
            name,
            value,
            domain,
            path: '/',
            httpOnly: name === 'connect.sid' || name === 'T',
            secure: true,
            sameSite: 'Lax',
            expires: futureExpiry,
          });
        }
      }
    }
    if (result.length > 0) return result;
  }

  // 3. Raw connect.sid token string
  if (trimmed.length > 15) {
    return [
      {
        name: 'connect.sid',
        value: trimmed,
        domain: defaultDomain,
        path: '/',
        httpOnly: true,
        secure: true,
        sameSite: 'Lax',
        expires: futureExpiry,
      },
    ];
  }

  return [];
}

/**
 * Import and activate Seller Hub session cookies.
 */
async function importSellerCookies({ cookies, email }) {
  let targetEmail = (email || '').trim();
  if (!targetEmail) {
    const creds = await settings.getSellerCredentials({ fresh: true }).catch(() => ({}));
    targetEmail = creds.email || 'Vbexports@outlook.com';
  }

  const parsed = parseSellerCookies(cookies);
  if (!parsed.length) {
    throw new Error('No valid cookies could be parsed. Paste Cookie-Editor JSON or connect.sid value.');
  }

  // Load existing session to preserve localStorage if available
  const existing = await offerDb.query('SELECT local_storage, cookies_json FROM seller_sessions WHERE seller_email = $1', [targetEmail]).catch(() => ({ rows: [] }));
  const existingLs = existing.rows[0]?.local_storage || {};
  const existingCookies = existing.rows[0]?.cookies_json || [];

  // Merge cookies: keep existing non-conflicting cookies, overwrite updated ones
  const cookieMap = new Map();
  if (Array.isArray(existingCookies)) {
    for (const c of existingCookies) {
      if (c && c.name) cookieMap.set(`${c.domain}:${c.name}`, c);
    }
  }
  for (const c of parsed) {
    cookieMap.set(`${c.domain}:${c.name}`, c);
  }
  const mergedCookies = Array.from(cookieMap.values());

  await offerDb.query(
    `INSERT INTO seller_sessions (seller_email, cookies_json, local_storage, is_logged_in, last_validated_at, updated_at)
     VALUES ($1, $2, $3, TRUE, now(), now())
     ON CONFLICT (seller_email) DO UPDATE SET
       cookies_json = EXCLUDED.cookies_json,
       is_logged_in = TRUE,
       last_validated_at = now(),
       updated_at = now()`,
    [targetEmail, JSON.stringify(mergedCookies), JSON.stringify(existingLs)]
  );

  logger.info({ email: targetEmail, cookieCount: mergedCookies.length }, 'Imported fresh Seller Hub session cookies');
  return {
    success: true,
    email: targetEmail,
    cookieCount: mergedCookies.length,
    hasConnectSid: mergedCookies.some((c) => c.name === 'connect.sid'),
  };
}

/**
 * Get current session status summary.
 */
async function getSessionStatus() {
  const res = await offerDb.query('SELECT * FROM seller_sessions ORDER BY updated_at DESC LIMIT 1').catch(() => ({ rows: [] }));
  const row = res.rows[0];
  if (!row) {
    return {
      exists: false,
      email: '',
      status: 'NONE',
      isLoggedIn: false,
      lastLoginAt: null,
      lastValidatedAt: null,
      cookieCount: 0,
      connectSidExpiry: null,
      isExpired: false,
    };
  }

  const cookies = Array.isArray(row.cookies_json) ? row.cookies_json : [];
  const sid = cookies.find((c) => c.name === 'connect.sid');
  const nowSec = Date.now() / 1000;
  const isExpired = sid && sid.expires > 0 && sid.expires < nowSec;

  let status = 'NONE';
  if (!sid) {
    status = row.is_logged_in ? 'ACTIVE' : 'NO_SID';
  } else if (isExpired) {
    status = 'EXPIRED';
  } else {
    status = row.is_logged_in ? 'ACTIVE' : 'INACTIVE';
  }

  return {
    exists: true,
    email: row.seller_email || '',
    status,
    isLoggedIn: Boolean(row.is_logged_in),
    lastLoginAt: row.last_login_at,
    lastValidatedAt: row.last_validated_at,
    cookieCount: cookies.length,
    connectSidExpiry: sid && sid.expires > 0 ? new Date(sid.expires * 1000) : null,
    isExpired: Boolean(isExpired),
  };
}

/**
 * Live test of current stored session in headless Chrome.
 */
async function testSellerSession() {
  const sessionRes = await offerDb.query('SELECT * FROM seller_sessions ORDER BY updated_at DESC LIMIT 1').catch(() => ({ rows: [] }));
  const session = sessionRes.rows[0];
  if (!session || !Array.isArray(session.cookies_json) || !session.cookies_json.length) {
    return {
      ok: false,
      state: 'NO_SESSION',
      message: 'No Seller Hub session found in database. Please import cookies.',
    };
  }

  let browser = null;
  try {
    browser = await launchBrowser();
    const page = await browser.newPage();
    await page.setUserAgent(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
    );
    await page.setViewport({ width: 1366, height: 900 });

    await restoreSession(page, session);
    await page
      .goto('https://seller.flipkart.com/index.html#dashboard', {
        waitUntil: 'domcontentloaded',
        timeout: 45_000,
      })
      .catch(() => {});

    const state = await waitForDashboard(page, { timeoutMs: 15_000 });
    const previewBase64 = await page
      .screenshot({ encoding: 'base64', type: 'jpeg', quality: 50 })
      .catch(() => null);

    if (state === 'DASHBOARD') {
      await offerDb.query(
        'UPDATE seller_sessions SET is_logged_in = TRUE, last_validated_at = now(), updated_at = now() WHERE id = $1',
        [session.id]
      );
      return {
        ok: true,
        state: 'DASHBOARD',
        message: 'Seller Hub session is valid and authenticated!',
        previewBase64,
      };
    }

    if (state === 'CAPTCHA') {
      return {
        ok: false,
        state: 'CAPTCHA',
        message: 'Flipkart requires CAPTCHA verification. Session needs fresh cookies.',
        previewBase64,
      };
    }

    // LOGIN or UNKNOWN
    await offerDb.query(
      'UPDATE seller_sessions SET is_logged_in = FALSE, updated_at = now() WHERE id = $1',
      [session.id]
    );
    return {
      ok: false,
      state: state || 'LOGIN',
      message: `Session invalid (state=${state}). Flipkart redirected to login.`,
      previewBase64,
    };
  } catch (err) {
    return {
      ok: false,
      state: 'ERROR',
      message: err.message,
    };
  } finally {
    if (browser) await closeBrowser(browser).catch(() => {});
  }
}

module.exports = {
  parseSellerCookies,
  importSellerCookies,
  getSessionStatus,
  testSellerSession,
};
