'use strict';
const { Pool } = require('pg');
const pool = new Pool({ connectionString: 'process.env.DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/flipkart_scraper'' });

async function test() {
  const query = `
    EXPLAIN ANALYZE
    SELECT listing_id, fsn, sku, mrp, selling_price, benchmark_price, scrape_date
    FROM offer_listings
    WHERE offer_id = 'nb:mp:061eed3223'
      AND scrape_date = (
        SELECT MAX(scrape_date) FROM offer_listings WHERE offer_id = 'nb:mp:061eed3223'
      )
    ORDER BY id
    LIMIT 5000;
  `;
  const res = await pool.query(query);
  console.log(res.rows.map(r => r['QUERY PLAN']).join('\n'));
  await pool.end();
}

test().catch(console.error);
