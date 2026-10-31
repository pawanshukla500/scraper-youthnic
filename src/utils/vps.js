'use strict';

/**
 * Host resource profiles.
 * Production target: Hostinger KVM 2 — 2 vCPU / 8 GB RAM / 100 GB NVMe.
 * Small profile kept for ≤2 GB / 1 vCPU hosts.
 */

const os = require('os');
const fs = require('fs');
const path = require('path');
const logger = require('./logger');

function totalRamMb() {
  return Math.floor(os.totalmem() / (1024 * 1024));
}

function isSmallVps() {
  if (process.env.RENDER || process.env.IS_RENDER || process.env.K_SERVICE) return true;
  return totalRamMb() <= 2200 || os.cpus().length <= 1;
}

/** Hostinger KVM 2 and above (8 GB / 2+ vCPU). */
function isLargeVps() {
  if (process.env.RENDER || process.env.IS_RENDER || process.env.K_SERVICE) return false;
  return totalRamMb() >= 6000 && os.cpus().length >= 2;
}

/** Env defaults for Hostinger KVM 2 — speed + resilience */
function applyLargeVpsEnvDefaults() {
  if (!isLargeVps()) return { applied: false };

  const defaults = {
    PRICE_WORKERS: '4',
    PRICE_WORKERS_MAX: '4',
    PRICE_BATCH_SIZE: '100',
    PRICE_BROWSER_RECYCLE_EVERY: '120',
    PRICE_WORKER_PAUSE_MS_MIN: '120',
    PRICE_WORKER_PAUSE_MS_MAX: '280',
    PRICE_NAV_SETTLE_MS: '180',
    PRICE_RECYCLE_EVERY_BATCHES: '25',
    PRICE_COMPLETE_ROUNDS: '2',
    PRICE_MAX_LISTING_ATTEMPTS: '2',
    RESUME_INCOMPLETE_CRON_EXPR: '*/10 * * * *',
    AUTO_RESUME_ON_BOOT: 'true',
    AUTO_RESUME_INCOMPLETE: 'true',
    FORCE_PRICE_WORKERS: 'true',
    MIN_FREE_MB_OFFER: '1200',
    MIN_FREE_MB_PRICE: '1800',
    MIN_FREE_DISK_MB: '4096',
    // Offer 9 AM · Price 11 AM IST
    DAILY_CRON_EXPR: process.env.DAILY_CRON_EXPR || '0 9 * * *',
    PRICE_CRON_EXPR: process.env.PRICE_CRON_EXPR || '0 11 * * *',
  };

  const applied = {};
  for (const [k, v] of Object.entries(defaults)) {
    if (process.env[k] == null || String(process.env[k]).trim() === '') {
      process.env[k] = v;
      applied[k] = v;
    }
  }

  // Prefer 4 workers on KVM 2 unless forced lower in .env with FORCE_PRICE_WORKERS=false
  if (String(process.env.FORCE_PRICE_WORKERS || 'true').toLowerCase() === 'true') {
    const current = Number(process.env.PRICE_WORKERS || 0);
    if (!Number.isFinite(current) || current < 3) {
      process.env.PRICE_WORKERS = '4';
      process.env.PRICE_WORKERS_MAX = '4';
      applied.PRICE_WORKERS = '4';
      applied.PRICE_WORKERS_MAX = '4';
    }
  }

  logger.info(
    { totalRamMb: totalRamMb(), cpus: os.cpus().length, applied },
    'Hostinger KVM 2 profile active (4 price workers · 9AM/11AM IST)'
  );
  return { applied: true, values: applied };
}

/** Env defaults for small VPS hosts (≤2 GB / 1 vCPU) */
function applySmallVpsEnvDefaults() {
  if (isLargeVps()) {
    return applyLargeVpsEnvDefaults();
  }

  if (!isSmallVps()) return { applied: false };

  const defaults = {
    PRICE_WORKERS: '1',
    PRICE_WORKERS_MAX: '1',
    PRICE_BATCH_SIZE: '50',
    PRICE_BROWSER_RECYCLE_EVERY: '40',
    PRICE_WORKER_PAUSE_MS_MIN: '700',
    PRICE_WORKER_PAUSE_MS_MAX: '1400',
    PRICE_NAV_SETTLE_MS: '400',
    OFFER_PAUSE_MS: '3000',
    MIN_FREE_MB_OFFER: '750',
    MIN_FREE_MB_PRICE: '450',
    MIN_FREE_DISK_MB: '2048',
    JOB_LOG_RETENTION_DAYS: '7',
    ALERT_LOG_RETENTION_DAYS: '14',
    SCRAPER_HEADLESS: 'true',
    DAILY_CRON_EXPR: process.env.DAILY_CRON_EXPR || '0 9 * * *',
    PRICE_CRON_EXPR: process.env.PRICE_CRON_EXPR || '0 11 * * *',
  };

  const applied = {};
  for (const [k, v] of Object.entries(defaults)) {
    if (k === 'PRICE_WORKERS' || k === 'PRICE_WORKERS_MAX') {
      if (String(process.env.FORCE_PRICE_WORKERS || '').toLowerCase() !== 'true') {
        process.env[k] = v;
        applied[k] = v;
        continue;
      }
    }
    if (process.env[k] == null || String(process.env[k]).trim() === '') {
      process.env[k] = v;
      applied[k] = v;
    }
  }

  logger.info(
    { totalRamMb: totalRamMb(), cpus: os.cpus().length, applied },
    'Small-VPS profile active (1 vCPU / ~2 GB)'
  );
  return { applied: true, values: applied };
}

async function bootCleanup() {
  try {
    const { clearStaleChromeProfiles } = require('../scraper/browser');
    clearStaleChromeProfiles();
  } catch (err) {
    logger.warn({ err: err.message }, 'Chrome profile cleanup skipped');
  }
  try {
    const { cleanupScrapeArtifacts } = require('../scraper/offer-details');
    cleanupScrapeArtifacts();
  } catch (err) {
    logger.warn({ err: err.message }, 'Scrape artifact cleanup skipped');
  }
  try {
    const tmp = path.join(process.cwd(), 'tmp');
    if (fs.existsSync(tmp)) {
      for (const name of fs.readdirSync(tmp)) {
        if (/^(detail-fail-|job-\d+-offer-queue)/i.test(name) || /\.(jpg|jpeg|png|crdownload)$/i.test(name)) {
          try {
            fs.unlinkSync(path.join(tmp, name));
          } catch (_) {
            /* ignore */
          }
        }
      }
    }
  } catch (_) {
    /* ignore */
  }
}

module.exports = {
  totalRamMb,
  isSmallVps,
  isLargeVps,
  applySmallVpsEnvDefaults,
  applyLargeVpsEnvDefaults,
  bootCleanup,
};
