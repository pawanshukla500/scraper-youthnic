'use strict';

const fs = require('fs');
const path = require('path');
const db = require('../db/db-client');

let puppeteerExtra = null;
try {
  puppeteerExtra = require('puppeteer-extra');
  const StealthPlugin = require('puppeteer-extra-plugin-stealth');
  puppeteerExtra.use(StealthPlugin());
} catch (_) {
  puppeteerExtra = require('puppeteer');
}

function resolveBrowserPath() {
  const candidates = [
    process.env.PUPPETEER_EXECUTABLE_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ].filter(Boolean);

  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function getProfileDir() {
  const dir = path.resolve(__dirname, '..', '..', 'data', 'chrome-seller-profile');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function checkIsLoggedIn(page) {
  try {
    if (!page || page.isClosed()) return false;
    const url = page.url() || '';

    if (/seller\.flipkart\.com\/index\.html#dashboard/i.test(url) || /promotions/i.test(url)) {
      return true;
    }

    return await page.evaluate(() => {
      const text = document.body ? document.body.innerText : '';
      if (/start selling|sell online|register now/i.test(text) && !/dashboard/i.test(text)) {
        return false;
      }
      const hasSellerNav = Boolean(
        document.querySelector('[data-testid="seller-header"], .seller-navbar, a[href*="#dashboard"], a[href*="#promotions"]')
      );
      const hasLogout = Array.from(document.querySelectorAll('button, a, span')).some(
        (el) => /logout|sign out|my account/i.test(el.innerText || '')
      );
      return hasSellerNav || hasLogout;
    });
  } catch (_) {
    return false;
  }
}

let activeLoginBrowser = null;

async function launchLoginWindow({ onStatus } = {}) {
  const notify = (msg) => { if (typeof onStatus === 'function') onStatus(msg); };

  const browserPath = resolveBrowserPath();
  if (!browserPath) {
    throw new Error('Google Chrome or Microsoft Edge was not found on this computer.');
  }

  const profileDir = getProfileDir();
  notify(`Launching browser for Flipkart Seller Hub login...`);

  if (activeLoginBrowser) {
    try { await activeLoginBrowser.close(); } catch (_) {}
    activeLoginBrowser = null;
  }

  const browser = await puppeteerExtra.launch({
    headless: false,
    executablePath: browserPath,
    userDataDir: profileDir,
    defaultViewport: null,
    args: [
      '--start-maximized',
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-notifications',
      '--disable-blink-features=AutomationControlled',
    ],
  });

  activeLoginBrowser = browser;

  const pages = await browser.pages();
  const page = pages[0] || (await browser.newPage());

  notify('Opening https://seller.flipkart.com ...');
  await page.goto('https://seller.flipkart.com', { waitUntil: 'domcontentloaded', timeout: 60000 });

  let loggedIn = await checkIsLoggedIn(page);
  if (loggedIn) {
    notify('Already logged in from previous session! Syncing cookies...');
    await syncSessionCookies(page, notify);
    return { loggedIn: true, message: 'Existing session active.' };
  }

  notify('Waiting for user login (complete OTP / CAPTCHA on the opened browser)...');

  // Monitor in background
  const startTime = Date.now();
  const maxWaitMs = 15 * 60 * 1000; // 15 mins

  return new Promise((resolve, reject) => {
    const timer = setInterval(async () => {
      try {
        if (!browser.isConnected()) {
          clearInterval(timer);
          activeLoginBrowser = null;
          notify('Login window was closed by user.');
          resolve({ loggedIn: false, message: 'Browser closed by user.' });
          return;
        }

        const isAuth = await checkIsLoggedIn(page);
        if (isAuth) {
          clearInterval(timer);
          notify('Flipkart Seller Hub Login Detected! Syncing cookies to database...');
          await syncSessionCookies(page, notify);
          resolve({ loggedIn: true, message: 'Login successful and cookies synced.' });
          return;
        }

        if (Date.now() - startTime > maxWaitMs) {
          clearInterval(timer);
          notify('Login session timed out (15 min).');
          resolve({ loggedIn: false, message: 'Login timeout.' });
        }
      } catch (err) {
        clearInterval(timer);
        reject(err);
      }
    }, 2500);
  });
}

async function syncSessionCookies(page, notify) {
  try {
    const cookies = await page.cookies();
    const cookiesJson = JSON.stringify(cookies);
    await db.query(
      `INSERT INTO seller_sessions (seller_email, cookies_json, is_logged_in, last_login_at, updated_at)
       VALUES ($1, $2::jsonb, true, now(), now())
       ON CONFLICT (seller_email) DO UPDATE SET
         cookies_json = EXCLUDED.cookies_json,
         is_logged_in = true,
         last_login_at = now(),
         updated_at = now()`,
      ['desktop-manual-session', cookiesJson]
    );
    if (notify) notify(`Successfully synced ${cookies.length} session cookies to Hostinger VPS PostgreSQL!`);
  } catch (err) {
    if (notify) notify(`Warning: Could not sync cookies to DB: ${err.message}`);
  }
}

async function checkSavedLoginState() {
  try {
    const res = await db.query(
      `SELECT seller_email, is_logged_in, last_login_at, updated_at 
       FROM seller_sessions 
       WHERE seller_email = 'desktop-manual-session' LIMIT 1`
    );
    if (res.rows.length && res.rows[0].is_logged_in) {
      return {
        isLoggedIn: true,
        lastLogin: res.rows[0].last_login_at || res.rows[0].updated_at,
        email: res.rows[0].seller_email
      };
    }
  } catch (_) {}
  return { isLoggedIn: false, lastLogin: null, email: null };
}

async function createHeadlessBrowser({ headless = true, userDataDir = null } = {}) {
  const browserPath = resolveBrowserPath();
  if (!browserPath) {
    throw new Error('Neither Google Chrome nor Microsoft Edge was found on this system.');
  }

  const args = [
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-default-apps',
    '--disable-sync',
    '--mute-audio',
    '--no-first-run',
    '--disable-blink-features=AutomationControlled',
    '--window-size=1280,800',
    '--js-flags=--max-old-space-size=256',
  ];

  return puppeteerExtra.launch({
    headless: headless ? 'new' : false,
    executablePath: browserPath,
    userDataDir: userDataDir || undefined,
    args,
  });
}

module.exports = {
  resolveBrowserPath,
  getProfileDir,
  launchLoginWindow,
  checkSavedLoginState,
  createHeadlessBrowser,
  checkIsLoggedIn,
  syncSessionCookies
};
