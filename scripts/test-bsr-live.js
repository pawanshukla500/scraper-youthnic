'use strict';
require('dotenv').config();
const { launchBrowser, closeBrowser } = require('../src/scraper/browser');
const { scrapeAsinDetails } = require('../src/scraper/amazon/pdp');

(async () => {
  const b = await launchBrowser();
  const p = await b.newPage();
  const d = await scrapeAsinDetails(p, 'B0FDW55HNT', {
    feedProductType: 'kurta',
    browseNode: '1968255031',
  });
  console.log({
    _bsr: d.attributes._bsr,
    _bsr_rank: d.attributes._bsr_rank,
    _bsr_category: d.attributes._bsr_category,
    _bsr_raw: d.attributes._bsr_raw,
  });
  await closeBrowser(b);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
