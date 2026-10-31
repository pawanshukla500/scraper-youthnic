'use strict';

const puppeteer = require('puppeteer');

(async () => {
  const browser = await puppeteer.launch({
    headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    args: ['--no-sandbox', '--disable-blink-features=AutomationControlled']
  });

  try {
    const page = await browser.newPage();
    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36');
    await page.setViewport({ width: 1366, height: 900 });

    console.log('[*] Navigating to https://seller.flipkart.com...');
    await page.goto('https://seller.flipkart.com/', { waitUntil: 'domcontentloaded', timeout: 30000 });
    await new Promise(r => setTimeout(r, 2000));

    // Open login modal
    await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button, a'));
      const login = btns.find(b => (b.innerText || '').trim() === 'Login' && !/start selling/i.test(b.innerText || ''));
      if (login) login.click();
    });
    await new Promise(r => setTimeout(r, 1500));

    // Enter email
    const inputSel = "input[name='username'], input[placeholder*='Username' i], input[type='email'], input[type='text']";
    await page.waitForSelector(inputSel, { timeout: 10000 });
    await page.click(inputSel);
    await page.keyboard.type('Vbexports@outlook.com', { delay: 35 });
    await new Promise(r => setTimeout(r, 800));

    // Click Next
    await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button, input[type="submit"]'));
      const next = btns.find(b => /next|continue/i.test((b.innerText || b.value || '').trim()));
      if (next) next.click();
    });
    await new Promise(r => setTimeout(r, 2000));

    // Enter password
    const passSel = "input[type='password'], input[name='password']";
    await page.waitForSelector(passSel, { timeout: 10000 });
    await page.click(passSel);
    await page.keyboard.type('1M!les2gO$', { delay: 35 });
    await new Promise(r => setTimeout(r, 800));

    // Click Login
    await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button, input[type="submit"]'));
      const l = btns.find(b => /^(login|sign in)$/i.test((b.innerText || b.value || '').trim()));
      if (l) l.click();
    });
    await new Promise(r => setTimeout(r, 4000));

    // Inspect reCAPTCHA
    const report = await page.evaluate(() => {
      const iframes = Array.from(document.querySelectorAll('iframe')).map(f => ({
        src: f.src,
        title: f.title,
        id: f.id,
      }));

      const scripts = Array.from(document.querySelectorAll('script[src*="recaptcha"]')).map(s => s.src);

      let sitekey = null;
      for (const f of iframes) {
        const m = f.src.match(/[?&]k=([^&]+)/);
        if (m) sitekey = m[1];
      }

      // Check window.___grecaptcha_cfg
      let cfgData = null;
      try {
        if (window.___grecaptcha_cfg) {
          cfgData = {
            count: window.___grecaptcha_cfg.count,
            fns: Object.keys(window.___grecaptcha_cfg.fns || {}),
          };
        }
      } catch (_) {}

      return {
        scripts,
        sitekey,
        iframes,
        cfgData,
      };
    });

    console.log('[*] Scripts:', report.scripts);
    console.log('[*] Detected Sitekey:', report.sitekey);
    for (const f of report.iframes) {
      if (f.src.includes('recaptcha') || f.title.includes('recaptcha')) {
        console.log('[*] Frame Title:', f.title);
        console.log('[*] Frame SRC:', f.src);
      }
    }
  } finally {
    await browser.close();
  }
})();
