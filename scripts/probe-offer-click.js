'use strict';

/**
 * Probe how Offer Details opens (click strategies + direct hash URLs).
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });

const path = require('path');
const fs = require('fs');
const config = require('../src/config');
const db = require('../src/db');
const { launchBrowser, restoreSession } = require('../src/scraper/browser');
const { collectOfferRows, ensureOfferButtonVisible } = require('../src/scraper/offers-list');

async function dump(page, label) {
  const info = await page.evaluate(() => ({
    url: location.href,
    snippet: (document.body?.innerText || '').slice(0, 600),
    hasDownload: /download\s*opted|download\s*listing/i.test(document.body?.innerText || ''),
    buttons: Array.from(document.querySelectorAll('[data-testid], button, a'))
      .map((el) => ({
        testId: el.getAttribute('data-testid'),
        href: el.getAttribute('href'),
        text: (el.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 60),
      }))
      .filter((x) => /offer|detail|download|promo/i.test(`${x.testId || ''} ${x.text} ${x.href || ''}`))
      .slice(0, 30),
  }));
  console.log('\n===', label, '===');
  console.log(JSON.stringify(info, null, 2));
  return info;
}

async function main() {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  await page.setViewport({ width: 1366, height: 900 });
  const sess = await db.query('SELECT * FROM seller_sessions WHERE seller_email = $1', [
    config.flipkartEmail,
  ]);
  if (sess.rows[0]) await restoreSession(page, sess.rows[0]);

  await page.goto(config.offersListUrl, { waitUntil: 'domcontentloaded', timeout: 90_000 });
  await new Promise((r) => setTimeout(r, 3000));
  const offers = await collectOfferRows(page);
  const offer = offers[0];
  console.log('offer', offer.offerId, 'row', offer.rowIndex);

  const sel = await ensureOfferButtonVisible(page, offer.rowIndex);

  // Inspect the button node
  const btnInfo = await page.$eval(sel, (el) => {
    const a = el.closest('a') || el.querySelector('a');
    return {
      tag: el.tagName,
      testId: el.getAttribute('data-testid'),
      role: el.getAttribute('role'),
      href: el.getAttribute('href') || a?.getAttribute('href'),
      onclick: !!el.onclick,
      text: (el.innerText || '').trim(),
      html: el.outerHTML.slice(0, 500),
      parentHtml: el.parentElement?.outerHTML?.slice(0, 400),
    };
  });
  console.log('button node', btnInfo);

  // Strategy A: puppeteer click
  await page.click(sel);
  await new Promise((r) => setTimeout(r, 4000));
  await dump(page, 'after puppeteer click');
  await page.screenshot({ path: path.join(__dirname, '..', 'tmp', 'probe-a.jpg'), type: 'jpeg', quality: 50 });

  // Back to list
  await page.goto(config.offersListUrl, { waitUntil: 'domcontentloaded', timeout: 90_000 });
  await new Promise((r) => setTimeout(r, 2500));
  await ensureOfferButtonVisible(page, offer.rowIndex);

  // Strategy B: evaluate click + mouse
  await page.$eval(sel, (el) => {
    el.scrollIntoView({ block: 'center' });
    el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    el.click();
  });
  await new Promise((r) => setTimeout(r, 4000));
  await dump(page, 'after evaluate click');

  // Strategy C: click by text Offer Details near offer id
  await page.goto(config.offersListUrl, { waitUntil: 'domcontentloaded', timeout: 90_000 });
  await new Promise((r) => setTimeout(r, 2500));
  const textClicked = await page.evaluate((oid) => {
    const cards = Array.from(document.querySelectorAll('body *')).filter((el) =>
      (el.innerText || '').includes(oid)
    );
    const card = cards.sort((a, b) => a.innerText.length - b.innerText.length)[0];
    if (!card) return null;
    const root = card.closest('div')?.parentElement || card;
    const btn = Array.from(root.querySelectorAll('button, a, [role="button"], span, div')).find((el) =>
      /offer\s*details/i.test((el.innerText || '').trim())
    );
    if (!btn) return 'no-btn';
    (btn.closest('button, a, [role="button"]') || btn).click();
    return (btn.innerText || '').trim();
  }, offer.offerId);
  console.log('text click result', textClicked);
  await new Promise((r) => setTimeout(r, 4000));
  await dump(page, 'after text Offer Details click');

  // Strategy D: try common detail hash URLs
  const idVariants = [
    offer.offerId,
    offer.offerId.replace(/:/g, '-'),
    encodeURIComponent(offer.offerId),
  ];
  const hashes = [];
  for (const id of idVariants) {
    hashes.push(
      `#dashboard/promo/fk/details?promoId=${id}`,
      `#dashboard/promo/fk/detailsV2?promoId=${id}`,
      `#dashboard/promo/fk/offerDetails?promoId=${id}`,
      `#dashboard/promo/fk/view?offerId=${id}`,
      `#dashboard/promo/fk/listV2/details?promoId=${id}`
    );
  }

  for (const hash of hashes.slice(0, 8)) {
    const url = `https://seller.flipkart.com/index.html${hash}`;
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await new Promise((r) => setTimeout(r, 3500));
    const info = await dump(page, `hash ${hash}`);
    if (info.hasDownload || /download/i.test(info.snippet)) {
      console.log('FOUND download via', hash);
      break;
    }
  }

  await browser.close();
  await db.pool.end();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
