'use strict';
const fs = require('fs');
const { Pool } = require('pg');
const m = fs.readFileSync('/opt/flipkart-scraper/.env', 'utf8').match(/^DATABASE_URL=(.+)$/m);
const p = new Pool({ connectionString: m[1].trim() });

(async () => {
  // Stop any running price job first
  const stopped = await p.query(
    `UPDATE price_scrape_jobs
     SET status = 'cancelled', finished_at = COALESCE(finished_at, now()),
         error_message = COALESCE(error_message, 'Cleared for fresh start')
     WHERE status IN ('queued','running')
     RETURNING id`
  );
  console.log('cancelled_jobs', stopped.rows);

  const before = await p.query(`
    SELECT
      (SELECT COUNT(*)::int FROM listing_selling_prices) AS prices,
      (SELECT COUNT(*)::int FROM price_scrape_jobs) AS jobs,
      (SELECT COUNT(*)::int FROM price_scrape_job_logs) AS logs
  `);
  console.log('before', before.rows[0]);

  await p.query('TRUNCATE TABLE listing_selling_prices RESTART IDENTITY');
  await p.query('TRUNCATE TABLE price_scrape_job_logs RESTART IDENTITY');
  await p.query('TRUNCATE TABLE price_scrape_jobs RESTART IDENTITY CASCADE');

  // CASCADE on jobs may already wipe logs; truncate prices for sure
  // Re-truncate logs in case CASCADE order differed
  try {
    await p.query('TRUNCATE TABLE price_scrape_job_logs RESTART IDENTITY');
  } catch (_) {}

  const after = await p.query(`
    SELECT
      (SELECT COUNT(*)::int FROM listing_selling_prices) AS prices,
      (SELECT COUNT(*)::int FROM price_scrape_jobs) AS jobs,
      (SELECT COUNT(*)::int FROM price_scrape_job_logs) AS logs
  `);
  console.log('after', after.rows[0]);
  console.log('CLEARED_OK');
  await p.end();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
