'use strict';
const fs = require('fs');
const { Pool } = require('pg');
const m = fs.readFileSync('/opt/flipkart-scraper/.env', 'utf8').match(/^DATABASE_URL=(.+)$/m);
const p = new Pool({ connectionString: m[1].trim() });

(async () => {
  const jobs = await p.query(
    `SELECT id, status, processed, total, ok_count, fail_count, scrape_date
     FROM price_scrape_jobs ORDER BY id DESC LIMIT 5`
  );
  const today = await p.query(
    `SELECT status, COALESCE(error_message,'x') AS err, count(*)::int AS n
     FROM listing_selling_prices WHERE price_date = CURRENT_DATE
     GROUP BY 1,2 ORDER BY n DESC LIMIT 20`
  );
  const logs = await p.query(
    `SELECT message FROM price_scrape_job_logs
     WHERE job_id = (SELECT max(id) FROM price_scrape_jobs)
     ORDER BY id DESC LIMIT 20`
  );
  const ok = await p.query(
    `SELECT count(*)::int AS ok FROM listing_selling_prices
     WHERE price_date = CURRENT_DATE AND status = 'ok' AND selling_price IS NOT NULL`
  );
  console.log(JSON.stringify({ jobs: jobs.rows, today: today.rows, ok: ok.rows[0], logs: logs.rows }, null, 2));
  await p.end();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
