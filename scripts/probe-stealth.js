'use strict';
/**
 * Local stealth probe — verifies that puppeteer-extra + stealth plugin reach the
 * real Amazon reviews page (not the "Sign in or create account" wall).
 * Run via `node scripts/probe-stealth.js`. Requires `npm install puppeteer-extra
 * puppeteer-extra-plugin-stealth` first (already done).
 */
const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
puppeteer.use(StealthPlugin());

(async () => {
  const browser = await puppeteer.launch({
    headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-blink-features=AutomationControlled'],
  });
  try {
    const page = await browser.newPage();
    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36');
    await page.setExtraHTTPHeaders({ 'accept-language': 'en-IN,en;q=0.9' });
    await page.setViewport({ width: 1366, height: 900 });
    const url = 'https://www.amazon.in/portal/customer-reviews/B0F948JZ5D/?ref=cm_cr_dp_d_show_all_top?reviewerType=all_reviews&pageNumber=1';
    const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await new Promise(r => setTimeout(r, 2500));
    for (let i = 0; i < 6; i++) { await page.evaluate(() => window.scrollBy(0, 700)); await new Promise(r => setTimeout(r, 200)); }
    await new Promise(r => setTimeout(r, 1500));
    const probe = await page.evaluate(() => {
      const allText = (root) => (root?.textContent || '').replace(/\s+/g, ' ').trim();
      const bodyText = document.body?.innerText || '';
      return {
        finalUrl: location.href,
        title: document.title,
        productTitle: document.querySelector('[data-hook="product-link"]')?.textContent.trim() || null,
        brand: document.querySelector('#bylineInfo')?.textContent.trim() || null,
        avgRating: document.querySelector('[data-hook="rating-out-of-text"]')?.textContent.trim() || null,
        totalRatings: document.querySelector('[data-hook="total-review-count"]')?.textContent.trim() || null,
        histogram: [...document.querySelectorAll('[data-hook="cr-filter-info"] a')].slice(0, 5).map(a => a.textContent.trim().replace(/\s+/g, ' ')),
        reviewCount: document.querySelectorAll('[data-hook="review"]').length,
        firstReview: (() => {
          const r = document.querySelector('[data-hook="review"]');
          if (!r) return null;
          return {
            rating: r.querySelector('[data-hook="review-star-rating"]')?.textContent.trim() || null,
            title: r.querySelector('[data-hook="review-title"]')?.textContent.trim().replace(/^[\d.]+\s*out of\s*5\s*stars?/i, '').trim() || null,
            author: r.querySelector('.a-profile-name')?.textContent.trim() || null,
            date: r.querySelector('[data-hook="review-date"]')?.textContent.trim() || null,
            bodyPreview: r.querySelector('[data-hook="review-body"]')?.textContent.trim().slice(0, 120) || null,
            verified: r.querySelector('[data-hook="avp-badge"]') ? true : false,
          };
        })(),
        webdriver: navigator.webDriver,
        ua: navigator.userAgent,
        bodyStart: bodyText.slice(0, 200),
      };
    });
    console.log('STATUS:', resp ? resp.status() : 'no-resp');
    console.log(JSON.stringify(probe, null, 2));
  } catch (err) {
    console.error('FATAL', err.stack || err);
  } finally {
    await browser.close().catch(() => {});
  }
})();
