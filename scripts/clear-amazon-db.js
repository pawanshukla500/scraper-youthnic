'use strict';
require('dotenv').config();
const amazonDb = require('../src/db/amazonDb');

(async () => {
  if (!amazonDb.enabled) throw new Error('AMAZON_DATABASE_URL missing');
  await amazonDb.clearScrapeData();
  const { rows } = await amazonDb.query(`
    SELECT
      (SELECT COUNT(*)::int FROM amazon_products) AS products,
      (SELECT COUNT(*)::int FROM amazon_top50_ranks) AS ranks,
      (SELECT COUNT(*)::int FROM amazon_product_daily) AS daily,
      (SELECT COUNT(*)::int FROM amazon_scrape_jobs) AS jobs,
      (SELECT COUNT(*)::int FROM amazon_daily_analysis) AS analysis,
      (SELECT COUNT(*)::int FROM amazon_categories) AS categories
  `);
  console.log('Prisma Amazon DB cleared:', rows[0]);
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
