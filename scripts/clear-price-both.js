'use strict';

/**
 * Clear selling-price tables on BOTH Neon (PRICE_DATABASE_URL) and office (DATABASE_URL).
 * Keeps unique_listings catalog intact.
 *
 * Usage (from project root):
 *   node scripts/clear-price-both.js
 */

require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });

const { Pool } = require('pg');

async function clearPool(label, connectionString, { ssl } = {}) {
  if (!connectionString) {
    console.log(label, 'SKIP — no connection string');
    return;
  }
  const pool = new Pool({
    connectionString,
    connectionTimeoutMillis: 20_000,
    ssl: ssl || (/neon\.tech|sslmode=require/i.test(connectionString)
      ? { rejectUnauthorized: false }
      : undefined),
  });
  try {
    await pool.query('SELECT 1');
    const before = await pool.query(`
      SELECT
        (SELECT COUNT(*)::int FROM listing_selling_prices) AS prices,
        (SELECT COUNT(*)::int FROM price_scrape_jobs) AS jobs,
        (SELECT COUNT(*)::int FROM price_scrape_job_logs) AS logs
    `);
    console.log(label, 'before', before.rows[0]);

    await pool.query(
      `UPDATE price_scrape_jobs
       SET status = 'cancelled', finished_at = COALESCE(finished_at, now()),
           error_message = 'Cleared for fresh start'
       WHERE status IN ('queued','running')`
    );

    await pool.query('TRUNCATE TABLE listing_selling_prices RESTART IDENTITY');
    await pool.query('TRUNCATE TABLE price_scrape_job_logs RESTART IDENTITY CASCADE');
    await pool.query('TRUNCATE TABLE price_scrape_jobs RESTART IDENTITY CASCADE');
    try {
      await pool.query('TRUNCATE TABLE price_sync_state');
    } catch (_) {
      /* may not exist on office DB */
    }

    const after = await pool.query(`
      SELECT
        (SELECT COUNT(*)::int FROM listing_selling_prices) AS prices,
        (SELECT COUNT(*)::int FROM price_scrape_jobs) AS jobs,
        (SELECT COUNT(*)::int FROM price_scrape_job_logs) AS logs
    `);
    console.log(label, 'after', after.rows[0]);
    console.log(label, 'CLEARED_OK');
  } finally {
    await pool.end();
  }
}

(async () => {
  const office = process.env.DATABASE_URL;
  const neon = process.env.PRICE_DATABASE_URL || process.env.NEON_DATABASE_URL;

  await clearPool('NEON', neon, { ssl: { rejectUnauthorized: false } });
  await clearPool('OFFICE', office);

  // Also wipe local download leftovers if present
  const fs = require('fs');
  const path = require('path');
  const tmp = path.join(__dirname, '..', 'tmp');
  if (fs.existsSync(tmp)) {
    for (const name of fs.readdirSync(tmp)) {
      if (/detail-fail|offer-queue|\.jpg|\.json/i.test(name)) {
        try {
          fs.unlinkSync(path.join(tmp, name));
        } catch (_) {
          /* ignore */
        }
      }
    }
    console.log('TMP_CLEANED');
  }
  console.log('DONE');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
