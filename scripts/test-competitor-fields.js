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
  const a = d.attributes;
  console.log({
    fit: a._fit_type,
    keyword: a._keyword,
    fabric: a.fabric_type,
    color: a.color_name,
    pattern: a.pattern_type,
    style: a.style_name,
    sleeve: a._sleeve_length,
    bottom: a._bottom_type,
    bottomDesc: (a._bottom_description || '').slice(0, 100),
    bsr: a._bsr,
    notes: (a._listing_improvement_notes || []).slice(0, 3),
  });
  await closeBrowser(b);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
