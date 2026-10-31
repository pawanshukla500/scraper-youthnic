'use strict';
require('dotenv').config();
const { launchBrowser, closeBrowser } = require('../src/scraper/browser');
const { scrapeTop50Asins } = require('../src/scraper/amazon/bestsellers');

(async () => {
  const url =
    process.env.TEST_SAREE_URL ||
    'https://www.amazon.in/gp/bestsellers/apparel/1968256031/ref=zg_bs_nav_apparel_3_3723377031';
  const b = await launchBrowser();
  const p = await b.newPage();
  const rows = await scrapeTop50Asins(p, url);
  console.log('saree_count', rows.length);
  console.log('first', rows.slice(0, 3));
  console.log('last', rows.slice(-3));
  await closeBrowser(b);
  if (rows.length < 50) process.exit(2);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
