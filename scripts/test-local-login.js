'use strict';

const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer');

(async () => {
  const dataDir = path.join(__dirname, '..', 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  const browser = await puppeteer.launch({
    headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    userDataDir: path.join(dataDir, 'local-seller-chrome'),
    args: ['--no-sandbox', '--disable-blink-features=AutomationControlled', '--lang=en-IN']
  });

  try {
    const page = await browser.newPage();
    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36');
    await page.setViewport({ width: 1366, height: 900 });

    console.log('[1] Navigating to https://seller.flipkart.com...');
    await page.goto('https://seller.flipkart.com/', { waitUntil: 'domcontentloaded', timeout: 30000 });
    await new Promise(r => setTimeout(r, 2000));

    // Click Login
    console.log('[2] Opening login dialog...');
    await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button, a, [role="button"]'));
      const login = btns.find(b => (b.innerText || '').trim() === 'Login' && !/start selling/i.test(b.innerText || ''));
      if (login) login.click();
    });
    await new Promise(r => setTimeout(r, 1500));

    // Type email using REAL keyboard events
    console.log('[3] Focusing username input and typing email...');
    const inputSelector = "input[name='username'], input[placeholder*='Username' i], input[type='email'], input[type='text']";
    await page.waitForSelector(inputSelector, { timeout: 10000 });
    await page.click(inputSelector);
    await new Promise(r => setTimeout(r, 300));
    await page.keyboard.type('Vbexports@outlook.com', { delay: 40 });
    await new Promise(r => setTimeout(r, 1000));

    const nextBtnSel = await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button, input[type="submit"], [role="button"]'));
      const next = btns.find(b => /next|continue/i.test((b.innerText || b.value || '').trim()));
      if (next) {
        return {
          text: next.innerText || next.value,
          disabled: next.disabled,
          classes: next.className,
        };
      }
      return null;
    });
    console.log('[4] Next button status:', nextBtnSel);

    // Click Next
    await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button, input[type="submit"], [role="button"]'));
      const next = btns.find(b => /next|continue/i.test((b.innerText || b.value || '').trim()));
      if (next) next.click();
    });
    await new Promise(r => setTimeout(r, 3000));

    const shotNext = path.join(dataDir, 'after-next-real.jpg');
    await page.screenshot({ path: shotNext, quality: 75 });
    console.log('[5] Saved screenshot:', shotNext);

    // Look for password input
    const passSel = "input[name='password'], input[placeholder*='password' i], input[type='password']";
    const hasPass = await page.$(passSel);
    console.log('[6] Password field found:', Boolean(hasPass));

    if (hasPass) {
      console.log('[7] Typing password via real keyboard...');
      await page.click(passSel);
      await new Promise(r => setTimeout(r, 300));
      await page.keyboard.type('1M!les2gO$', { delay: 40 });
      await new Promise(r => setTimeout(r, 1000));

      console.log('[8] Clicking Login...');
      await page.evaluate(() => {
        const btns = Array.from(document.querySelectorAll('button, input[type="submit"], [role="button"]'));
        const l = btns.find(b => /^(login|sign in)$/i.test((b.innerText || b.value || '').trim()));
        if (l) l.click();
      });

      await new Promise(r => setTimeout(r, 6000));

      const shotLogin = path.join(dataDir, 'after-login-real.jpg');
      await page.screenshot({ path: shotLogin, quality: 75 });
      console.log('[9] Saved screenshot after login:', shotLogin);
      console.log('Current URL:', page.url());

      const cookies = await page.cookies();
      console.log('Total Cookies:', cookies.length);
      const sid = cookies.find(c => c.name === 'connect.sid');
      console.log('connect.sid cookie:', sid ? 'FOUND: ' + sid.value.slice(0, 20) + '...' : 'NOT FOUND');

      const text = await page.evaluate(() => document.body ? document.body.innerText.slice(0, 800) : '');
      console.log('Page text after login attempt:\n', text.replace(/\n+/g, ' '));
    }
  } finally {
    await browser.close();
  }
})();
