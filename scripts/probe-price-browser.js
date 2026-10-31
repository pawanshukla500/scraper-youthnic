'use strict';
/** Probe: does Puppeteer get past Cloudflare 529 on this IP? */
const path = require('path');
(async () => {
  const puppeteer = require('puppeteer');
  const exe =
    process.env.PUPPETEER_EXECUTABLE_PATH ||
    '/usr/bin/google-chrome-stable';
  const browser = await puppeteer.launch({
    headless: true,
    executablePath: exe,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
  });
  const page = await browser.newPage();
  await page.setUserAgent(
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
  );
  const url =
    'https://www.flipkart.com/product/p/itm?pid=ETHGMWCF7URVUCZE&marketplace=FLIPKART&lid=LSTETHGMWCF7URVUCZESYLKOI';
  const res = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
  const status = res && res.status();
  const body = await page.content();
  const fsp = body.match(/"fsp"\s*:\s*(\d+)/);
  console.log(
    JSON.stringify({
      status,
      len: body.length,
      fsp: fsp && fsp[1],
      overloaded: /site is overloaded/i.test(body),
      title: await page.title(),
    })
  );
  await browser.close();
})().catch((e) => {
  console.error('ERR', e.message);
  process.exit(1);
});
