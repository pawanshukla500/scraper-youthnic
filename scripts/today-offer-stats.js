'use strict';
require('dotenv').config();
const offerDb = require('../src/db/offerDb');

(async () => {
  const jobs = await offerDb.query(
    `SELECT id, status, total_offers, processed,
            COALESCE(jsonb_array_length(failed_offers), 0) AS failed_n,
            triggered_by, started_at, finished_at,
            LEFT(COALESCE(error_message, ''), 120) AS err
     FROM scrape_jobs
     WHERE scrape_date = CURRENT_DATE
     ORDER BY id`
  );
  console.log('JOBS', JSON.stringify(jobs.rows, null, 2));
  const cnt = await offerDb.query(
    `SELECT COUNT(DISTINCT offer_id)::int AS offers,
            COUNT(*)::int AS listings
     FROM offer_listings
     WHERE scrape_date = CURRENT_DATE`
  );
  console.log('TODAY', cnt.rows[0]);
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
