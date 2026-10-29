const { Pool } = require('pg');
const pool = new Pool({
  connectionString: 'postgresql://pawanshukla:Xchange4SQL%24@200.141.1.119:5433/scapingtoo'
});

async function main() {
  console.log('--- Applying Schema Updates & Optimizations ---');

  // 1. Update check constraints to allow both 'queued' AND 'pending'
  try {
    console.log('1. Updating price_scrape_jobs status check constraint...');
    await pool.query(`
      ALTER TABLE price_scrape_jobs DROP CONSTRAINT IF EXISTS price_scrape_jobs_status_check;
      ALTER TABLE price_scrape_jobs ADD CONSTRAINT price_scrape_jobs_status_check
        CHECK (status IN ('queued','pending','running','awaiting_otp','success','partial','failed','cancelled'));
    `);
    console.log('   [+] price_scrape_jobs_status_check updated successfully.');
  } catch (err) {
    console.error('   [-] Error updating price_scrape_jobs_status_check:', err.message);
  }

  try {
    console.log('2. Updating scrape_jobs status check constraint...');
    await pool.query(`
      ALTER TABLE scrape_jobs DROP CONSTRAINT IF EXISTS scrape_jobs_status_check;
      ALTER TABLE scrape_jobs ADD CONSTRAINT scrape_jobs_status_check
        CHECK (status IN ('queued','pending','running','awaiting_otp','awaiting_captcha','success','completed','partial','failed','cancelling','cancelled'));
    `);
    console.log('   [+] scrape_jobs_status_check updated successfully.');
  } catch (err) {
    console.error('   [-] Error updating scrape_jobs_status_check:', err.message);
  }

  try {
    console.log('3. Updating recall_scrape_jobs status check constraint...');
    await pool.query(`
      ALTER TABLE recall_scrape_jobs DROP CONSTRAINT IF EXISTS recall_scrape_jobs_status_check;
      ALTER TABLE recall_scrape_jobs ADD CONSTRAINT recall_scrape_jobs_status_check
        CHECK (status IN ('queued','pending','running','awaiting_otp','success','partial','failed','cancelled'));
    `);
    console.log('   [+] recall_scrape_jobs_status_check updated successfully.');
  } catch (err) {
    console.error('   [-] Error updating recall_scrape_jobs_status_check:', err.message);
  }

  // 2. Add performance indexes
  const indexSqls = [
    { name: 'idx_scrape_jobs_status_id', sql: 'CREATE INDEX IF NOT EXISTS idx_scrape_jobs_status_id ON scrape_jobs(status, id)' },
    { name: 'idx_price_jobs_status_id', sql: 'CREATE INDEX IF NOT EXISTS idx_price_jobs_status_id ON price_scrape_jobs(status, id)' },
    { name: 'idx_recall_jobs_status_id', sql: 'CREATE INDEX IF NOT EXISTS idx_recall_jobs_status_id ON recall_scrape_jobs(status, id)' },
    { name: 'idx_scrape_jobs_date_id', sql: 'CREATE INDEX IF NOT EXISTS idx_scrape_jobs_date_id ON scrape_jobs(scrape_date DESC, id DESC)' },
    { name: 'idx_price_jobs_date_id', sql: 'CREATE INDEX IF NOT EXISTS idx_price_jobs_date_id ON price_scrape_jobs(scrape_date DESC, id DESC)' },
    { name: 'idx_recall_jobs_date_id', sql: 'CREATE INDEX IF NOT EXISTS idx_recall_jobs_date_id ON recall_scrape_jobs(scrape_date DESC, id DESC)' },
    { name: 'idx_recall_detail_fsn', sql: 'CREATE INDEX IF NOT EXISTS idx_recall_detail_fsn ON flipkart_recall_detail_rows(fsn)' },
    { name: 'idx_recall_detail_listing', sql: 'CREATE INDEX IF NOT EXISTS idx_recall_detail_listing ON flipkart_recall_detail_rows(listing_id)' },
    { name: 'idx_recall_detail_wh', sql: 'CREATE INDEX IF NOT EXISTS idx_recall_detail_wh ON flipkart_recall_detail_rows(warehouse_id)' }
  ];

  for (const idx of indexSqls) {
    try {
      console.log(`4. Creating index ${idx.name}...`);
      await pool.query(idx.sql);
      console.log(`   [+] Created ${idx.name}`);
    } catch (err) {
      console.error(`   [-] Failed creating ${idx.name}:`, err.message);
    }
  }

  console.log('--- Schema Updates & Optimizations Complete ---');
  await pool.end();
}

main();
