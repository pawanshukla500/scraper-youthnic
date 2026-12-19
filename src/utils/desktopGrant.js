'use strict';

/**
 * Grant payload (Protocol §3): everything a signed-in desktop needs, in one
 * response. The database URL is never handed to a remote caller when it is
 * loopback-only on the server, and the env allowlist is exact.
 */

const crypto = require('crypto');
const config = require('../config');
const logger = require('./logger');
const settings = require('./settings');
const desktopSchedule = require('./desktopSchedule');
const { decryptSecretValue } = require('./secretBox');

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

const DB_URL_KEYS = new Set(['PRICE_DATABASE_URL', 'OFFER_DATABASE_URL', 'AMAZON_DATABASE_URL']);

function isLoopbackAddress(addr) {
  const a = String(addr || '').replace(/^::ffff:/i, '');
  return a === '127.0.0.1' || a === '::1' || a === 'localhost';
}

function isLoopbackHost(urlValue) {
  try {
    return isLoopbackAddress(new URL(String(urlValue)).hostname.replace(/^\[(.*)\]$/, '$1'));
  } catch (_) {
    return false;
  }
}

function requestIsLoopback(req) {
  if (!req) return false;
  // req.ip honours `trust proxy`: behind a reverse proxy on the same host it is the real client. The raw socket
  // address is deliberately not consulted - it is loopback for every request that arrives through a local proxy,
  // which would waive the HTTPS requirement and hand loopback database URLs to remote desktops.
  return isLoopbackAddress(req.ip);
}

/**
 * Pure resolution so the loopback rules are unit-testable without a request.
 * Order: desktop_database_url setting → DESKTOP_DATABASE_URL env →
 * DATABASE_URL (only when its host is not loopback, or the requester is).
 */
function resolveDatabase({ settingUrl, desktopEnvUrl, databaseUrl, requestLoopback }) {
  if (settingUrl) return { url: settingUrl, source: 'setting', warning: null };
  if (desktopEnvUrl) return { url: desktopEnvUrl, source: 'env', warning: null };
  if (databaseUrl && (!isLoopbackHost(databaseUrl) || requestLoopback)) {
    return { url: databaseUrl, source: isLoopbackHost(databaseUrl) ? 'request-local' : 'env', warning: null };
  }
  return {
    url: null,
    source: null,
    warning: 'server database is loopback-only; set desktop_database_url',
  };
}

function buildAllowlistedEnv(req, env = process.env) {
  const out = {};
  for (const key of ENV_ALLOWLIST) {
    const value = env[key];
    if (value == null || value === '') continue;
    if (DB_URL_KEYS.has(key) && isLoopbackHost(value) && !requestIsLoopback(req)) continue;
    out[key] = value;
  }
  return out;
}

function canonicalStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(value[k])}`).join(',')}}`;
}

function computeGrantVersion(payload) {
  return crypto.createHash('sha1').update(canonicalStringify(payload), 'utf8').digest('hex');
}

async function marketplaceCredentials() {
  const [flipkart, pricePhone, amazonEmail, amazonPassword, myntraEmail, myntraPassword] = await Promise.all([
    settings.getSellerCredentials({ fresh: true }),
    settings.getPriceLoginPhone(),
    settings.getSetting('amazon_email'),
    settings.getSetting('amazon_password'),
    settings.getSetting('myntra_email'),
    settings.getSetting('myntra_password'),
  ]);
  return {
    flipkart: {
      email: flipkart.email || '',
      password: decryptSecretValue(flipkart.password),
      pricePhone: pricePhone || '',
    },
    amazon: {
      email: String(amazonEmail || process.env.AMAZON_EMAIL || ''),
      password: decryptSecretValue(amazonPassword || process.env.AMAZON_PASSWORD || ''),
    },
    myntra: {
      email: String(myntraEmail || process.env.MYNTRA_EMAIL || ''),
      password: decryptSecretValue(myntraPassword || process.env.MYNTRA_PASSWORD || ''),
    },
  };
}

async function buildGrant(req) {
  const [settingUrl, { schedule, version }, { mode }] = await Promise.all([
    settings.getSetting('desktop_database_url'),
    desktopSchedule.getSchedule(),
    desktopSchedule.resolveExecutionMode(),
  ]);
  const database = resolveDatabase({
    settingUrl: settingUrl || null,
    desktopEnvUrl: process.env.DESKTOP_DATABASE_URL || null,
    databaseUrl: process.env.DATABASE_URL || null,
    requestLoopback: requestIsLoopback(req),
  });
  const storedKey = await settings.getSetting('google_service_account_json').catch(() => null);
  const payload = {
    database,
    env: buildAllowlistedEnv(req),
    marketplaces: await marketplaceCredentials(),
    google: {
      serviceAccountJson: decryptSecretValue(storedKey || process.env.GOOGLE_SERVICE_ACCOUNT_JSON || '') || null,
      recallSheetId: config.recallSheetId || '',
      recallSheetName: config.recallSheetName || '',
    },
    schedule: { version, enabled: schedule.enabled, timezone: schedule.timezone, tasks: schedule.tasks },
    executionMode: mode,
    features: { agentProtocol: 1, dbRelay: true },
  };
  return {
    ok: true,
    grantVersion: computeGrantVersion(payload),
    issuedAt: new Date().toISOString(),
    ...payload,
  };
}

module.exports = {
  ENV_ALLOWLIST,
  isLoopbackAddress,
  isLoopbackHost,
  requestIsLoopback,
  resolveDatabase,
  buildAllowlistedEnv,
  canonicalStringify,
  computeGrantVersion,
  marketplaceCredentials,
  buildGrant,
  _logger: logger,
};
