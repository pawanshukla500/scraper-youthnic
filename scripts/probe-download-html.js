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

  const dashed = 'nb-mp-01584b3328';
  let url = config.offersListUrl.replace(/&offerId=[^&]*/g, '').replace(/&detailsView=[^&]*/g, '');
  url += `&offerId=${dashed}&detailsView=gridView`;
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 90_000 });
  await new Promise((r) => setTimeout(r, 4000));

  const html = await page.evaluate(() => {
    const nodes = Array.from(document.querySelectorAll('*')).filter((el) =>
      /download\s*opted\s*in\s*listings/i.test((el.innerText || '').replace(/\s+/g, ' '))
    );
    const el = nodes.sort((a, b) => a.innerText.length - b.innerText.length)[0];
    if (!el) return null;
    return {
      tag: el.tagName,
      className: el.className,
      testId: el.getAttribute('data-testid'),
      role: el.getAttribute('role'),
      html: el.outerHTML.slice(0, 800),
      parent: el.parentElement?.outerHTML?.slice(0, 800),
    };
  });
  console.log(JSON.stringify(html, null, 2));
  await browser.close();
  await db.pool.end();
})();
