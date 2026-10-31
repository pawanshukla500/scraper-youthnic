'use strict';
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const config = require('../src/config');
const db = require('../src/db');
const { launchBrowser, restoreSession } = require('../src/scraper/browser');

(async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  const sess = await db.query('SELECT * FROM seller_sessions WHERE seller_email = $1', [config.flipkartEmail]);
  if (sess.rows[0]) await restoreSession(page, sess.rows[0]);

  await page.goto(config.offersListUrl, { waitUntil: 'domcontentloaded', timeout: 90_000 });
  await new Promise((r) => setTimeout(r, 3000));

  const result = await page.evaluate(async () => {
    const sellerId = '97e6f830d7264e18';
    const all = [];
    const pages = [];
    for (let pageNo = 1; pageNo <= 20; pageNo++) {
      const offset = (pageNo - 1) * 20;
      const url =
        `/napi/fkpromo/get-fk-promotions?pageNo=${pageNo}&offset=${offset}` +
        `&sellerId=${sellerId}&excludePrebookOffers=false&viewType=OPTED_IN` +
        `&offerChannelType=ALL&uiBusinessUnit=FLIPKART`;
      const res = await fetch(url, { credentials: 'include' });
      const json = await res.json();
      const list = json?.result?.promotionDataList || json?.result?.promotions || [];
      pages.push({ pageNo, offset, status: res.status, count: list.length, keys: Object.keys(json?.result || {}) });
      if (!list.length) break;
      for (const item of list) all.push(item);
      if (list.length < 20) break;
    }
    const sample = all[0] || null;
    return {
      total: all.length,
      pages,
      sampleKeys: sample ? Object.keys(sample) : [],
      sample: sample
        ? {
            offerId: sample.offerId || sample.promoId || sample.id,
            title: sample.title || sample.offerTitle || sample.name,
            status: sample.status || sample.offerStatus || sample.state,
            discountType: sample.discountType,
            startDate: sample.startDate,
            endDate: sample.endDate,
            burnShare: sample.burnShare,
          }
        : null,
      ids: all.slice(0, 5).map((x) => x.offerId || x.promoId || x.id),
    };
  });

  console.log(JSON.stringify(result, null, 2));
  await browser.close();
  await db.pool.end();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
