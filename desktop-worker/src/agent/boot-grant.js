'use strict';

/**
 * Boot-time helpers: the engine's database pools (and the root-app scraper modules) are built when the
 * process starts, so a database connection and env settings granted by the server have to be known
 * BEFORE they load. The encrypted cached grant (written by the agent client) is read here early.
 */

const DEFAULT_DATABASE_URL = 'postgresql://postgres:postgres@localhost:5432/flipkart';

const BOOT_ENV_ALLOWLIST = [
  'PRICE_DATABASE_URL',
  'OFFER_DATABASE_URL',
  'AMAZON_DATABASE_URL',
  'FLIPKART_RECALL_SHEET_ID',
  'FLIPKART_RECALL_SHEET_NAME',
  'RESEND_API_KEY',
  'RESEND_FROM',
  'EMAIL_PROVIDER',
  'ALERT_EMAIL_TO',
  'CAPSOLVER_API_KEY',
  'GEMINI_API_KEY',
  'AMAZON_OWN_BRANDS',
  'SCRAPER_NO_PROXY',
  'TZ_DISPLAY',
];

/** The shipped example config carries the local default; that is "not configured", not a pinned choice. */
function isPlaceholderDatabaseUrl(url) {
  const value = String(url || '').trim();
  if (!value) return true;
  return /^postgres(ql)?:\/\/postgres:postgres@(localhost|127\.0\.0\.1):5432\/flipkart\/?$/i.test(value);
}

function cachedGrant(dataDir) {
  try {
    const { createSecureStore } = require('./secure-store');
    const grant = createSecureStore({ dataDir }).load('agent-grant');
    return grant && typeof grant === 'object' ? grant : null;
  } catch (_) {
    return null;
  }
}

/** @returns {string|null} the database URL from the cached server grant, or null */
function cachedDatabaseUrl(dataDir) {
  try {
    const grant = cachedGrant(dataDir);
    const url = grant && grant.database && grant.database.url;
    return typeof url === 'string' && /^postgres(ql)?:\/\//i.test(url) ? url : null;
  } catch (_) {
    return null;
  }
}

/**
 * Restore cached grant env settings (allowlisted DB URLs, keys, Google Sheet config, Flipkart env)
 * before root-app modules build their connection pools at require() time.
 */
function applyCachedGrantEnvAtBoot(dataDir, { env = process.env, databaseUrlPinned = false } = {}) {
  const grant = cachedGrant(dataDir);
  if (!grant) return { applied: false };

  if (!databaseUrlPinned && !env.FDW_DATABASE_URL_OVERRIDE) {
    const dbUrl = grant.database && grant.database.url;
    if (typeof dbUrl === 'string' && /^postgres(ql)?:\/\//i.test(dbUrl)) {
      env.FDW_DATABASE_URL_OVERRIDE = dbUrl;
    }
  }

  if (grant.env && typeof grant.env === 'object') {
    for (const key of BOOT_ENV_ALLOWLIST) {
      if (grant.env[key] != null && grant.env[key] !== '' && !env[key]) {
        env[key] = String(grant.env[key]);
      }
    }
  }

  const fk = grant.marketplaces && grant.marketplaces.flipkart;
  if (fk && typeof fk === 'object') {
    if (fk.email && (!env.FLIPKART_EMAIL || env.FLIPKART_EMAIL === 'seller@local')) env.FLIPKART_EMAIL = String(fk.email);
    if (fk.password && (!env.FLIPKART_PASSWORD || env.FLIPKART_PASSWORD === 'local')) env.FLIPKART_PASSWORD = String(fk.password);
    if (fk.pricePhone && !env.FLIPKART_PRICE_PHONE) env.FLIPKART_PRICE_PHONE = String(fk.pricePhone);
  }

  if (grant.google && typeof grant.google === 'object') {
    if (grant.google.serviceAccountJson && !env.GOOGLE_SERVICE_ACCOUNT_JSON) {
      env.GOOGLE_SERVICE_ACCOUNT_JSON = String(grant.google.serviceAccountJson);
    }
    if (grant.google.recallSheetId && !env.FLIPKART_RECALL_SHEET_ID) {
      env.FLIPKART_RECALL_SHEET_ID = String(grant.google.recallSheetId);
    }
    if (grant.google.recallSheetName && !env.FLIPKART_RECALL_SHEET_NAME) {
      env.FLIPKART_RECALL_SHEET_NAME = String(grant.google.recallSheetName);
    }
  }

  return { applied: true, hasDatabaseUrl: Boolean(grant.database && grant.database.url) };
}

module.exports = {
  DEFAULT_DATABASE_URL,
  isPlaceholderDatabaseUrl,
  cachedGrant,
  cachedDatabaseUrl,
  applyCachedGrantEnvAtBoot,
};
