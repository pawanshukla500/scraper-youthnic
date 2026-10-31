'use strict';
require('dotenv').config();
const { launchBrowser, closeBrowser } = require('../src/scraper/browser');
const { scrapeTop50Asins } = require('../src/scraper/amazon/bestsellers');
const { scrapeAsinDetails } = require('../src/scraper/amazon/pdp');
const { uploadAsinImages } = require('../src/utils/firebaseStorage');

(async () => {
  const url =
    process.env.TEST_AMAZON_URL ||
    'https://www.amazon.in/gp/bestsellers/apparel/1968255031/ref=zg_bs_pg_1_apparel?ie=UTF8&pg=1';
  const browser = await launchBrowser();
  const page = await browser.newPage();
  console.log('Fetching bestsellers…');
  const top = await scrapeTop50Asins(page, url);
  console.log('count', top.length);
  console.log('first3', top.slice(0, 3));
  if (!top.length) throw new Error('No ASINs found');

  const asin = top[0].asin;
  console.log('Scraping PDP', asin);
  const detail = await scrapeAsinDetails(page, asin, { feedProductType: 'kurta' });
  console.log({
    asin: detail.asin,
    brand: detail.brand_name,
    title: (detail.item_name || '').slice(0, 80),
    price: detail.standard_price,
    mrp: detail.maximum_retail_price,
    bullets: detail.bullet_points?.length,
    images: detail.image_urls?.length,
    color: detail.color_name,
    fabric: detail.fabric_type || detail.material_type,
  });

  if (detail.image_urls?.length) {
    console.log('Uploading 1 image to Firebase…');
    const up = await uploadAsinImages({
      asin,
      categoryId: 'womens-kurtas-kurtis',
      imageUrls: detail.image_urls.slice(0, 1),
    });
    console.log('uploaded', up);
  }

  await closeBrowser(browser);
  console.log('OK');
})().catch(async (e) => {
  console.error('FAIL', e);
  process.exit(1);
});
