'use strict';
const path = require('path');
const fs = require('fs');
const { Pool } = require('pg');
const puppeteer = require('puppeteer');
const { buildProductUrl } = require('../src/scraper/selling-price');

(async () => {
  const m = fs.readFileSync(path.join(__dirname, '../.env'), 'utf8').match(/^DATABASE_URL=(.+)$/m);
  const pool = new Pool({ connectionString: m[1].trim() });
  const { rows } = await pool.query(
    `SELECT listing_id, fsn FROM unique_listings WHERE listing_id LIKE 'LSTETHG%' LIMIT 1`
  );
  await pool.end();
  const row = rows[0];
  const browser = await puppeteer.launch({
    headless: 'new',
    executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/bin/chromium-browser',
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--single-process', '--no-zygote'],
  });
  const page = await browser.newPage();
  await page.setUserAgent(
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
  );
  const url = buildProductUrl(row.fsn, row.listing_id);
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await new Promise((r) => setTimeout(r, 2000));
  const body = await page.content();

  const patterns = [
    /"fsp"\s*:\s*\d+/,
    /"finalPrice"\s*:\s*\d+/,
    /"price"\s*:\s*\d+/,
    /"value"\s*:\s*\d+/,
    /sellingPrice/,
    /"INR"\s*,\s*\d+/,
    /₹\s*\d+/,
    /"amount"\s*:\s*\d+/,
    /data-price/,
    /"mrp"\s*:\s*\d+/,
    /"discounted"\s*:\s*\d+/,
    /"payablePrice"/,
    /"displayPrice"/,
  ];
  const found = {};
  for (const re of patterns) {
    const m2 = body.match(re);
    found[String(re)] = m2 ? m2[0].slice(0, 80) : null;
  }

  // Extract snippets around price-like keys
  const keys = ['sellingPrice', 'finalPrice', 'fsp', 'pricing', 'PRICE', 'priceValue', 'noprice'];
  const snippets = {};
  for (const k of keys) {
    const i = body.indexOf(k);
    if (i >= 0) snippets[k] = body.slice(Math.max(0, i - 40), i + 120).replace(/\s+/g, ' ');
  }

  // Also try evaluate visible price text
  const visible = await page.evaluate(() => {
    const els = Array.from(document.querySelectorAll('div, span'));
    const hits = [];
    for (const el of els) {
      const t = (el.textContent || '').trim();
      if (/^₹[\d,]+$/.test(t) && t.length < 12) hits.push(t);
    }
    return [...new Set(hits)].slice(0, 20);
  });

  fs.writeFileSync('/tmp/fk-price-sample.html', body.slice(0, 500000));
  console.log(JSON.stringify({ listing: row, len: body.length, found, snippets, visible }, null, 2));
  await browser.close();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
