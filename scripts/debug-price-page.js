'use strict';
const path = require('path');
const fs = require('fs');
const { Pool } = require('pg');
const puppeteer = require('puppeteer');
const { buildProductUrl, parsePriceFromHtml, chromePath } = require('../src/scraper/selling-price');

// chromePath may not be exported — inline
function resolveChrome() {
  const fromEnv = process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/bin/chromium-browser';
  return fromEnv;
}

(async () => {
  const m = fs.readFileSync(path.join(__dirname, '../.env'), 'utf8').match(/^DATABASE_URL=(.+)$/m);
  const pool = new Pool({ connectionString: m[1].trim() });
  const { rows } = await pool.query(
    `SELECT listing_id, fsn FROM unique_listings ORDER BY listing_id LIMIT 3`
  );
  // also a known-good from earlier probe style — pick one with ETHG in listing if any
  const { rows: eth } = await pool.query(
    `SELECT listing_id, fsn FROM unique_listings WHERE listing_id LIKE 'LSTETHG%' LIMIT 2`
  );
  await pool.end();

  const samples = [...eth, ...rows];
  const browser = await puppeteer.launch({
    headless: 'new',
    executablePath: resolveChrome(),
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--single-process', '--no-zygote'],
  });
  const page = await browser.newPage();
  await page.setUserAgent(
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
  );

  for (const row of samples) {
    const url = buildProductUrl(row.fsn, row.listing_id);
    const res = await page.goto(url, { waitUntil: 'networkidle2', timeout: 60000 }).catch((e) => ({ err: e.message }));
    await new Promise((r) => setTimeout(r, 1000));
    const body = await page.content();
    const price = parsePriceFromHtml(body);
    const status = res && res.status ? res.status() : null;
    console.log(
      JSON.stringify({
        listing_id: row.listing_id,
        fsn: row.fsn,
        status,
        finalUrl: page.url(),
        title: await page.title(),
        len: body.length,
        price,
        hasFsp: /"fsp"\s*:/.test(body),
        hasFinal: /"finalPrice"\s*:/.test(body),
        unavailable: /currently unavailable/i.test(body),
        overloaded: /site is overloaded/i.test(body),
      })
    );
  }
  await browser.close();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
