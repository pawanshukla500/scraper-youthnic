'use strict';
const fs = require('fs');
const { Pool } = require('pg');
const m = fs.readFileSync('/opt/flipkart-scraper/.env', 'utf8').match(/^DATABASE_URL=(.+)$/m);
const p = new Pool({ connectionString: m[1].trim() });

(async () => {
  const fails = await p.query(
    `SELECT listing_id, status, error_message, scraped_at
     FROM listing_selling_prices
     WHERE price_date = CURRENT_DATE AND status <> 'ok'
     ORDER BY scraped_at DESC NULLS LAST
     LIMIT 20`
  );
  console.log('RECENT_FAILS', JSON.stringify(fails.rows, null, 2));

  const job = await p.query(
    `SELECT id, status, processed, total, ok_count, fail_count
     FROM price_scrape_jobs ORDER BY id DESC LIMIT 1`
  );
  console.log('JOB', JSON.stringify(job.rows[0], null, 2));

  const logs = await p.query(
    `SELECT message FROM price_scrape_job_logs
     WHERE job_id = $1 AND (message ILIKE '%fail%' OR message ILIKE '%Progress%' OR message ILIKE '%retry%')
     ORDER BY id DESC LIMIT 30`,
    [job.rows[0].id]
  );
  console.log('LOGS', JSON.stringify(logs.rows, null, 2));

  // The one fail from job 6 if we can find by job_id
  const j6 = await p.query(
    `SELECT listing_id, status, error_message, scraped_at
     FROM listing_selling_prices
     WHERE job_id = $1 AND status <> 'ok'
     ORDER BY scraped_at DESC`,
    [job.rows[0].id]
  );
  console.log('JOB_FAILS', JSON.stringify(j6.rows, null, 2));
  await p.end();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
