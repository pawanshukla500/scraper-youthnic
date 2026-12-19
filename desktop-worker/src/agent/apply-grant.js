'use strict';

/**
 * Applies a server grant locally (Protocol §8): allowlisted env values,
 * database URL, marketplace credentials, Google service account, and the
 * remote schedule. Never writes secrets to worker-config.json.
 */

// Mirror of the server-side allowlist (src/utils/desktopGrant.js). Kept as a
// local copy so the packaged desktop worker stays self-contained; the server
// already filters, this is defence in depth.
const ENV_ALLOWLIST = [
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

const DB_ENV_KEYS = ['PRICE_DATABASE_URL', 'OFFER_DATABASE_URL', 'AMAZON_DATABASE_URL'];

/**
 * @param {object} grant parsed /api/desktop/grant payload
 * @param {object} deps  { db, cronManager, env, log, saveMarketplaceCredentials, databaseUrlPinned, bootDatabaseUrl, bootEnv }
 * @returns {{appliedEnv: string[], dbUpdated: boolean, scheduleVersion: number|null, credentials: string[]}}
 */
function applyGrant(grant, deps = {}) {
  const env = deps.env || process.env;
  const log = typeof deps.log === 'function' ? deps.log : () => {};
  const summary = {
    appliedEnv: [],
    dbUpdated: false,
    dbPinned: false,
    restartRequired: false,
    scheduleVersion: null,
    credentials: [],
  };
  if (!grant || typeof grant !== 'object') return summary;

  for (const key of ENV_ALLOWLIST) {
    if (grant.env && grant.env[key] != null && grant.env[key] !== '') {
      const nextVal = String(grant.env[key]);
      const prevBootVal = deps.bootEnv && Object.prototype.hasOwnProperty.call(deps.bootEnv, key)
        ? deps.bootEnv[key]
        : undefined;
      env[key] = nextVal;
      summary.appliedEnv.push(key);
      if (DB_ENV_KEYS.includes(key) && !deps.databaseUrlPinned && prevBootVal !== undefined && prevBootVal !== nextVal) {
        summary.restartRequired = true;
      }
    }
  }

  if (grant.database?.url && deps.db && typeof deps.db.updateDatabaseUrl === 'function') {
    const url = String(grant.database.url);
    if (deps.databaseUrlPinned) {
      // The operator chose a database on this PC; the server's value is informational only.
      summary.dbPinned = true;
      log('warn', 'This PC pins its own database URL (worker-config.json); the server-granted database was not applied.');
    } else {
      const current = typeof deps.db.getDatabaseUrl === 'function' ? deps.db.getDatabaseUrl() : null;
      if (current !== url) {
        deps.db.updateDatabaseUrl(url);
        summary.dbUpdated = true;
      }
      // The scraper modules shared with the web app build their pools at start-up: they need a restart to follow.
      if (deps.bootDatabaseUrl && deps.bootDatabaseUrl !== url) summary.restartRequired = true;
    }
  } else if (grant.database && grant.database.url == null && grant.database.warning) {
    log('info', `Server notice: ${grant.database.warning} — Admin HTTPS DB Relay will be used automatically.`);
  }

  const marketplaces = grant.marketplaces || {};
  for (const name of ['flipkart', 'amazon', 'myntra']) {
    const creds = marketplaces[name];
    if (!creds || typeof creds !== 'object') continue;
    const email = String(creds.email || '').trim();
    const password = String(creds.password || '');
    const pricePhone = String(creds.pricePhone || '').trim();
    // Never overwrite locally saved credentials with empty server grant fields.
    if (!email && !password && !pricePhone) continue;
    if (typeof deps.saveMarketplaceCredentials === 'function') {
      try {
        deps.saveMarketplaceCredentials(name, {
          ...(email ? { email } : {}),
          ...(password ? { password } : {}),
          ...(pricePhone ? { pricePhone } : {}),
        });
        summary.credentials.push(name);
      } catch (err) {
        log('warn', `Could not store ${name} credentials from grant: ${err.message}`);
      }
    }
    if (name === 'flipkart') {
      // Legacy root-app modules read these env vars directly.
      if (email && !/^seller@local$/i.test(email)) env.FLIPKART_EMAIL = email;
      if (password && password !== 'local') env.FLIPKART_PASSWORD = password;
      if (pricePhone) env.FLIPKART_PRICE_PHONE = pricePhone;
    }
  }

  if (grant.google?.serviceAccountJson) {
    env.GOOGLE_SERVICE_ACCOUNT_JSON = String(grant.google.serviceAccountJson);
    summary.appliedEnv.push('GOOGLE_SERVICE_ACCOUNT_JSON');
  }
  if (grant.google?.recallSheetId) env.FLIPKART_RECALL_SHEET_ID = String(grant.google.recallSheetId);
  if (grant.google?.recallSheetName) env.FLIPKART_RECALL_SHEET_NAME = String(grant.google.recallSheetName);

  if (grant.schedule && deps.cronManager && typeof deps.cronManager.applyRemoteSchedule === 'function') {
    const applied = deps.cronManager.applyRemoteSchedule(grant.schedule);
    summary.scheduleVersion = applied?.version ?? grant.schedule.version ?? null;
  }

  log('success', `Desktop grant applied (dbUpdated=${summary.dbUpdated}, env=${summary.appliedEnv.length}, scheduleVersion=${summary.scheduleVersion}).`);
  return summary;
}

module.exports = { applyGrant, ENV_ALLOWLIST };
