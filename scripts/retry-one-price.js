'use strict';
/** Retry one failed listing and print result */
const path = require('path');
const fs = require('fs');
const { Pool } = require('pg');
const {
  PriceBrowserSession,
  fetchSellingPrice,
  sleep,
} = require('../src/scraper/selling-price');

const listingId = process.argv[2] || 'LSTAZTH5Y3FVYYTFAZGCSTF3R';

(async () => {
  const m = fs.readFileSync(path.join(__dirname, '../.env'), 'utf8').match(/^DATABASE_URL=(.+)$/m);
  const pool = new Pool({ connectionString: m[1].trim() });
  const { rows } = await pool.query(
    `SELECT listing_id, fsn FROM unique_listings WHERE listing_id = $1`,
    [listingId]
  );
  if (!rows[0]) {
    console.error('listing not found');
    process.exit(1);
  }
  const row = rows[0];
  const session = new PriceBrowserSession();
  await session.start(1);
  let result = await fetchSellingPrice(row.fsn, row.listing_id, session);
  console.log('attempt1', JSON.stringify(result));
  if (!result.ok) {
    await session.restart('manual_retry');
    await sleep(1000);
    result = await fetchSellingPrice(row.fsn, row.listing_id, session);
    console.log('attempt2', JSON.stringify(result));
  }
  if (result.ok) {
    const scrapeDate = new Date().toISOString().slice(0, 10);
    await pool.query(
      `INSERT INTO listing_selling_prices
         (listing_id, price_date, selling_price, status, error_message, scraped_at)
       VALUES ($1,$2,$3,'ok',NULL,now())
       ON CONFLICT (listing_id, price_date) DO UPDATE SET
         selling_price = EXCLUDED.selling_price,
         status = 'ok',
         error_message = NULL,
         scraped_at = now()`,
      [row.listing_id, scrapeDate, result.price]
    );
    console.log('SAVED', row.listing_id, result.price);
  }
  await session.close();
  await pool.end();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
