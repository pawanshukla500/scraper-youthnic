'use strict';

const db = require('../db');
const logger = require('./logger');
const { decryptSecretValue } = require('./secretBox');

const KEYS = {
  email: 'flipkart_email',
  password: 'flipkart_password',
  pricePhone: 'flipkart_price_phone',
};

let cache = null;
let cacheAt = 0;
const CACHE_MS = 5_000;
const settingsCache = new Map();

async function ensureSettingsSeeded() {
  const email = process.env.FLIPKART_EMAIL || '';
  const password = process.env.FLIPKART_PASSWORD || '';
  if (email && password) {
    await db.query(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES ($1, $2, now())
       ON CONFLICT (key) DO NOTHING`,
      [KEYS.email, email]
    );
    await db.query(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES ($1, $2, now())
       ON CONFLICT (key) DO NOTHING`,
      [KEYS.password, password]
    );
  }

  const defaultPriceChangeTo =
    process.env.PRICE_CHANGE_EMAIL_TO ||
    process.env.ALERT_EMAIL_TO ||
    'vaibhav@vbexports.co.in, listings@vbexports.co.in, listings2@vbexports.co.in';

  const defaultAmazonTo =
    process.env.AMAZON_ANALYSIS_EMAIL_TO ||
    process.env.AMAZON_BRAND_ALERT_TO ||
    'vaibhav@vbexports.co.in, returnorders@vbexports.co.in, nidhi@vbexports.co.in';

  const defaultMyntraTo =
    process.env.MYNTRA_WEEKLY_REPORT_TO ||
    'Nidhi@vbexports.co.in, vaibhav@vbexports.co.in';

  const defaultMyntraCc =
    process.env.MYNTRA_WEEKLY_REPORT_CC ||
    'returnorders@vbexports.co.in, listings@vbexports.co.in';

  const defaults = {
    // Global master switch & fallbacks
    alerts_enabled: 'true',
    alert_email_to: process.env.ALERT_EMAIL_TO || defaultPriceChangeTo,
    alert_email_cc: process.env.ALERT_EMAIL_CC || '',
    alert_email_bcc: process.env.ALERT_EMAIL_BCC || '',

    // Flipkart service alerts
    flipkart_otp_alerts_enabled: 'true',
    flipkart_otp_email_to: defaultPriceChangeTo,
    price_change_alerts: 'true',
    price_change_email_to: defaultPriceChangeTo,
    price_change_min_rs: '2',
    flipkart_recall_alerts_enabled: 'true',
    flipkart_recall_email_to: defaultPriceChangeTo,

    // Amazon service alerts
    amazon_analysis_alerts_enabled: 'true',
    amazon_analysis_email_to: defaultAmazonTo,
    amazon_brand_alerts_enabled: 'true',
    amazon_brand_email_to: defaultAmazonTo,

    // Myntra service alerts
    myntra_weekly_alerts_enabled: 'true',
    myntra_weekly_email_to: defaultMyntraTo,
    myntra_weekly_email_cc: defaultMyntraCc,

    // Reviews intelligence service alerts
    reviews_alert_enabled: 'true',
    reviews_alert_email_to: defaultPriceChangeTo,

    [KEYS.pricePhone]:
      process.env.FLIPKART_PRICE_PHONE || process.env.FLIPKART_PHONE || '9426279142',
  };
  for (const [k, v] of Object.entries(defaults)) {
    await db.query(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES ($1, $2, now())
       ON CONFLICT (key) DO NOTHING`,
      [k, v]
    );
  }
}

async function getSetting(key) {
  const hit = settingsCache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  try {
    const { rows } = await db.query(`SELECT value FROM app_settings WHERE key = $1`, [key]);
    const value = rows[0]?.value ?? null;
    settingsCache.set(key, { value, at: Date.now() });
    return value;
  } catch (_) {
    return process.env[key.toUpperCase()] || null;
  }
}

async function setSetting(key, value, userId = null) {
  await db.query(
    `INSERT INTO app_settings (key, value, updated_at, updated_by)
     VALUES ($1, $2, now(), $3)
     ON CONFLICT (key) DO UPDATE SET
       value = EXCLUDED.value,
       updated_at = now(),
       updated_by = EXCLUDED.updated_by`,
    [key, String(value ?? ''), userId]
  );
  settingsCache.set(key, { value: String(value ?? ''), at: Date.now() });
}

function isPlaceholderEmail(e) {
  const s = String(e || '').trim().toLowerCase();
  return !s || s === 'seller@local' || /test@local\.test|<i will put>|example\.com|dummy/i.test(s);
}

function isPlaceholderPassword(p) {
  const s = String(p || '').trim();
  return !s || s === 'local';
}

async function getSellerCredentials({ fresh = false } = {}) {
  if (!fresh && cache && Date.now() - cacheAt < CACHE_MS) {
    return cache;
  }

  const fallbackEmail = isPlaceholderEmail(process.env.FLIPKART_EMAIL) ? '' : String(process.env.FLIPKART_EMAIL).trim();
  const fallbackPassword = isPlaceholderPassword(process.env.FLIPKART_PASSWORD) ? '' : String(process.env.FLIPKART_PASSWORD);

  try {
    const { rows } = await db.query(
      `SELECT key, value FROM app_settings WHERE key = ANY($1::text[])`,
      [[KEYS.email, KEYS.password]]
    );
    const map = Object.fromEntries(rows.map((r) => [r.key, r.value]));
    let email = (map[KEYS.email] || fallbackEmail || '').trim();
    // Stored values may be secretBox `v1.` ciphertext (desktop-admin writes);
    // legacy plaintext passes through decryptSecretValue unchanged.
    let password = decryptSecretValue(map[KEYS.password]) || fallbackPassword || '';
    if (isPlaceholderPassword(password)) password = fallbackPassword || '';

    if (isPlaceholderEmail(email)) {
      email = fallbackEmail || '';
      try {
        const offerDb = require('../db/offerDb');
        const sRes = await offerDb.query(
          `SELECT seller_email FROM seller_sessions WHERE seller_email IS NOT NULL ORDER BY is_logged_in DESC, updated_at DESC LIMIT 1`
        );
        if (sRes.rows[0]?.seller_email && !isPlaceholderEmail(sRes.rows[0].seller_email)) {
          email = sRes.rows[0].seller_email.trim();
        }
      } catch (_) {}
    }

    cache = { email, password };
  } catch (err) {
    logger.warn({ err: err.message }, 'app_settings read failed — using .env');
    let email = fallbackEmail || '';
    let password = fallbackPassword || '';

    if (isPlaceholderEmail(email)) {
      try {
        const offerDb = require('../db/offerDb');
        const sRes = await offerDb.query(
          `SELECT seller_email FROM seller_sessions WHERE seller_email IS NOT NULL ORDER BY is_logged_in DESC, updated_at DESC LIMIT 1`
        );
        if (sRes.rows[0]?.seller_email && !isPlaceholderEmail(sRes.rows[0].seller_email)) {
          email = sRes.rows[0].seller_email.trim();
        }
      } catch (_) {}
    }

    cache = { email, password };
  }
  cacheAt = Date.now();
  return cache;
}

async function getSellerCredentialsMeta() {
  const creds = await getSellerCredentials({ fresh: true });
  let updatedAt = null;
  try {
    const { rows } = await db.query(
      `SELECT MAX(updated_at) AS updated_at FROM app_settings WHERE key = ANY($1::text[])`,
      [[KEYS.email, KEYS.password]]
    );
    updatedAt = rows[0]?.updated_at || null;
  } catch (_) {
    /* ignore */
  }
  return { ...creds, updatedAt };
}

async function setSellerCredentials({ email, password, userId = null }) {
  const e = String(email || '').trim();
  const p = String(password || '');
  if (!e || !p) {
    const err = new Error('Flipkart email and password are required');
    err.status = 400;
    throw err;
  }

  await db.query(
    `INSERT INTO app_settings (key, value, updated_at, updated_by)
     VALUES ($1, $2, now(), $3)
     ON CONFLICT (key) DO UPDATE SET
       value = EXCLUDED.value,
       updated_at = now(),
       updated_by = EXCLUDED.updated_by`,
    [KEYS.email, e, userId]
  );
  await db.query(
    `INSERT INTO app_settings (key, value, updated_at, updated_by)
     VALUES ($1, $2, now(), $3)
     ON CONFLICT (key) DO UPDATE SET
       value = EXCLUDED.value,
       updated_at = now(),
       updated_by = EXCLUDED.updated_by`,
    [KEYS.password, p, userId]
  );

  cache = { email: e, password: p };
  cacheAt = Date.now();
  logger.info({ email: e, userId }, 'Flipkart seller credentials updated');
  return cache;
}

function normalizePhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  // Keep last 10 digits for Indian mobiles
  if (digits.length >= 10) return digits.slice(-10);
  return digits;
}

/** Flipkart.com consumer login phone for price scrape */
async function getPriceLoginPhone() {
  const fromDb = await getSetting(KEYS.pricePhone);
  const raw =
    (fromDb && String(fromDb).trim()) ||
    process.env.FLIPKART_PRICE_PHONE ||
    process.env.FLIPKART_PHONE ||
    '9426279142';
  return normalizePhone(raw) || '9426279142';
}

async function setPriceLoginPhone(phone, userId = null) {
  const normalized = normalizePhone(phone);
  if (!/^\d{10}$/.test(normalized)) {
    const err = new Error('Enter a valid 10-digit Indian mobile number');
    err.status = 400;
    throw err;
  }
  const prev = await getPriceLoginPhone();
  await setSetting(KEYS.pricePhone, normalized, userId);
  // Clear saved Flipkart.com cookies when number changes (old session is wrong account)
  if (prev !== normalized) {
    try {
      const priceDb = require('../db/priceDb');
      await priceDb.ensureSchema();
      await priceDb.query(`DELETE FROM price_browser_sessions WHERE session_key = $1`, [
        'flipkart_com_consumer',
      ]);
      logger.info({ prev, phone: normalized }, 'Cleared Flipkart.com price session after phone change');
    } catch (err) {
      logger.warn({ err: err.message }, 'Could not clear price browser session');
    }
  }
  logger.info({ phone: normalized, userId }, 'Flipkart.com price login phone updated');
  return normalized;
}

function invalidateSettingsCache() {
  cache = null;
  cacheAt = 0;
  settingsCache.clear();
}

module.exports = {
  ensureSettingsSeeded,
  getSellerCredentials,
  getSellerCredentialsMeta,
  setSellerCredentials,
  getPriceLoginPhone,
  setPriceLoginPhone,
  getSetting,
  setSetting,
  invalidateSettingsCache,
  KEYS,
};
