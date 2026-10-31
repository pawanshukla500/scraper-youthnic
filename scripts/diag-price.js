'use strict';
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

const root = '/opt/flipkart-scraper';
const env = fs.readFileSync(path.join(root, '.env'), 'utf8');
const m = env.match(/^DATABASE_URL=(.+)$/m);
if (!m) throw new Error('no DATABASE_URL');

(async () => {
  const p = new Pool({ connectionString: m[1].trim() });
  const jobs = await p.query(
    `SELECT id, status, processed, total, ok_count, fail_count, scrape_date, started_at, finished_at
     FROM price_scrape_jobs ORDER BY id DESC LIMIT 5`
  );
  console.log('JOBS', JSON.stringify(jobs.rows, null, 2));

  const today = await p.query(
    `SELECT status, COALESCE(error_message,'(null)') AS err, count(*)::int AS n
     FROM listing_selling_prices
     WHERE price_date = CURRENT_DATE
     GROUP BY 1, 2
     ORDER BY n DESC
     LIMIT 20`
  );
  console.log('TODAY_BREAKDOWN', JSON.stringify(today.rows, null, 2));

  const sample = await p.query(
    `SELECT listing_id, fsn FROM unique_listings ORDER BY listing_id LIMIT 3`
  );
  console.log('SAMPLE_LISTINGS', JSON.stringify(sample.rows, null, 2));

  const logs = await p.query(
    `SELECT level, message, created_at
     FROM price_scrape_job_logs
     WHERE job_id = (SELECT id FROM price_scrape_jobs ORDER BY id DESC LIMIT 1)
     ORDER BY id DESC LIMIT 30`
  );
  console.log('RECENT_LOGS', JSON.stringify(logs.rows, null, 2));
  await p.end();

  // Live fetch test
  const { CookieJar, warmSession, fetchSellingPrice, buildProductUrl } = require(path.join(
    root,
    'src/scraper/selling-price'
  ));
  const jar = new CookieJar();
  const warm = await warmSession(jar);
  console.log('WARM_STATUS', warm, 'cookies', jar.map.size);
  for (const row of sample.rows) {
    const url = buildProductUrl(row.fsn, row.listing_id);
    console.log('URL', url);
    const result = await fetchSellingPrice(row.fsn, row.listing_id, jar, {
      timeoutMs: 30000,
      maxRetries: 2,
    });
    console.log('FETCH', row.listing_id, JSON.stringify(result));
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
