'use strict';
const { Pool } = require('pg');
const pool = new Pool({ connectionString: 'postgresql://pawanshukla:Xchange4SQL%24@200.141.1.119:5433/scapingtoo' });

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
