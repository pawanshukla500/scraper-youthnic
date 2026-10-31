'use strict';

/**
 * Local Flipkart Seller Hub Interactive Login & VPS Session Sync.
 * Opens a visible Chrome browser on your Windows PC.
 * Automatically types credentials with human keyboard kinematics.
 * Automatically attempts to click reCAPTCHA checkbox.
 * If image puzzles or OTP appear, you can complete them directly in the open Chrome window.
 * Captures all authenticated cookies & localStorage and pushes directly to Hostinger VPS.
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const puppeteer = require('puppeteer');

const EMAIL = process.env.FLIPKART_EMAIL || 'Vbexports@outlook.com';
const PASSWORD = process.env.FLIPKART_PASSWORD || '1M!les2gO$';

const CHROME_PATH = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PROFILE_DIR = path.join(__dirname, '..', 'data', 'local-seller-chrome');
const OUTPUT_FILE = path.join(__dirname, '..', 'data', 'latest-seller-session.json');

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function main() {
  console.log('============================================================');
  console.log('🚀 Flipkart Seller Hub Interactive Login & VPS Sync');
  console.log('   Account: ' + EMAIL);
  console.log('============================================================\n');

  fs.mkdirSync(path.join(__dirname, '..', 'data'), { recursive: true });

  console.log('[*] Launching visible Chrome browser on Windows desktop...');
  const browser = await puppeteer.launch({
    headless: false,
    executablePath: fs.existsSync(CHROME_PATH) ? CHROME_PATH : undefined,
    userDataDir: PROFILE_DIR,
    defaultViewport: null,
    args: [
      '--start-maximized',
      '--disable-blink-features=AutomationControlled',
      '--lang=en-IN,en-GB,en-US',
      '--no-default-browser-check',
    ],
  });

  const pages = await browser.pages();
  const page = pages[0] || (await browser.newPage());

  await page.setUserAgent(
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'
  );

  console.log('[*] Navigating to Flipkart Seller Hub (https://seller.flipkart.com)...');
  await page.goto('https://seller.flipkart.com/', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});

  await sleep(2500);

  // 1. Check if already logged in from saved profile
  let cookies = await page.cookies();
  let hasSid = cookies.some((c) => c.name === 'connect.sid');
  let currentUrl = page.url() || '';

  if (!hasSid || /login|signin/i.test(currentUrl)) {
    console.log('[*] Opening login modal...');

    // Click Login CTA if visible
    await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button, a, [role="button"]')).find((el) => {
        const t = (el.innerText || el.textContent || '').trim();
        return t === 'Login' && !/start selling/i.test(t);
      });
      if (btns) btns.click();
    }).catch(() => {});

    await sleep(1500);

    // 2. Type email
    const userInputSel = "input[name='username'], input[placeholder*='Username' i], input[type='email'], input[type='text']";
    try {
      await page.waitForSelector(userInputSel, { timeout: 10000 });
      await page.click(userInputSel);
      await sleep(200);

      // Select all and clear
      await page.keyboard.down('Control');
      await page.keyboard.press('KeyA');
      await page.keyboard.up('Control');
      await page.keyboard.press('Backspace');

      console.log('[*] Typing username/email with human keystrokes...');
      await page.keyboard.type(EMAIL, { delay: 40 });
      await sleep(1000);

      // Click Next
      console.log('[*] Submitting username (Next)...');
      await page.evaluate(() => {
        const btns = Array.from(document.querySelectorAll('button, input[type="submit"], [role="button"]'));
        const next = btns.find((b) => /next|continue/i.test((b.innerText || b.value || '').trim()));
        if (next) next.click();
      }).catch(() => {});

      await sleep(2500);
    } catch (err) {
      console.log('[!] Username entry note:', err.message);
    }

    // 3. Type password
    const passInputSel = "input[name='password'], input[placeholder*='password' i], input[type='password']";
    try {
      await page.waitForSelector(passInputSel, { timeout: 10000 });
      await page.click(passInputSel);
      await sleep(200);

      await page.keyboard.down('Control');
      await page.keyboard.press('KeyA');
      await page.keyboard.up('Control');
      await page.keyboard.press('Backspace');

      console.log('[*] Typing password with human keystrokes...');
      await page.keyboard.type(PASSWORD, { delay: 40 });
      await sleep(1000);
    } catch (err) {
      console.log('[!] Password entry note:', err.message);
    }

    // 4. Check for reCAPTCHA box and attempt auto-click
    try {
      const frames = page.frames();
      const recaptchaFrame = frames.find((f) => f.url().includes('recaptcha') && f.url().includes('anchor'));
      if (recaptchaFrame) {
        console.log('[*] Found reCAPTCHA checkbox. Clicking anchor...');
        const anchor = await recaptchaFrame.$('#recaptcha-anchor');
        if (anchor) {
          await anchor.click();
          console.log('[*] reCAPTCHA anchor clicked.');
          await sleep(2500);
        }
      }
    } catch (_) {}

    // 5. Try clicking Login button
    console.log('[*] Clicking Login button...');
    await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button, input[type="submit"], [role="button"]'));
      const l = btns.find((b) => /^(login|sign in)$/i.test((b.innerText || b.value || '').trim()));
      if (l) l.click();
    }).catch(() => {});
  }

  console.log('\n========================================================================');
  console.log('🚨 CHROME BROWSER IS ACTIVE ON YOUR DESKTOP!');
  console.log('------------------------------------------------------------------------');
  console.log('👉 If Flipkart displays:');
  console.log('   - "I\'m not a robot" checkbox -> Click it!');
  console.log('   - Picture puzzle challenge  -> Select the images and click Verify!');
  console.log('   - SMS or Email OTP          -> Enter the OTP and submit!');
  console.log('------------------------------------------------------------------------');
  console.log('The script is automatically monitoring in the background.');
  console.log('As soon as you reach the Dashboard, it will capture the session,');
  console.log('push everything to the Hostinger VPS, and test the session live!');
  console.log('========================================================================\n');

  // Monitor loop for dashboard entry (up to 10 minutes)
  const maxWaitMs = 600000;
  const start = Date.now();
  let authenticated = false;

  while (Date.now() - start < maxWaitMs) {
    await sleep(1500);

    try {
      currentUrl = page.url() || '';
      cookies = await page.cookies();
      hasSid = cookies.some((c) => c.name === 'connect.sid');

      const isDashboardUrl =
        /seller\.flipkart\.com\/index\.html/i.test(currentUrl) ||
        /seller\.flipkart\.com\/.*dashboard/i.test(currentUrl) ||
        /#dashboard/i.test(currentUrl);

      const hasDashboardIndicators = await page.evaluate(() => {
        const text = document.body ? document.body.innerText || '' : '';
        const hasMyProfile = /my profile|account settings|sign out|log out|payments|inventory|growth/i.test(text);
        const hasLoginBtn = Array.from(document.querySelectorAll('button, a')).some((el) => {
          return (el.innerText || '').trim() === 'Login';
        });
        return hasMyProfile && !hasLoginBtn;
      }).catch(() => false);

      if (hasSid && (isDashboardUrl || hasDashboardIndicators)) {
        authenticated = true;
        break;
      }
    } catch (_) {}
  }

  if (!authenticated) {
    console.log('[!] Timeout waiting for login. If you need more time, run sync-seller-session.bat again.');
    await browser.close().catch(() => {});
    process.exit(1);
  }

  console.log('\n[✓] LOGIN CONFIRMED! Seller Hub Dashboard reached.');
  console.log('[*] Waiting 3 seconds for all authentication tokens to settle...');
  await sleep(3000);

  // Capture cookies & localStorage
  const finalCookies = await page.cookies();
  const localStorageData = await page.evaluate(() => {
    const out = {};
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      out[k] = localStorage.getItem(k);
    }
    return out;
  }).catch(() => ({}));

  const sessionPayload = {
    email: EMAIL,
    capturedAt: new Date().toISOString(),
    url: page.url(),
    cookieCount: finalCookies.length,
    cookies: finalCookies,
    localStorage: localStorageData,
  };

  fs.writeFileSync(OUTPUT_FILE, JSON.stringify(sessionPayload, null, 2), 'utf8');
  console.log(`[✓] Saved session payload to: ${OUTPUT_FILE}`);
  console.log(`[✓] Captured ${finalCookies.length} cookies, ${Object.keys(localStorageData).length} localStorage items.`);

  console.log('\n[*] Closing local browser...');
  await browser.close().catch(() => {});

  console.log('\n============================================================');
  console.log('🚀 PUSHING SESSION DIRECTLY TO HOSTINGER VPS (200.141.1.119)...');
  console.log('============================================================\n');

  const pushScript = path.join(__dirname, 'push-session-to-vps.py');
  const pyProc = spawn('python', [pushScript, OUTPUT_FILE], { stdio: 'inherit' });

  pyProc.on('close', (code) => {
    if (code === 0) {
      console.log('\n[🎉] SUCCESS! Session successfully pushed and verified on Hostinger VPS!');
      console.log('     Your VPS scrapers are now authenticated with your fresh session.');
    } else {
      console.log('\n[!] Push script finished with code: ' + code);
    }
    process.exit(code);
  });
}

main().catch((err) => {
  console.error('[!] Fatal error:', err.message);
  process.exit(1);
});
