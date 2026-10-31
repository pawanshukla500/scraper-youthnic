'use strict';

/**
 * Clear scrape data (keeps users + seller session so you stay logged in).
 * Usage: node scripts/clear-scrape-data.js
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const { Client } = require('pg');

(async () => {
  const c = new Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  const db = (await c.query('SELECT current_database() AS db')).rows[0].db;
  console.log('Clearing scrape data in:', db);

  await c.query('BEGIN');
  try {
    await c.query('TRUNCATE scrape_job_logs RESTART IDENTITY CASCADE');
    await c.query('TRUNCATE offer_listings RESTART IDENTITY CASCADE');
    await c.query('TRUNCATE sku_eligibility_daily RESTART IDENTITY CASCADE');
    await c.query('TRUNCATE listing_first_seen RESTART IDENTITY CASCADE');
    await c.query('TRUNCATE offers CASCADE');
    await c.query('TRUNCATE scrape_jobs RESTART IDENTITY CASCADE');
    await c.query('TRUNCATE price_scrape_job_logs RESTART IDENTITY CASCADE').catch(() => null);
    await c.query('TRUNCATE listing_selling_prices RESTART IDENTITY CASCADE').catch(() => null);
    await c.query('TRUNCATE unique_listings CASCADE').catch(() => null);
    await c.query('TRUNCATE price_scrape_jobs RESTART IDENTITY CASCADE').catch(() => null);
    await c.query('TRUNCATE alert_log RESTART IDENTITY CASCADE').catch(() => null);
    await c.query('COMMIT');
  } catch (err) {
    await c.query('ROLLBACK');
    throw err;
  }

  const counts = await c.query(`
    SELECT
      (SELECT COUNT(*)::int FROM scrape_jobs) AS jobs,
      (SELECT COUNT(*)::int FROM offers) AS offers,
      (SELECT COUNT(*)::int FROM offer_listings) AS listings,
      (SELECT COUNT(*)::int FROM users) AS users,
      (SELECT COUNT(*)::int FROM seller_sessions) AS sessions
  `);
  console.log('After clear:', counts.rows[0]);
  await c.end();
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
