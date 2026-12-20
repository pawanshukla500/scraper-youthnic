'use strict';

const os = require('os');
const fs = require('fs');
const path = require('path');

require('dotenv').config();

// Apply VPS profile defaults (Hostinger KVM 2 = large; ≤2GB = small) BEFORE reading config
try {
  require('./utils/vps').applySmallVpsEnvDefaults();
} catch (_) {
  /* logger may not be ready; ignore */
}

const required = ['DATABASE_URL'];

for (const key of required) {
  if (!process.env[key] || String(process.env[key]).trim() === '') {
    throw new Error(`Missing required environment variable: ${key}`);
  }
}

function detectChromePath() {
  if (process.env.PUPPETEER_EXECUTABLE_PATH && fs.existsSync(process.env.PUPPETEER_EXECUTABLE_PATH)) {
    return process.env.PUPPETEER_EXECUTABLE_PATH;
  }
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    '/usr/bin/google-chrome-stable',
    '/usr/bin/google-chrome',
    '/opt/google/chrome/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ];
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/bin/google-chrome-stable';
}

function resolveScrapeDb(envUrl, fallback) {
  const u = (envUrl || '').trim();
  if (!u) return fallback;
  if ((u.includes('127.0.0.1:5432') || u.includes('localhost:5432')) && (process.platform === 'win32' || process.env.RENDER || process.env.IS_RENDER || process.env.K_SERVICE)) {
    return fallback;
  }
  return u;
}

const config = {
  port: Number(process.env.PORT || 8080),
  nodeEnv: process.env.NODE_ENV || 'production',
  isDev: (process.env.NODE_ENV || 'production') !== 'production',
  /** Optional API key for Cloud Scheduler / automation only */
  scraperApiKey: process.env.SCRAPER_API_KEY || process.env.TEAM_ACCESS_TOKEN || '',
  /** Primary app DB — Neon for login/users/settings (also used if scrape URLs unset) */
  databaseUrl: process.env.DATABASE_URL,
  /**
   * Office Postgres — scrape data sync target when online.
   * If unset, sync is skipped (app can run fully on Neon).
   */
  officeDatabaseUrl: (process.env.OFFICE_DATABASE_URL || '').trim() || null,
  /**
   * Neon (or any always-on Postgres) for overnight price scrape.
   * When unset, price tables use DATABASE_URL.
   */
  priceDatabaseUrl: resolveScrapeDb(process.env.PRICE_DATABASE_URL || process.env.NEON_DATABASE_URL, process.env.DATABASE_URL),
  /** Neon for offer scrape — defaults to same URL as PRICE_DATABASE_URL / DATABASE_URL */
  offerDatabaseUrl: resolveScrapeDb(process.env.OFFER_DATABASE_URL || process.env.PRICE_DATABASE_URL || process.env.NEON_DATABASE_URL, process.env.DATABASE_URL),
  flipkartEmail: process.env.FLIPKART_EMAIL || '',
  flipkartPassword: process.env.FLIPKART_PASSWORD || '',
  puppeteerExecutablePath: detectChromePath(),
  logLevel: process.env.LOG_LEVEL || 'info',
  otpTimeoutMs: Number(process.env.OTP_TIMEOUT_MS || 5 * 60 * 1000),
  cookieName: 'fk_session',
  cookieMaxAgeMs: 14 * 24 * 60 * 60 * 1000,
  /** Dedicated HMAC secret is preferred; existing strong server secrets are safe fallbacks. */
  sessionSecret:
    process.env.SESSION_SECRET ||
    process.env.SCRAPER_API_KEY ||
    process.env.ADMIN_PASSWORD ||
    '',
  sellerHomeUrl: 'https://seller.flipkart.com/',
  recallListUrl:
    process.env.RECALL_LIST_URL ||
    'https://seller.flipkart.com/index.html#dashboard/fa/newRecall?state=COMPLETED',
  recallStatusFilter: String(
    process.env.RECALL_STATUS_FILTER || 'PL_DISPATCHED,READY_FOR_PICK_UP,COMPLETED'
  )
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean),
  recallSheetId:
    process.env.FLIPKART_RECALL_SHEET_ID ||
    process.env.GOOGLE_SHEETS_SPREADSHEET_ID ||
    '1_YdWj4SL9x0_VmqElGqncPrXaS_O0Ito3_rXPcaydF0',
  recallSheetName:
    process.env.FLIPKART_RECALL_SHEET_NAME ||
    process.env.GOOGLE_SHEETS_SHEET_NAME ||
    'Flipkart',
  /** Opted-In → Ongoing only (not Upcoming / All) */
  offersListUrl:
    process.env.OFFERS_LIST_URL ||
    'https://seller.flipkart.com/index.html#dashboard/promo/fk/listV2?offerState=OPTED_IN&filters=%7B%22status%22%3A%5B%22ONGOING%22%5D%7D&source=nav-menu',
  /** Keep only Ongoing offers from API/DOM (case-insensitive) */
  offerStatusFilter: String(process.env.OFFER_STATUS_FILTER || 'ONGOING')
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean),
  downloadDir:
    process.env.DOWNLOAD_DIR ||
    (process.env.WORKER_DATA_DIR
      ? path.join(path.resolve(process.env.WORKER_DATA_DIR), 'downloads')
      : path.join(os.tmpdir(), 'flipkart-downloads')),
  maxOffers: Number(process.env.FLIPKART_MAX_OFFERS || 0) || 0,
  scraperHeadless: (() => {
    if (process.env.K_SERVICE || process.env.CLOUD_RUN_JOB) return true;
    if (process.env.SCRAPER_HEADLESS != null) {
      return String(process.env.SCRAPER_HEADLESS).toLowerCase() === 'true';
    }
    return true;
  })(),
  skipScrapedToday: String(process.env.SKIP_SCRAPED_TODAY || 'true').toLowerCase() !== 'false',
  offerPauseMs: Math.max(1000, Number(process.env.OFFER_PAUSE_MS || 3000)),
  /** 4 on Hostinger KVM 2 (8 GB / 2 vCPU); 1 on ≤2 GB hosts. Cap 5. */
  priceWorkers: Math.max(1, Math.min(5, Number(process.env.PRICE_WORKERS || 4))),
  priceBatchSize: Math.max(10, Math.min(200, Number(process.env.PRICE_BATCH_SIZE || 100))),
  geminiApiKey: (process.env.GEMINI_API_KEY || '').trim(),
};

module.exports = config;
