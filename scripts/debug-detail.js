'use strict';

/**
 * One-shot: open first offer details and dump visible controls + URL + snippet.
 * Usage: node scripts/debug-detail.js
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });

const path = require('path');
const fs = require('fs');
const config = require('../src/config');
const db = require('../src/db');
const { launchBrowser, restoreSession } = require('../src/scraper/browser');
const { collectOfferRows, ensureOfferButtonVisible } = require('../src/scraper/offers-list');
const { loginToDashboard, waitForDashboard, requestOtpIfNeeded } = require('../src/scraper/login');

async function main() {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  await page.setViewport({ width: 1366, height: 900 });
  await page.setUserAgent(
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
  );

  const sess = await db.query('SELECT * FROM seller_sessions WHERE seller_email = $1', [
    config.flipkartEmail,
  ]);
  if (sess.rows[0]) {
    await restoreSession(page, sess.rows[0]);
  }

  const state = await waitForDashboard(page, { timeoutMs: 15_000 }).catch(() => null);
  if (state !== 'LOGGED_IN') {
    console.log('Need login / OTP — open dashboard and ensure session first');
  }

  await page.goto(config.offersListUrl, { waitUntil: 'domcontentloaded', timeout: 90_000 });
  const offers = await collectOfferRows(page);
  console.log('offers', offers.length, offers[0]);

  const offer = offers[0];
  const sel = await ensureOfferButtonVisible(page, offer.rowIndex);
  console.log('clicking', sel, 'url before', page.url());
  await page.click(sel);
  await new Promise((r) => setTimeout(r, 5000));

  const dump = await page.evaluate(() => {
    const texts = Array.from(document.querySelectorAll('button, a, [role="button"], span, div'))
      .map((el) => ({
        tag: el.tagName,
        testId: el.getAttribute('data-testid'),
        role: el.getAttribute('role'),
        aria: el.getAttribute('aria-label'),
        title: el.getAttribute('title'),
        text: (el.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 120),
      }))
      .filter((x) => x.text || x.aria || x.title || (x.testId && /down|csv|opt|list/i.test(x.testId)))
      .filter((x) => x.text.length < 100)
      .slice(0, 80);

    const downloadish = texts.filter(
      (x) =>
        /download|csv|export|opted|listing/i.test(
          `${x.text} ${x.aria || ''} ${x.title || ''} ${x.testId || ''}`
        )
    );

    return {
      url: location.href,
      title: document.title,
      snippet: (document.body?.innerText || '').slice(0, 1500),
      downloadish,
      sampleButtons: texts.filter((x) => x.tag === 'BUTTON' || x.role === 'button').slice(0, 40),
    };
  });

  const out = path.join(__dirname, '..', 'tmp', 'detail-debug.json');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(dump, null, 2));
  await page.screenshot({ path: path.join(__dirname, '..', 'tmp', 'detail-debug.jpg'), fullPage: false });
  console.log(JSON.stringify(dump, null, 2));
  console.log('wrote', out);

  await browser.close();
  await db.pool.end();
}

main().catch(async (e) => {
  console.error(e);
  process.exit(1);
});
