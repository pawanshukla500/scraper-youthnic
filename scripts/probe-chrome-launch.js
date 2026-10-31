'use strict';
const puppeteer = require('puppeteer');
const fs = require('fs');
const os = require('os');
const path = require('path');

(async () => {
  const candidates = [
    '/usr/bin/google-chrome-stable',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
  ];
  for (const exe of candidates) {
    if (!fs.existsSync(exe)) {
      console.log('skip', exe);
      continue;
    }
    console.log('TRY', exe);
    try {
      const browser = await puppeteer.launch({
        headless: 'new',
        executablePath: exe,
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--disable-gpu',
          '--disable-software-rasterizer',
        ],
        timeout: 60000,
      });
      console.log('OK', exe, await browser.version());
      await browser.close();
      process.exit(0);
    } catch (e) {
      console.log('FAIL', exe, e.message);
    }
  }
  process.exit(1);
})();
