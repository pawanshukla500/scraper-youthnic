'use strict';
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const config = require('../src/config');
const db = require('../src/db');
const { launchBrowser, restoreSession } = require('../src/scraper/browser');
const { collectOfferRows } = require('../src/scraper/offers-list');

(async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  await page.setViewport({ width: 1366, height: 900 });
  const sess = await db.query('SELECT * FROM seller_sessions WHERE seller_email = $1', [config.flipkartEmail]);
  if (sess.rows[0]) await restoreSession(page, sess.rows[0]);

  const offers = await collectOfferRows(page);
  console.log('TOTAL', offers.length);
  console.log('first', offers[0]?.offerId, offers[0]?.title, offers[0]?.status);
  console.log('last', offers[offers.length - 1]?.offerId, offers[offers.length - 1]?.title);

  await browser.close();
  await db.pool.end();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
