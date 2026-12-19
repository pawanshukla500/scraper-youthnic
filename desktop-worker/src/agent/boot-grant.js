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
 * plus any locally saved DPAPI marketplace credentials before root-app modules build pools.
 */
function applyCachedGrantEnvAtBoot(dataDir, { env = process.env, databaseUrlPinned = false } = {}) {
  const grant = cachedGrant(dataDir);
  let appliedGrant = false;

  if (grant) {
    appliedGrant = true;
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
      if (fk.email && !/^seller@local$/i.test(String(fk.email)) && (!env.FLIPKART_EMAIL || env.FLIPKART_EMAIL === 'seller@local')) {
        env.FLIPKART_EMAIL = String(fk.email);
      }
      if (fk.password && String(fk.password) !== 'local' && (!env.FLIPKART_PASSWORD || env.FLIPKART_PASSWORD === 'local')) {
        env.FLIPKART_PASSWORD = String(fk.password);
      }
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
  }

  try {
    const { createSecureStore } = require('./secure-store');
    const { resolveDataDir, resolvePersistentBackupDir } = require('../utils/data-dir');
    let localCreds = createSecureStore({ dataDir }).load('marketplace-credentials');
    if ((!localCreds || !localCreds.flipkart || !localCreds.flipkart.email) && dataDir && require('path').resolve(dataDir) === resolveDataDir()) {
      const backupDir = resolvePersistentBackupDir();
      if (backupDir) {
        const backed = createSecureStore({ dataDir: backupDir }).load('marketplace-credentials');
        if (backed && backed.flipkart) localCreds = backed;
      }
    }
    const fkLocal = localCreds && localCreds.flipkart;
    if (fkLocal && typeof fkLocal === 'object') {
      if (fkLocal.email && !/^seller@local$/i.test(String(fkLocal.email)) && (!env.FLIPKART_EMAIL || env.FLIPKART_EMAIL === 'seller@local')) {
        env.FLIPKART_EMAIL = String(fkLocal.email);
      }
      if (fkLocal.password && String(fkLocal.password) !== 'local' && (!env.FLIPKART_PASSWORD || env.FLIPKART_PASSWORD === 'local')) {
        env.FLIPKART_PASSWORD = String(fkLocal.password);
      }
      if (fkLocal.pricePhone && !env.FLIPKART_PRICE_PHONE) {
        env.FLIPKART_PRICE_PHONE = String(fkLocal.pricePhone);
      }
    }
  } catch (_) {}

  return { applied: appliedGrant, hasDatabaseUrl: Boolean(grant && grant.database && grant.database.url) };
}

module.exports = {
  DEFAULT_DATABASE_URL,
  isPlaceholderDatabaseUrl,
  cachedGrant,
  cachedDatabaseUrl,
  applyCachedGrantEnvAtBoot,
};
