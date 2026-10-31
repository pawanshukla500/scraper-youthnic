'use strict';
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const config = require('../src/config');
const db = require('../src/db');
const { launchBrowser, restoreSession } = require('../src/scraper/browser');
const fs = require('fs');
const path = require('path');

(async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  const hits = [];

  page.on('response', async (res) => {
    try {
      const url = res.url();
      if (!/get-fk-promotions/i.test(url)) return;
      const json = await res.json().catch(() => null);
      const list = json?.result?.promotionDataList || [];
      hits.push({
        url,
        status: res.status(),
        count: list.length,
        hasMore: json?.result?.hasMore,
        sample: list[0]
          ? {
              keys: Object.keys(list[0]),
              offerId: list[0].offerId,
              promotionId: list[0].promotionId,
              id: list[0].id,
              title: list[0].title || list[0].offerTitle || list[0].offerName,
              status: list[0].status || list[0].offerStatus,
              discountType: list[0].discountType,
              discountValue: list[0].discountValue,
              startDate: list[0].startDate,
              endDate: list[0].endDate,
              rawSnippet: JSON.stringify(list[0]).slice(0, 500),
            }
          : null,
      });
    } catch (_) {}
  });

  const sess = await db.query('SELECT * FROM seller_sessions WHERE seller_email = $1', [config.flipkartEmail]);
  if (sess.rows[0]) await restoreSession(page, sess.rows[0]);

  await page.goto(config.offersListUrl, { waitUntil: 'domcontentloaded', timeout: 90_000 });
  await new Promise((r) => setTimeout(r, 5000));

  // Scroll infinite box to trigger more pages
  for (let i = 0; i < 8; i++) {
    await page.evaluate(() => {
      const box = document.querySelector('[class*="infinite-scroll__ScrollBox"]');
      if (box) box.scrollTop = box.scrollHeight;
    });
    await new Promise((r) => setTimeout(r, 1200));
  }

  fs.mkdirSync(path.join(__dirname, '..', 'tmp'), { recursive: true });
  fs.writeFileSync(path.join(__dirname, '..', 'tmp', 'promo-api-hits.json'), JSON.stringify(hits, null, 2));
  console.log(JSON.stringify(hits, null, 2));

  await browser.close();
  await db.pool.end();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
