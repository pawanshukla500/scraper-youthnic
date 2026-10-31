'use strict';
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const config = require('../src/config');
const db = require('../src/db');
const { launchBrowser, restoreSession } = require('../src/scraper/browser');
const { scrapeOfferDetails } = require('../src/scraper/offer-details');

(async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  await page.setViewport({ width: 1366, height: 900 });
  const sess = await db.query('SELECT * FROM seller_sessions WHERE seller_email = $1', [config.flipkartEmail]);
  if (sess.rows[0]) await restoreSession(page, sess.rows[0]);

  const result = await scrapeOfferDetails(page, {
    rowIndex: 0,
    offerId: 'nb:mp:01584b3328',
  });
  console.log('OK', { offerId: result.offerId, listings: result.listings.length, bytes: result.csvBytes });
  console.log('sample', result.listings[0]);

  await browser.close();
  await db.pool.end();
})().catch((e) => {
  console.error('FAIL', e);
  process.exit(1);
});
