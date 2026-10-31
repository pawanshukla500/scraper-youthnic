'use strict';
const path = require('path');
const fs = require('fs');
const puppeteer = require('puppeteer');
const { buildProductUrl } = require('../src/scraper/selling-price');

(async () => {
  const browser = await puppeteer.launch({
    headless: 'new',
    executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/bin/chromium-browser',
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--single-process',
      '--no-zygote',
    ],
  });
  const page = await browser.newPage();
  await page.setUserAgent(
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
  );
  const url = buildProductUrl('ETHG62WKQNHGYAVT', 'LSTETHG62WKQNHGYAVTZQX3RA');
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await new Promise((r) => setTimeout(r, 1500));
  const body = await page.content();

  let i = 0;
  let n = 0;
  while ((i = body.indexOf('"price":', i)) >= 0 && n < 12) {
    console.log('P' + n, body.slice(i, i + 100).replace(/\s+/g, ' '));
    i += 1;
    n += 1;
  }

  const dom = await page.evaluate(() => {
    const candidates = [];
    const nodes = document.querySelectorAll('div, span');
    for (const el of nodes) {
      const t = (el.textContent || '').trim();
      if (!/^₹[\d,]+$/.test(t)) continue;
      const cls = String(el.className || '');
      candidates.push({ t, cls: cls.slice(0, 60), tag: el.tagName });
      if (candidates.length >= 15) break;
    }
    // Prefer common Flipkart price class patterns
    const byClass = [];
    for (const el of nodes) {
      const cls = String(el.className || '');
      if (!/Nx9bqj|_30jeq3|hl05eU|CxhGGd/.test(cls)) continue;
      const t = (el.textContent || '').trim();
      if (/₹/.test(t)) byClass.push({ t: t.slice(0, 40), cls: cls.slice(0, 60) });
    }
    return { candidates, byClass: byClass.slice(0, 10) };
  });
  console.log('DOM', JSON.stringify(dom, null, 2));
  await browser.close();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
