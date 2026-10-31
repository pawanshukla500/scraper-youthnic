'use strict';
/** Smoke-test Chromium price scrape on 5 listings */
const path = require('path');
const fs = require('fs');
const { Pool } = require('pg');
const {
  PriceBrowserSession,
  fetchSellingPrice,
  sleep,
} = require('../src/scraper/selling-price');

(async () => {
  const m = fs.readFileSync(path.join(__dirname, '../.env'), 'utf8').match(/^DATABASE_URL=(.+)$/m);
  const pool = new Pool({ connectionString: m[1].trim() });
  const { rows } = await pool.query(
    `SELECT listing_id, fsn FROM unique_listings ORDER BY listing_id LIMIT 5`
  );
  await pool.end();

  const session = new PriceBrowserSession();
  await session.start(1);
  for (const row of rows) {
    const r = await fetchSellingPrice(row.fsn, row.listing_id, session);
    console.log(row.listing_id, JSON.stringify(r));
    await sleep(800);
  }
  await session.close();
  console.log('SMOKE_OK');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
