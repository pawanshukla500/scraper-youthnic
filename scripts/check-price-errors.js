'use strict';
const fs = require('fs');
const { Pool } = require('pg');
const env = fs.readFileSync('/opt/flipkart-scraper/.env', 'utf8');
const m = env.match(/^DATABASE_URL=(.+)$/m);
if (!m) throw new Error('no DATABASE_URL');
const url = m[1].trim();
(async () => {
  const p = new Pool({ connectionString: url });
  const r = await p.query(
    `SELECT COALESCE(error_message,'(null)') AS err, count(*)::int AS n
     FROM listing_selling_prices
     WHERE price_date = CURRENT_DATE AND status <> 'ok'
     GROUP BY 1 ORDER BY n DESC LIMIT 10`
  );
  console.log('errors', JSON.stringify(r.rows));
  const j = await p.query(
    `SELECT id, status, processed, total, ok_count, fail_count, finished_at
     FROM price_scrape_jobs ORDER BY id DESC LIMIT 3`
  );
  console.log('jobs', JSON.stringify(j.rows));
  // mark interrupted running jobs cancelled so UI is clean
  const u = await p.query(
    `UPDATE price_scrape_jobs
     SET status = 'cancelled', finished_at = COALESCE(finished_at, now())
     WHERE status = 'running'
     RETURNING id`
  );
  console.log('cancelled_running', u.rows);
  await p.end();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
