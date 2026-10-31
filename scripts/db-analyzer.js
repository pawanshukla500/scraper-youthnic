'use strict';

const { Pool } = require('pg');

const connStr = process.env.DATABASE_URL || 'process.env.DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/flipkart_scraper'';
const pool = new Pool({
  connectionString: connStr,
  connectionTimeoutMillis: 10000,
});

async function analyze() {
  console.log('====================================================');
  console.log('      AGENCY DATABASE OPTIMIZER — AUDIT SUITE       ');
  console.log('====================================================\n');

  // 1. Table sizes and row counts
  console.log('[*] 1. Auditing Table Row Counts and Disk Sizes...');
  const tablesRes = await pool.query(`
    SELECT
      relname AS table_name,
      n_live_tup AS estimated_rows,
      pg_size_pretty(pg_total_relation_size(relid)) AS total_size,
      pg_size_pretty(pg_relation_size(relid)) AS table_size,
      pg_size_pretty(pg_indexes_size(relid)) AS index_size
    FROM pg_stat_user_tables
    ORDER BY pg_total_relation_size(relid) DESC
    LIMIT 15;
  `);
  console.table(tablesRes.rows);

  // 2. Unindexed Foreign Keys Check
  console.log('\n[*] 2. Checking for Unindexed Foreign Keys...');
  const unindexedFkRes = await pool.query(`
    SELECT
      c.conrelid::regclass AS table_name,
      c.conname AS foreign_key_name,
      pg_get_constraintdef(c.oid) AS fk_definition
    FROM pg_constraint c
    WHERE c.contype = 'f'
      AND NOT EXISTS (
        SELECT 1
        FROM pg_index i
        WHERE i.indrelid = c.conrelid
          AND (i.indkey[0] = c.conkey[1] OR i.indkey::int2[] @> c.conkey::int2[])
      )
    ORDER BY table_name;
  `);
  if (unindexedFkRes.rows.length === 0) {
    console.log('  [+] All foreign keys are indexed!');
  } else {
    console.log(`  [!] Found ${unindexedFkRes.rows.length} unindexed foreign keys:`);
    console.table(unindexedFkRes.rows);
  }

  // 3. Existing Indexes on Primary Scraper Tables
  console.log('\n[*] 3. Auditing Existing Indexes on Core Scraper Tables...');
  const idxRes = await pool.query(`
    SELECT
      tablename,
      indexname,
      indexdef
    FROM pg_indexes
    WHERE tablename IN (
      'scrape_jobs', 'price_scrape_jobs', 'recall_scrape_jobs',
      'offer_listings', 'listing_selling_prices', 'unique_listings',
      'flipkart_recall_candidates', 'flipkart_recall_detail'
    )
    ORDER BY tablename, indexname;
  `);
  console.table(idxRes.rows.map(r => ({ table: r.tablename, index: r.indexname })));

  // 4. EXPLAIN ANALYZE on Critical Production Queries
  console.log('\n[*] 4. Running EXPLAIN ANALYZE on High-Frequency Queries...\n');

  // Query A: Price Scrape Queue Worker Stealing (Atomic Skip Locked)
  console.log('--- Query A: Atomic Queue Claim (price_scrape_jobs SKIP LOCKED) ---');
  const qAPlan = await pool.query(`
    EXPLAIN ANALYZE
    SELECT id FROM price_scrape_jobs 
    WHERE status IN ('queued', 'pending') 
    ORDER BY id ASC 
    LIMIT 1 
    FOR UPDATE SKIP LOCKED;
  `);
  console.log(qAPlan.rows.map(r => r['QUERY PLAN']).join('\n'));

  // Query B: Offer Listings Count by Offer
  console.log('\n--- Query B: Active Offers with Listing Count ---');
  const qBPlan = await pool.query(`
    EXPLAIN ANALYZE
    SELECT o.offer_id, o.title, COUNT(l.id) AS listing_count
    FROM offers o
    LEFT JOIN offer_listings l ON l.offer_id = o.offer_id
    GROUP BY o.offer_id, o.title
    ORDER BY listing_count DESC
    LIMIT 20;
  `);
  console.log(qBPlan.rows.map(r => r['QUERY PLAN']).join('\n'));

  // Query C: Price Scraping Latest Date Lookup
  console.log('\n--- Query C: Latest Prices for Unique Listings ---');
  const qCPlan = await pool.query(`
    EXPLAIN ANALYZE
    SELECT u.fsn, u.listing_id, p.selling_price, p.status, p.scraped_at
    FROM unique_listings u
    LEFT JOIN listing_selling_prices p 
      ON p.listing_id = u.listing_id AND p.price_date = CURRENT_DATE
    LIMIT 50;
  `);
  console.log(qCPlan.rows.map(r => r['QUERY PLAN']).join('\n'));

  await pool.end();
  console.log('\n[*] Database audit complete.');
}

analyze().catch(err => {
  console.error('[DB AUDIT ERROR]', err);
  process.exit(1);
});
