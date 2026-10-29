'use strict';

const db = require('../db');
const officeDb = require('../db/officeDb');
const offerDb = require('../db/offerDb');
const priceDb = require('../db/priceDb');
const myntraDb = require('../db/myntraDb');
const { getResourceSnapshot } = require('./resources');
const settings = require('./settings');
const { providerConfiguration, getEmailActivityReport } = require('./emailActivity');

async function getHealthReport() {
  const resources = getResourceSnapshot();
  await Promise.allSettled([offerDb.ensureSchema(), priceDb.ensureSchema(), myntraDb.ensureSchema()]);

  const [
    offerToday,
    priceToday,
    recallToday,
    myntraToday,
    unique,
    pricedToday,
    lastOffer,
    lastPrice,
    lastRecall,
    lastMyntra,
    fails,
    alerts,
    appOk,
    officeOk,
    neonOfferOk,
    neonPriceOk,
  ] = await Promise.all([
    offerDb.query(
      `SELECT id, status, processed, total_offers, started_at, finished_at, error_message
       FROM scrape_jobs WHERE scrape_date = CURRENT_DATE ORDER BY id DESC LIMIT 1`
    ).catch(() => ({ rows: [] })),
    priceDb.query(
      `SELECT id, status, processed, total, ok_count, fail_count, started_at, finished_at, error_message
       FROM price_scrape_jobs WHERE scrape_date = CURRENT_DATE ORDER BY id DESC LIMIT 1`
    ).catch(() => ({ rows: [] })),
    offerDb.query(
      `SELECT id, status, processed, total_recalls, skipped, appended_rows, started_at, finished_at, error_message
       FROM recall_scrape_jobs WHERE scrape_date = CURRENT_DATE ORDER BY id DESC LIMIT 1`
    ).catch(() => ({ rows: [] })),
    myntraDb.query(
      `SELECT id, status, processed, total, ok_count, fail_count, started_at, finished_at, error_message
       FROM myntra_scrape_jobs WHERE scrape_date = CURRENT_DATE ORDER BY id DESC LIMIT 1`
    ).catch(() => ({ rows: [] })),
    priceDb.query(`SELECT COUNT(*)::int AS n FROM unique_listings`).catch(() => ({ rows: [{ n: 0 }] })),
    priceDb.query(
      `SELECT COUNT(*)::int AS n FROM listing_selling_prices
       WHERE price_date = CURRENT_DATE AND selling_price IS NOT NULL`
    ).catch(() => ({ rows: [{ n: 0 }] })),
    offerDb.query(
      `SELECT id, status, started_at, finished_at FROM scrape_jobs ORDER BY id DESC LIMIT 1`
    ).catch(() => ({ rows: [] })),
    priceDb.query(
      `SELECT id, status, started_at, finished_at FROM price_scrape_jobs ORDER BY id DESC LIMIT 1`
    ).catch(() => ({ rows: [] })),
    offerDb.query(
      `SELECT id, status, started_at, finished_at FROM recall_scrape_jobs ORDER BY id DESC LIMIT 1`
    ).catch(() => ({ rows: [] })),
    myntraDb.query(
      `SELECT id, status, started_at, finished_at FROM myntra_scrape_jobs ORDER BY id DESC LIMIT 1`
    ).catch(() => ({ rows: [] })),
    offerDb
      .query(
        `SELECT COUNT(*)::int AS n FROM scrape_jobs
         WHERE scrape_date = CURRENT_DATE AND status IN ('failed','partial')`
      )
      .catch(() => ({ rows: [{ n: 0 }] })),
    db.query(`SELECT kind, message, created_at FROM alert_log ORDER BY id DESC LIMIT 15`).catch(() => ({
      rows: [],
    })),
    db.query('SELECT 1').then(() => true).catch(() => false),
    officeDb.ping(),
    offerDb.ping(),
    priceDb.ping(),
  ]);

  const creds = await settings.getSellerCredentialsMeta().catch(() => ({ email: null, updatedAt: null }));
  const emailReport = await getEmailActivityReport({ page: 1 });
  const emailProvider = providerConfiguration();

  const warnings = [];
  if (resources.totalMb <= 2200) {
    warnings.push(
      'Host has ~2 GB RAM — do not run offer + price scrapes together; Hostinger KVM 2 (8 GB) is recommended.'
    );
  }
  if (resources.availableMb < 700) {
    warnings.push(`Low free RAM: ${resources.availableMb} MB`);
  }
  if (resources.diskFreeMb != null && resources.diskFreeMb < 2048) {
    warnings.push(`Low disk: ${resources.diskFreeMb} MB free`);
  }
  if (officeDb.enabled && !officeOk) {
    warnings.push('Office Postgres is unreachable; optional office sync is paused.');
  }
  if (!appOk) {
    warnings.push('Primary Hostinger database is unreachable');
  }
  if (!neonOfferOk) {
    warnings.push('Offer DB (Neon) unreachable');
  }
  if (!neonPriceOk) {
    warnings.push('Price DB (Neon) unreachable');
  }
  if (!offerToday.rows[0]) {
    warnings.push('No offer scrape job recorded for today yet');
  } else if (['failed', 'partial'].includes(offerToday.rows[0].status)) {
    warnings.push(`Today's offer job is ${offerToday.rows[0].status}`);
  }
  if (!priceToday.rows[0]) {
    warnings.push('No price scrape job recorded for today yet');
  } else if (['failed', 'partial'].includes(priceToday.rows[0].status)) {
    warnings.push(`Today's price job is ${priceToday.rows[0].status}`);
  }
  if (!recallToday.rows[0]) {
    warnings.push('No recall scrape job recorded for today yet');
  } else if (['failed', 'partial'].includes(recallToday.rows[0].status)) {
    warnings.push(`Today's recall job is ${recallToday.rows[0].status}`);
  }
  if (!myntraToday.rows[0]) {
    warnings.push('No Myntra scrape job recorded for today yet');
  } else if (['failed', 'partial'].includes(myntraToday.rows[0].status)) {
    warnings.push(`Today's Myntra job is ${myntraToday.rows[0].status}`);
  }

  const ramUsedPercent = resources.totalMb
    ? Math.round((resources.usedMb / resources.totalMb) * 100)
    : 0;
  const hasCriticalWarning = !appOk || !neonOfferOk || !neonPriceOk || resources.availableMb < 350;
  const overallStatus = hasCriticalWarning ? 'critical' : warnings.length ? 'attention' : 'healthy';

  return {
    resources,
    warnings,
    overallStatus,
    server: {
      uptimeSeconds: Math.floor(process.uptime()),
      nodeVersion: process.version,
      environment: process.env.NODE_ENV || 'production',
      ramUsedPercent,
    },
    databases: {
      app: appOk ? 'ok' : 'down',
      office: officeOk ? 'ok' : officeDb.enabled ? 'down' : 'not_configured',
      offerDb: neonOfferOk ? (offerDb.isRemote ? 'neon' : 'local') : 'down',
      priceDb: neonPriceOk ? (priceDb.isRemote ? 'neon' : 'local') : 'down',
    },
    schedules: {
      offers: process.env.DAILY_CRON_EXPR || '0 9 * * *',
      prices: process.env.PRICE_CRON_EXPR || '0 11 * * *',
      recalls: process.env.RECALL_CRON_EXPR || '0 23 * * *',
      myntra: process.env.MYNTRA_CRON_EXPR || '30 7 * * *',
      priceSync: process.env.PRICE_SYNC_CRON_EXPR || '*/15 * * * *',
      tz: process.env.DAILY_CRON_TZ || 'Asia/Kolkata',
      priceWorkers: process.env.PRICE_WORKERS || '4',
    },
    seller: {
      email: creds.email,
      updatedAt: creds.updatedAt,
    },
    today: {
      offer: offerToday.rows[0] || null,
      price: priceToday.rows[0] || null,
      recall: recallToday.rows[0] || null,
      myntra: myntraToday.rows[0] || null,
      uniqueListings: unique.rows[0].n,
      pricedToday: pricedToday.rows[0].n,
      problemJobs: fails.rows[0].n,
    },
    lastOffer: lastOffer.rows[0] || null,
    lastPrice: lastPrice.rows[0] || null,
    lastRecall: lastRecall.rows[0] || null,
    lastMyntra: lastMyntra.rows[0] || null,
    recentAlerts: alerts.rows,
    email: {
      provider: emailProvider,
      stats: emailReport.stats,
      schemaReady: emailReport.schemaReady,
    },
  };
}

module.exports = { getHealthReport };
