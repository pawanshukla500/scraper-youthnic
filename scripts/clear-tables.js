'use strict';

require('dotenv').config();
const { Client } = require('pg');

(async () => {
  const c = new Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();

  await c.query(`
    TRUNCATE
      listing_first_seen,
      sku_eligibility_daily,
      offer_listings,
      offers,
      scrape_job_logs,
      scrape_jobs,
      seller_sessions
    RESTART IDENTITY CASCADE
  `);

  console.log('All scrape data cleared (users kept)');
  await c.end();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
