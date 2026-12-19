'use strict';

const fs = require('fs');
const os = require('os');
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

function linuxBrowserCandidates() {
  const cacheRoot = path.join(os.homedir(), '.cache', 'puppeteer', 'chrome');
  let downloaded = [];
  try {
    downloaded = fs.readdirSync(cacheRoot)
      .filter((d) => d.startsWith('linux-'))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
      .map((d) => path.join(cacheRoot, d, 'chrome-linux64', 'chrome'));
  } catch (_) {}
  return [
    '/usr/bin/google-chrome-stable',
    '/usr/bin/google-chrome',
    '/opt/google/chrome/chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
    ...downloaded,
  ];
}

function resolveBrowserPath() {
  const candidates = [
    process.env.PUPPETEER_EXECUTABLE_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    ...(process.platform === 'linux' ? linuxBrowserCandidates() : []),
  ].filter(Boolean);

  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function getProfileDir() {
  const dir = path.resolve(__dirname, '..', '..', 'data', 'chrome-seller-profile');
  fs.mkdirSync(dir, { recursive: true });
  clearProfileLocks(dir);
  return dir;
}

function clearProfileLocks(dir) {
  if (!dir || !fs.existsSync(dir)) return;
  const locks = ['SingletonLock', 'SingletonCookie', 'SingletonSocket', 'lockfile'];
  for (const f of locks) {
    try {
      const p = path.join(dir, f);
      if (fs.existsSync(p)) fs.unlinkSync(p);
    } catch (_) {}
  }
}

function getStorageDirs() {
  const dirs = [];

  // 1. Windows LocalAppData (User level, standard writable location even from Program Files)
  if (process.env.LOCALAPPDATA) {
    dirs.push(path.join(process.env.LOCALAPPDATA, 'FlipkartScraperWorker'));
  }

  // 2. Windows Roaming AppData
  if (process.env.APPDATA) {
    dirs.push(path.join(process.env.APPDATA, 'FlipkartScraperWorker'));
  }

  // 3. Windows ProgramData / All Users application data
  const programData = process.env.ProgramData || (process.platform === 'win32' ? 'C:\\ProgramData' : null);
  if (programData) {
    dirs.push(path.join(programData, 'FlipkartScraperWorker'));
  }

  // 4. Desktop Worker local data directory
  dirs.push(path.resolve(__dirname, '..', '..', 'data'));

  // 5. Root repository data directory
  dirs.push(path.resolve(__dirname, '..', '..', '..', 'data'));

  // 6. Chrome seller profile directory
  try {
    dirs.push(getProfileDir());
  } catch (_) {}

  return dirs;
}

function saveSessionToFile(sessionData) {
  const savedLocations = [];
  const dirs = getStorageDirs();

  for (const dir of dirs) {
    try {
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }

      // Save complete session payload
      const sessionFile = path.join(dir, 'flipkart-session.json');
      fs.writeFileSync(sessionFile, JSON.stringify(sessionData, null, 2), 'utf8');

      // Save pure cookies JSON array
      const cookiesFile = path.join(dir, 'flipkart-session-cookies.json');
      fs.writeFileSync(cookiesFile, JSON.stringify(sessionData.cookies || [], null, 2), 'utf8');

      savedLocations.push(sessionFile);
    } catch (_) {
      // Continue to next directory if current one lacks permissions (e.g. ProgramData without admin)
    }
  }

  return savedLocations;
}

function loadSavedSessionFile() {
  const dirs = getStorageDirs();
  const fileNames = ['flipkart-session.json', 'flipkart-session-cookies.json'];

  for (const dir of dirs) {
    for (const file of fileNames) {
      const fullPath = path.join(dir, file);
      if (fs.existsSync(fullPath)) {
        try {
          const raw = fs.readFileSync(fullPath, 'utf8');
          if (!raw || !raw.trim()) continue;
          const parsed = JSON.parse(raw);

          // Format 1: Direct cookie array
          if (Array.isArray(parsed) && parsed.length > 0) {
            return {
              cookies: parsed,
              localStorage: {},
              source: fullPath,
              savedAt: null,
              sellerEmail: null
            };
          }

          // Format 2: Full session object
          if (parsed && Array.isArray(parsed.cookies) && parsed.cookies.length > 0) {
            return {
              cookies: parsed.cookies,
              localStorage: parsed.localStorage || {},
              source: fullPath,
              savedAt: parsed.savedAt || null,
              sellerEmail: parsed.sellerEmail || null
            };
          }
        } catch (_) {}
      }
    }
  }

  return null;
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
  // Inject persistent cookies and localStorage from application storage before navigating
  await restoreSessionCookies(page, notify);

  await page.goto('https://seller.flipkart.com', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(2500);

  let loggedIn = await checkIsLoggedIn(page);
  if (loggedIn) {
    notify('Already logged in from persistent session! Refreshing saved cookies...');
    await syncSessionCookies(page, notify);
    return { loggedIn: true, message: 'Existing session active.' };
  }

  // Automatically attempt human-like login with credentials
  notify('Attempting automatic human-like login with saved credentials...');
  try {
    await performHumanLogin(page, notify);
  } catch (err) {
    notify(`Auto-login attempt warning: ${err.message}. Proceeding to monitor for login...`);
  }

  notify('Waiting for Flipkart login completion (complete OTP / CAPTCHA on the opened browser if requested)...');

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
    let localStorageData = {};
    try {
      localStorageData = await page.evaluate(() => {
        const out = {};
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          out[k] = localStorage.getItem(k);
        }
        return out;
      });
    } catch (_) {}

    // Dynamically detect logged in seller email or display name from page
    let detectedEmail = null;
    try {
      detectedEmail = await page.evaluate(() => {
        const el = document.querySelector('[data-testid="seller-email"], .seller-email, .account-email, .user-name');
        if (el && el.innerText && el.innerText.trim()) return el.innerText.trim();
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          const v = localStorage.getItem(k);
          if (v && v.includes('@') && /[\w.-]+@[\w.-]+\.\w+/.test(v)) {
            const m = v.match(/[\w.-]+@[\w.-]+\.\w+/);
            if (m) return m[0];
          }
        }
        return null;
      });
    } catch (_) {}

    const sellerEmail = detectedEmail || (process.env.FLIPKART_EMAIL || '').trim() || 'flipkart-seller';
    const sessionPayload = {
      sellerEmail,
      savedAt: new Date().toISOString(),
      cookieCount: cookies.length,
      cookies,
      localStorage: localStorageData
    };

    // 1. Save to all available application files (LocalAppData, ProgramData, data/)
    const savedFiles = saveSessionToFile(sessionPayload);

    // 2. Persist to Hostinger VPS PostgreSQL
    const cookiesJson = JSON.stringify(cookies);
    const storageJson = JSON.stringify(localStorageData);

    const accounts = ['desktop-manual-session'];
    if (sellerEmail && sellerEmail !== 'desktop-manual-session') {
      accounts.push(sellerEmail);
    }

    for (const em of accounts) {
      await db.query(
        `INSERT INTO seller_sessions (seller_email, cookies_json, local_storage, is_logged_in, last_login_at, last_validated_at, updated_at)
         VALUES ($1, $2::jsonb, $3::jsonb, true, now(), now(), now())
         ON CONFLICT (seller_email) DO UPDATE SET
           cookies_json = EXCLUDED.cookies_json,
           local_storage = COALESCE(EXCLUDED.local_storage, seller_sessions.local_storage),
           is_logged_in = true,
           last_login_at = now(),
           last_validated_at = now(),
           updated_at = now()`,
        [em, cookiesJson, storageJson]
      );
    }

    if (notify) {
      notify(`Successfully persisted ${cookies.length} session cookies to application storage (${savedFiles.length} file locations) & PostgreSQL!`);
    }
  } catch (err) {
    if (notify) notify(`Warning: Could not sync cookies: ${err.message}`);
  }
}

async function restoreSessionCookies(page, notify) {
  try {
    if (!page || page.isClosed()) return { restored: false, count: 0 };

    let cookies = [];
    let localStorageData = {};
    let sourceLabel = 'none';

    // 1. First, check local application file storage
    const fileSession = loadSavedSessionFile();
    if (fileSession && Array.isArray(fileSession.cookies) && fileSession.cookies.length > 0) {
      cookies = fileSession.cookies;
      localStorageData = fileSession.localStorage || {};
      sourceLabel = `local application file (${path.basename(fileSession.source)})`;
    }

    // 2. If no local cookies found, check PostgreSQL database
    if (!cookies.length) {
      try {
        const res = await db.query(
          `SELECT seller_email, cookies_json, local_storage, is_logged_in, updated_at
           FROM seller_sessions
           WHERE is_logged_in = true AND cookies_json IS NOT NULL
           ORDER BY updated_at DESC LIMIT 1`
        );
        if (res.rows.length) {
          const row = res.rows[0];
          cookies = typeof row.cookies_json === 'string' ? JSON.parse(row.cookies_json) : (row.cookies_json || []);
          localStorageData = typeof row.local_storage === 'string' ? JSON.parse(row.local_storage) : (row.local_storage || {});
          sourceLabel = `PostgreSQL database (${row.seller_email})`;
        }
      } catch (dbErr) {
        // DB not available or offline
      }
    }

    if (!cookies.length) {
      if (notify) notify('No saved persistent session cookies found in application files or database.');
      return { restored: false, count: 0 };
    }

    // 3. Sanitize cookies (filter expired, fix sameSite, remove negative expires)
    const now = Date.now() / 1000;
    const sanitized = cookies
      .filter((c) => !c.expires || c.expires <= 0 || c.expires > now)
      .map((c) => {
        const copy = { ...c };
        if (copy.expires && copy.expires < 0) delete copy.expires;
        if (copy.sameSite && !['Strict', 'Lax', 'None'].includes(copy.sameSite)) {
          delete copy.sameSite;
        }
        return copy;
      });

    if (sanitized.length > 0) {
      await page.setCookie(...sanitized);
    }

    // 4. Pre-inject localStorage before navigation so Flipkart Single Page App initializes authenticated
    if (localStorageData && typeof localStorageData === 'object' && Object.keys(localStorageData).length > 0) {
      await page.evaluateOnNewDocument((data) => {
        for (const [k, v] of Object.entries(data)) {
          try {
            localStorage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v));
          } catch (_) {}
        }
      }, localStorageData).catch(() => {});
    }

    if (notify) {
      notify(`Restored ${sanitized.length} persistent session cookies from ${sourceLabel}.`);
    }

    return { restored: true, count: sanitized.length, source: sourceLabel };
  } catch (err) {
    if (notify) notify(`Warning restoring cookies: ${err.message}`);
    return { restored: false, count: 0, error: err.message };
  }
}

async function checkSavedLoginState() {
  // Check local file storage first
  const fileSession = loadSavedSessionFile();
  if (fileSession && fileSession.cookies && fileSession.cookies.length > 0) {
    return {
      isLoggedIn: true,
      lastLogin: fileSession.savedAt || new Date().toISOString(),
      email: fileSession.sellerEmail || (process.env.FLIPKART_EMAIL || 'Vbexports@outlook.com').trim(),
      source: fileSession.source,
      cookieCount: fileSession.cookies.length
    };
  }

  // Check PostgreSQL
  try {
    const res = await db.query(
      `SELECT seller_email, is_logged_in, last_login_at, updated_at 
       FROM seller_sessions 
       WHERE is_logged_in = true 
       ORDER BY updated_at DESC LIMIT 1`
    );
    if (res.rows.length && res.rows[0].is_logged_in) {
      return {
        isLoggedIn: true,
        lastLogin: res.rows[0].last_login_at || res.rows[0].updated_at,
        email: res.rows[0].seller_email,
        source: 'PostgreSQL database'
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

async function performHumanLogin(page, notify) {
  const email = (process.env.FLIPKART_EMAIL || '').trim();
  const password = (process.env.FLIPKART_PASSWORD || '').trim();

  if (!email || !password) {
    if (notify) {
      notify('Flipkart credentials not configured (Manual Login Mode Active). Please sign in via the opened browser window. All session cookies & storage will be automatically saved for long-term automated runs.');
    }
    return;
  }

  if (notify) notify(`Attempting login assistance for: ${email}...`);
  await sleep(1500);

  // 1. If there is a Login CTA button, click it
  try {
    await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button, a, [role="button"], span'));
      const loginBtn = btns.find((el) => {
        const text = (el.innerText || el.textContent || '').trim().toLowerCase();
        return (text === 'login' || text === 'sign in') && !text.includes('start selling') && !text.includes('register');
      });
      if (loginBtn) loginBtn.click();
    });
  } catch (_) {}

  await sleep(2000);

  // 2. Locate username/email input field
  const userInputSelectors = [
    "input[name='username']",
    "input[name='email']",
    "input[type='email']",
    "input[placeholder*='Username' i]",
    "input[placeholder*='Email' i]",
    "input[placeholder*='Mobile' i]",
    "input[type='text']"
  ];

  for (const sel of userInputSelectors) {
    try {
      const el = await page.$(sel);
      if (el) {
        await el.click();
        await sleep(250);

        await page.keyboard.down('Control');
        await page.keyboard.press('KeyA');
        await page.keyboard.up('Control');
        await page.keyboard.press('Backspace');

        if (notify) notify('Typing seller username with human typing cadence...');
        for (const char of email) {
          await page.keyboard.type(char);
          await sleep(Math.floor(Math.random() * 45) + 35);
        }
        await sleep(600);
        break;
      }
    } catch (_) {}
  }

  // 3. Click Next / Continue button if separate step
  try {
    await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button, input[type="submit"], [role="button"]'));
      const nextBtn = btns.find((b) => /next|continue|proceed/i.test((b.innerText || b.value || '').trim()));
      if (nextBtn) nextBtn.click();
    });
  } catch (_) {}

  await sleep(2000);

  // 4. Locate password input field
  const passInputSelectors = [
    "input[name='password']",
    "input[type='password']",
    "input[placeholder*='password' i]"
  ];

  for (const sel of passInputSelectors) {
    try {
      const el = await page.$(sel);
      if (el) {
        await el.click();
        await sleep(250);

        await page.keyboard.down('Control');
        await page.keyboard.press('KeyA');
        await page.keyboard.up('Control');
        await page.keyboard.press('Backspace');

        if (notify) notify('Typing seller password with human typing cadence...');
        for (const char of password) {
          await page.keyboard.type(char);
          await sleep(Math.floor(Math.random() * 45) + 35);
        }
        await sleep(600);
        break;
      }
    } catch (_) {}
  }

  // 5. Detect and auto-click reCAPTCHA checkbox if present
  try {
    const frames = page.frames();
    const recaptchaFrame = frames.find((f) => f.url().includes('recaptcha') && f.url().includes('anchor'));
    if (recaptchaFrame) {
      if (notify) notify('Detected reCAPTCHA checkbox. Auto-clicking anchor...');
      const anchor = await recaptchaFrame.$('#recaptcha-anchor');
      if (anchor) {
        await anchor.click();
        await sleep(2500);
      }
    }
  } catch (_) {}

  // 6. Click Login / Submit button
  try {
    if (notify) notify('Submitting login credentials...');
    await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button, input[type="submit"], [role="button"]'));
      const submitBtn = btns.find((b) => /^(login|sign in|submit)$/i.test((b.innerText || b.value || '').trim()));
      if (submitBtn) submitBtn.click();
    });
  } catch (_) {}

  if (notify) notify('Credentials submitted! If 2FA OTP or image puzzle appears, enter it in the Chrome window.');
}

module.exports = {
  resolveBrowserPath,
  getProfileDir,
  getStorageDirs,
  saveSessionToFile,
  loadSavedSessionFile,
  launchLoginWindow,
  checkSavedLoginState,
  createHeadlessBrowser,
  checkIsLoggedIn,
  syncSessionCookies,
  restoreSessionCookies,
  performHumanLogin
};
