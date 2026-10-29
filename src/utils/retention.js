'use strict';

const db = require('../db');
const logger = require('./logger');

/**
 * Keep DB + disk lean for long-run VPS operation.
 */
async function cleanupOldLogs({
  jobLogDays = Number(process.env.JOB_LOG_RETENTION_DAYS || 14),
  alertDays = Number(process.env.ALERT_LOG_RETENTION_DAYS || 30),
} = {}) {
  let offerLogs = 0;
  try {
    const offerDb = require('../db/offerDb');
    await offerDb.ensureSchema();
    const r1 = await offerDb.query(
      `DELETE FROM scrape_job_logs WHERE created_at < now() - ($1::text || ' days')::interval`,
      [String(jobLogDays)]
    );
    offerLogs = r1.rowCount || 0;
  } catch (_) {
    const r1 = await db
      .query(
        `DELETE FROM scrape_job_logs WHERE created_at < now() - ($1::text || ' days')::interval`,
        [String(jobLogDays)]
      )
      .catch(() => ({ rowCount: 0 }));
    offerLogs = r1.rowCount || 0;
  }

  let priceLogs = 0;
  try {
    const priceDb = require('../db/priceDb');
    await priceDb.ensureSchema();
    const r2 = await priceDb.query(
      `DELETE FROM price_scrape_job_logs WHERE created_at < now() - ($1::text || ' days')::interval`,
      [String(jobLogDays)]
    );
    priceLogs = r2.rowCount || 0;
  } catch (_) {
    const r2 = await db
      .query(
        `DELETE FROM price_scrape_job_logs WHERE created_at < now() - ($1::text || ' days')::interval`,
        [String(jobLogDays)]
      )
      .catch(() => ({ rowCount: 0 }));
    priceLogs = r2.rowCount || 0;
  }

  const r3 = await db
    .query(`DELETE FROM alert_log WHERE created_at < now() - ($1::text || ' days')::interval`, [
      String(alertDays),
    ])
    .catch(() => ({ rowCount: 0 }));

  await db
    .query(`DELETE FROM password_reset_tokens WHERE expires_at < now() - interval '7 days'`)
    .catch(() => null);

  try {
    const { cleanupScrapeArtifacts } = require('../scraper/offer-details');
    cleanupScrapeArtifacts();
  } catch (_) {
    /* ignore */
  }

  const summary = {
    scrape_job_logs: offerLogs,
    price_scrape_job_logs: priceLogs,
    alert_log: r3.rowCount || 0,
  };
  logger.info(summary, 'Log retention cleanup done');
  return summary;
}

module.exports = { cleanupOldLogs };
