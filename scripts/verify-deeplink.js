'use strict';

require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const config = require('../src/config');
const db = require('../src/db');
const { launchBrowser, restoreSession } = require('../src/scraper/browser');
const { findDownloadButtonInfo, clickDownloadOptedIn, enableDownloads } = require('../src/scraper/offer-details');
const { parseOfferCsv } = require('../src/scraper/csv');
const fs = require('fs');

function detailUrl(offerId) {
  const dashed = String(offerId).replace(/:/g, '-');
  let url = config.offersListUrl
    .replace(/&offerId=[^&]*/g, '')
    .replace(/&detailsView=[^&]*/g, '');
  return `${url}&offerId=${encodeURIComponent(dashed)}&detailsView=gridView`;
}

(async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  await page.setViewport({ width: 1366, height: 900 });
  const sess = await db.query('SELECT * FROM seller_sessions WHERE seller_email = $1', [config.flipkartEmail]);
  if (sess.rows[0]) await restoreSession(page, sess.rows[0]);

  const url = detailUrl('nb:mp:01584b3328');
  console.log('goto', url);
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 90_000 });
  await new Promise((r) => setTimeout(r, 4000));

  const info = await findDownloadButtonInfo(page);
  console.log('download btn', info);
  console.log('url', page.url());
  console.log('snippet', await page.evaluate(() => (document.body.innerText || '').slice(0, 800)));

  if (info) {
    await enableDownloads(page);
    const before = new Set(fs.existsSync(config.downloadDir) ? fs.readdirSync(config.downloadDir) : []);
    await clickDownloadOptedIn(page);
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 500));
      const files = fs.existsSync(config.downloadDir) ? fs.readdirSync(config.downloadDir) : [];
      const fresh = files.filter((f) => !before.has(f) && !f.endsWith('.crdownload'));
      if (fresh.length) {
        const full = require('path').join(config.downloadDir, fresh[0]);
        const text = fs.readFileSync(full, 'utf8');
        console.log('got file', fresh[0], 'bytes', text.length, 'rows', parseOfferCsv(text).length);
        break;
      }
    }
  }

  await browser.close();
  await db.pool.end();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
