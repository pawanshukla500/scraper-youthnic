'use strict';
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const config = require('../src/config');
const db = require('../src/db');
const { launchBrowser, restoreSession } = require('../src/scraper/browser');

(async () => {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  await page.setViewport({ width: 1366, height: 900 });

  const apis = [];
  page.on('response', async (res) => {
    try {
      const url = res.url();
      if (!/promo|offer|fkpromo|opted/i.test(url)) return;
      if (/\.(js|css|png|woff)/i.test(url)) return;
      const ct = (res.headers()['content-type'] || '').toLowerCase();
      if (!ct.includes('json') && !ct.includes('text')) return;
      const text = await res.text();
      if (text.length < 50 || text.length > 2_000_000) return;
      apis.push({ url: url.slice(0, 180), status: res.status(), bytes: text.length, head: text.slice(0, 200) });
    } catch (_) {}
  });

  const sess = await db.query('SELECT * FROM seller_sessions WHERE seller_email = $1', [config.flipkartEmail]);
  if (sess.rows[0]) await restoreSession(page, sess.rows[0]);

  await page.goto(config.offersListUrl, { waitUntil: 'domcontentloaded', timeout: 90_000 });
  await new Promise((r) => setTimeout(r, 4000));

  const info = await page.evaluate(() => {
    const btns = Array.from(document.querySelectorAll('[data-testid^="offer-details-button-"]'));
    const indices = btns.map((b) => b.getAttribute('data-testid'));
    const card = btns[0];
    let scrollParent = null;
    let el = card;
    const parents = [];
    while (el && el !== document.body) {
      const st = getComputedStyle(el);
      const canScroll = el.scrollHeight > el.clientHeight + 20;
      parents.push({
        tag: el.tagName,
        className: String(el.className).slice(0, 80),
        testId: el.getAttribute('data-testid'),
        scrollH: el.scrollHeight,
        clientH: el.clientHeight,
        overflow: st.overflow + '/' + st.overflowY,
        canScroll,
      });
      if (!scrollParent && canScroll) scrollParent = parents[parents.length - 1];
      el = el.parentElement;
    }
    const bodyText = document.body.innerText || '';
    const counts = {
      allOffers: (bodyText.match(/All Offers\s*(\d+)/i) || [])[1],
      optedIn: (bodyText.match(/Opted-?in\s*(\d+)/i) || [])[1],
      ongoing: (bodyText.match(/Ongoing\s*(\d+)/i) || [])[1],
    };
    return {
      buttonCount: btns.length,
      indices,
      counts,
      scrollParent,
      parents: parents.slice(0, 12),
      winScroll: { y: window.scrollY, max: document.scrollingElement?.scrollHeight },
    };
  });

  console.log(JSON.stringify({ info, apis: apis.slice(0, 15) }, null, 2));
  await browser.close();
  await db.pool.end();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
