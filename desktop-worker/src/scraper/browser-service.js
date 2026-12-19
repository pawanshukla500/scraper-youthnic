'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const db = require('../db/db-client');
const { createSecureStore } = require('../agent/secure-store');
const { resolveDataDir, resolvePersistentBackupDir, isIsolatedDataDirOverride } = require('../utils/data-dir');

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

function normalizeProfileKey(dir) {
  const resolved = path.resolve(String(dir || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function getProfileDir(profileName = 'chrome-seller-profile') {
  const dir = path.join(resolveDataDir(), profileName);
  fs.mkdirSync(dir, { recursive: true });
  clearProfileLocks(dir);
  return dir;
}

function clearProfileLocks(dir) {
  if (!dir || !fs.existsSync(dir)) return;
  const locks = ['SingletonLock', 'SingletonCookie', 'SingletonSocket', 'lockfile', 'DevToolsActivePort'];
  for (const f of locks) {
    try {
      const p = path.join(dir, f);
      if (fs.existsSync(p)) fs.unlinkSync(p);
    } catch (_) {}
  }
}

function isBrowserLockError(err) {
  const msg = String((err && err.message) || err || '');
  return /already running for|ProcessSingleton|SingletonLock|user data directory is already in use|profile.*in use/i.test(msg);
}

/**
 * Terminate ONLY Chrome/Edge processes whose command line uses the exact target
 * userDataDir. Never touches the user's personal browser windows.
 */
function killOrphanChromeForProfile(profileDir) {
  if (!profileDir) return 0;
  const resolved = path.resolve(profileDir);
  if (process.platform === 'win32') {
    try {
      const psScript = [
        "$target = $env:FDW_TARGET_PROFILE",
        "if (-not $target) { exit 0 }",
        "$procs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { ($_.Name -eq 'chrome.exe' -or $_.Name -eq 'msedge.exe') -and $_.CommandLine -and $_.CommandLine.IndexOf($target, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 }",
        "$count = 0",
        "foreach ($p in $procs) { try { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue; $count++ } catch {} }",
        "Write-Output $count"
      ].join('\n');
      const res = spawnSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psScript],
        {
          env: { ...process.env, FDW_TARGET_PROFILE: resolved },
          encoding: 'utf8',
          timeout: 8000,
          windowsHide: true,
        }
      );
      return Number(String(res.stdout || '').trim()) || 0;
    } catch (_) {
      return 0;
    }
  }
  if (process.platform === 'linux') {
    try {
      const res = spawnSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8', timeout: 4000 });
      const lines = String(res.stdout || '').split('\n');
      let killed = 0;
      for (const line of lines) {
        const m = line.trim().match(/^(\d+)\s+(.*)$/);
        if (!m) continue;
        const pid = Number(m[1]);
        const args = m[2];
        if (!/chrome|chromium|msedge/i.test(args)) continue;
        if (!args.includes(resolved)) continue;
        try {
          process.kill(pid, 'SIGKILL');
          killed += 1;
        } catch (_) {}
      }
      return killed;
    } catch (_) {
      return 0;
    }
  }
  return 0;
}

function getStorageDirs() {
  const dirs = [];
  const dataDir = resolveDataDir();
  dirs.push(dataDir);
  dirs.push(path.join(dataDir, 'sessions'));

  // When tests set an isolated WORKER_DATA_DIR, stay isolated inside it.
  if (!isIsolatedDataDirOverride()) {
    const backupDir = resolvePersistentBackupDir();
    if (backupDir) dirs.push(backupDir);
    if (process.env.APPDATA) {
      dirs.push(path.join(process.env.APPDATA, 'FlipkartScraperWorker'));
    }
    const programData = process.env.ProgramData || (process.platform === 'win32' ? 'C:\\ProgramData' : null);
    if (programData) {
      dirs.push(path.join(programData, 'FlipkartScraperWorker'));
    }
  }

  try {
    dirs.push(getProfileDir());
  } catch (_) {}

  return [...new Set(dirs.filter(Boolean).map((d) => path.resolve(d)))];
}

function isPlaceholderCredential(email, password) {
  return /^seller@local$/i.test(String(email || '').trim()) || String(password || '').trim() === 'local';
}

function getFlipkartLoginCredentials() {
  const dirsToCheck = [resolveDataDir()];
  const backupDir = resolvePersistentBackupDir();
  if (backupDir) dirsToCheck.push(backupDir);

  for (const dir of dirsToCheck) {
    try {
      const store = createSecureStore({ dataDir: dir });
      const all = store.load('marketplace-credentials');
      const fk = all && all.flipkart;
      if (fk && fk.email && fk.password && !isPlaceholderCredential(fk.email, fk.password)) {
        return {
          email: String(fk.email).trim(),
          password: String(fk.password),
          pricePhone: String(fk.pricePhone || '').trim(),
          source: dir,
        };
      }
    } catch (_) {}
  }

  const envEmail = String(process.env.FLIPKART_EMAIL || '').trim();
  const envPass = String(process.env.FLIPKART_PASSWORD || '');
  if (envEmail && envPass && !isPlaceholderCredential(envEmail, envPass)) {
    return {
      email: envEmail,
      password: envPass,
      pricePhone: String(process.env.FLIPKART_PRICE_PHONE || '').trim(),
      source: 'env',
    };
  }
  return { email: '', password: '', pricePhone: String(process.env.FLIPKART_PRICE_PHONE || '').trim(), source: null };
}

function saveSessionToFile(sessionData) {
  const savedLocations = [];
  const dirs = getStorageDirs();

  for (const dir of dirs) {
    try {
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }

      if (path.basename(dir).toLowerCase() === 'sessions') {
        const mpFile = path.join(dir, 'flipkart.json');
        fs.writeFileSync(mpFile, JSON.stringify({
          marketplace: 'flipkart',
          accountKey: 'default',
          sellerEmail: sessionData.sellerEmail || null,
          savedAt: sessionData.savedAt,
          cookies: sessionData.cookies || [],
          localStorage: sessionData.localStorage || {},
          userAgent: sessionData.userAgent || null,
        }, null, 2), 'utf8');
        savedLocations.push(mpFile);
        continue;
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
  const fileNames = ['flipkart.json', 'flipkart-session.json', 'flipkart-session-cookies.json'];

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
            const rawEmail = parsed.sellerEmail && !isPlaceholderCredential(parsed.sellerEmail, '') ? parsed.sellerEmail : null;
            return {
              cookies: parsed.cookies,
              localStorage: parsed.localStorage || {},
              source: fullPath,
              savedAt: parsed.savedAt || null,
              sellerEmail: rawEmail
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
let activeLoginLaunchPromise = null;
const activeProfileBrowsers = new Map();

async function closeResilientBrowser(browser) {
  if (!browser) return;
  const profileKey = browser._fkProfileKey || null;
  const tempDir = browser._fkTempProfileDir || null;
  try {
    if (typeof browser.isConnected === 'function' ? browser.isConnected() : true) {
      await Promise.race([browser.close().catch(() => {}), sleep(3500)]);
    }
  } catch (_) {}
  try {
    const proc = typeof browser.process === 'function' ? browser.process() : null;
    if (proc && !proc.killed) {
      try { proc.kill('SIGKILL'); } catch (_) {}
    }
  } catch (_) {}
  if (profileKey && activeProfileBrowsers.get(profileKey) === browser) {
    activeProfileBrowsers.delete(profileKey);
  }
  if (activeLoginBrowser === browser) {
    activeLoginBrowser = null;
  }
  if (tempDir) {
    setTimeout(() => {
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (_) {}
    }, 500);
  }
}

async function closeActiveLoginBrowser({ harvestFirst = true, notify } = {}) {
  const browser = activeLoginBrowser;
  if (!browser) return false;
  if (harvestFirst) {
    try {
      const pages = typeof browser.pages === 'function' ? await browser.pages().catch(() => []) : [];
      for (const page of pages) {
        if (page && !page.isClosed() && await checkIsLoggedIn(page)) {
          await syncSessionCookies(page, notify).catch(() => {});
          break;
        }
      }
    } catch (_) {}
  }
  await closeResilientBrowser(browser);
  await sleep(450);
  return true;
}

/**
 * Launch Chrome/Edge cleanly on a persistent profileDir without crashing on
 * `"The browser is already running for ..."` errors:
 * 1. Gracefully releases our own open login/tracked browser on the same profile.
 * 2. Removes stale Singleton* lockfiles left behind by crashes.
 * 3. On a lock collision, kills ONLY orphan Chrome processes holding that
 *    exact profileDir (never user personal Chrome) and retries once.
 * 4. If the profile directory is still locked by an external browser window,
 *    falls back seamlessly to an isolated temp userDataDir (cookies are then
 *    restored via restoreSessionCookies / marketplaceAuth).
 */
async function launchResilientBrowser({
  profileDir,
  headless = false,
  browserPath = resolveBrowserPath(),
  defaultViewport = null,
  timeout = 90000,
  args = [],
  notify,
} = {}) {
  if (!browserPath) {
    throw new Error('Google Chrome or Microsoft Edge was not found on this computer.');
  }

  const resolvedProfile = profileDir ? path.resolve(profileDir) : getProfileDir();
  const profileKey = normalizeProfileKey(resolvedProfile);

  if (activeLoginBrowser && normalizeProfileKey(activeLoginBrowser._fkProfileDir || resolvedProfile) === profileKey) {
    if (notify) notify('Closing active login Chrome window before starting scraper cleanly...');
    await closeActiveLoginBrowser({ harvestFirst: true, notify });
  }

  const tracked = activeProfileBrowsers.get(profileKey);
  if (tracked && tracked !== activeLoginBrowser) {
    await closeResilientBrowser(tracked);
    await sleep(400);
  }

  fs.mkdirSync(resolvedProfile, { recursive: true });
  clearProfileLocks(resolvedProfile);

  const launchOpts = {
    headless: headless ? 'new' : false,
    executablePath: browserPath,
    userDataDir: resolvedProfile,
    defaultViewport,
    timeout,
    args,
  };

  const trackBrowser = (inst, pDir, tempDir = null) => {
    const key = normalizeProfileKey(pDir);
    inst._fkProfileDir = pDir;
    inst._fkProfileKey = key;
    inst._fkTempProfileDir = tempDir;
    activeProfileBrowsers.set(key, inst);
    inst.on('disconnected', () => {
      if (activeProfileBrowsers.get(key) === inst) {
        activeProfileBrowsers.delete(key);
      }
      if (activeLoginBrowser === inst) {
        activeLoginBrowser = null;
      }
      if (tempDir) {
        setTimeout(() => {
          try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (_) {}
        }, 500);
      }
    });
    return inst;
  };

  try {
    const browser = await puppeteerExtra.launch(launchOpts);
    return trackBrowser(browser, resolvedProfile, null);
  } catch (err) {
    if (!isBrowserLockError(err)) throw err;

    if (notify) notify(`Chrome profile lock detected for ${path.basename(resolvedProfile)} — clearing orphan lock and retrying...`);
    killOrphanChromeForProfile(resolvedProfile);
    await sleep(650);
    clearProfileLocks(resolvedProfile);

    try {
      const retried = await puppeteerExtra.launch(launchOpts);
      return trackBrowser(retried, resolvedProfile, null);
    } catch (err2) {
      if (!isBrowserLockError(err2)) throw err2;

      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fk-chrome-worker-'));
      if (notify) notify('Profile still locked by an external browser — using isolated Chrome profile with restored cookies.');
      const fallback = await puppeteerExtra.launch({ ...launchOpts, userDataDir: tempDir });
      return trackBrowser(fallback, tempDir, tempDir);
    }
  }
}

async function launchLoginWindow({ onStatus } = {}) {
  if (activeLoginLaunchPromise) {
    return activeLoginLaunchPromise;
  }

  const run = async () => {
    const notify = (msg) => { if (typeof onStatus === 'function') onStatus(msg); };

    const browserPath = resolveBrowserPath();
    if (!browserPath) {
      throw new Error('Google Chrome or Microsoft Edge was not found on this computer.');
    }

    const profileDir = getProfileDir();
    notify('Launching browser for Flipkart Seller Hub login...');

    if (activeLoginBrowser) {
      await closeActiveLoginBrowser({ harvestFirst: false, notify });
    }

    const browser = await launchResilientBrowser({
      profileDir,
      headless: false,
      browserPath,
      defaultViewport: null,
      args: [
        '--start-maximized',
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-notifications',
        '--disable-blink-features=AutomationControlled',
      ],
      notify,
    });

    activeLoginBrowser = browser;

    const pages = await browser.pages();
    const page = pages[0] || (await browser.newPage());

    notify('Opening https://seller.flipkart.com ...');
    await restoreSessionCookies(page, notify);

    await page.goto('https://seller.flipkart.com', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    await sleep(2500);

    const scheduleAutoClose = () => {
      setTimeout(() => {
        if (activeLoginBrowser === browser) {
          notify('Flipkart session saved — closing login Chrome window cleanly so scrapers can run.');
          closeResilientBrowser(browser).catch(() => {});
        }
      }, 1500);
    };

    const loggedIn = await checkIsLoggedIn(page);
    if (loggedIn) {
      notify('Already logged in from persistent session! Refreshing saved cookies...');
      await syncSessionCookies(page, notify);
      scheduleAutoClose();
      return { loggedIn: true, message: 'Existing session active.' };
    }

    notify('Attempting automatic human-like login with saved credentials...');
    try {
      await performHumanLogin(page, notify);
    } catch (err) {
      notify(`Auto-login attempt warning: ${err.message}. Proceeding to monitor for login...`);
    }

    notify('Waiting for Flipkart login completion (complete OTP / CAPTCHA on the opened browser if requested)...');

    const startTime = Date.now();
    const maxWaitMs = 15 * 60 * 1000;

    return new Promise((resolve, reject) => {
      const timer = setInterval(async () => {
        try {
          if (!browser.isConnected()) {
            clearInterval(timer);
            if (activeLoginBrowser === browser) activeLoginBrowser = null;
            notify('Login window was closed by user.');
            resolve({ loggedIn: false, message: 'Browser closed by user.' });
            return;
          }

          const isAuth = await checkIsLoggedIn(page);
          if (isAuth) {
            clearInterval(timer);
            notify('Flipkart Seller Hub Login Detected! Syncing all domain cookies...');
            await syncSessionCookies(page, notify);
            scheduleAutoClose();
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
  };

  activeLoginLaunchPromise = run().finally(() => {
    activeLoginLaunchPromise = null;
  });
  return activeLoginLaunchPromise;
}

async function captureFlipkartCookies(page) {
  let cookies = [];
  let cdp = null;
  try {
    const target = typeof page.target === 'function' ? page.target() : null;
    if (target && typeof target.createCDPSession === 'function') {
      cdp = await target.createCDPSession();
      const res = await cdp.send('Network.getAllCookies');
      const all = Array.isArray(res && res.cookies) ? res.cookies : [];
      const fkCookies = all.filter((c) => c && c.domain && /flipkart\.com/i.test(c.domain));
      if (fkCookies.length > 0) cookies = fkCookies;
    }
  } catch (_) {} finally {
    if (cdp) { try { await cdp.detach(); } catch (_) {} }
  }
  if (!cookies.length) {
    try { cookies = await page.cookies(); } catch (_) {}
  }
  return cookies || [];
}

async function syncSessionCookies(page, notify) {
  try {
    const cookies = await captureFlipkartCookies(page);
    let localStorageData = {};
    let userAgent = null;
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
    try {
      userAgent = await page.evaluate(() => navigator.userAgent);
    } catch (_) {}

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

    const creds = getFlipkartLoginCredentials();
    const rawDetected = detectedEmail && !isPlaceholderCredential(detectedEmail, '') ? detectedEmail : null;
    const sellerEmail = rawDetected || creds.email || 'flipkart-seller';
    const sessionPayload = {
      sellerEmail,
      savedAt: new Date().toISOString(),
      cookieCount: cookies.length,
      cookies,
      localStorage: localStorageData,
      userAgent,
    };

    // 1. Save to all available application files (unified data/, LocalAppData, etc.)
    const savedFiles = saveSessionToFile(sessionPayload);

    // 2. Persist to PostgreSQL (both legacy seller_sessions & marketplace_sessions)
    const cookiesJson = JSON.stringify(cookies);
    const storageJson = JSON.stringify(localStorageData);

    const accounts = ['desktop-manual-session'];
    if (sellerEmail && sellerEmail !== 'desktop-manual-session' && !isPlaceholderCredential(sellerEmail, '')) {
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
      ).catch(() => {});
    }

    await db.query(
      `INSERT INTO marketplace_sessions
         (marketplace, account_key, cookies_json, local_storage, user_agent, state, login_method, fail_count, next_attempt_at, last_error, last_login_at, last_validated_at, updated_at)
       VALUES ('flipkart', 'default', $1::jsonb, $2::jsonb, $3, 'valid', 'manual', 0, NULL, NULL, now(), now(), now())
       ON CONFLICT (marketplace, account_key) DO UPDATE SET
         cookies_json = EXCLUDED.cookies_json,
         local_storage = CASE WHEN EXCLUDED.local_storage = '{}'::jsonb THEN marketplace_sessions.local_storage ELSE EXCLUDED.local_storage END,
         user_agent = COALESCE(EXCLUDED.user_agent, marketplace_sessions.user_agent),
         state = 'valid',
         login_method = COALESCE(marketplace_sessions.login_method, 'manual'),
         fail_count = 0,
         next_attempt_at = NULL,
         last_error = NULL,
         last_login_at = now(),
         last_validated_at = now(),
         updated_at = now()`,
      [cookiesJson, storageJson, userAgent || null]
    ).catch(() => {});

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

    const fileSession = loadSavedSessionFile();
    if (fileSession && Array.isArray(fileSession.cookies) && fileSession.cookies.length > 0) {
      cookies = fileSession.cookies;
      localStorageData = fileSession.localStorage || {};
      sourceLabel = `local application file (${path.basename(fileSession.source)})`;
    }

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
      } catch (_) {}
    }

    if (!cookies.length) {
      if (notify) notify('No saved persistent session cookies found in application files or database.');
      return { restored: false, count: 0 };
    }

    const now = Date.now() / 1000;
    const sanitized = cookies
      .filter((c) => c && c.name && (!c.expires || c.expires <= 0 || c.expires > now))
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

    return { restored: sanitized.length > 0, count: sanitized.length, source: sourceLabel };
  } catch (err) {
    if (notify) notify(`Warning restoring cookies: ${err.message}`);
    return { restored: false, count: 0, error: err.message };
  }
}

async function checkSavedLoginState() {
  const creds = getFlipkartLoginCredentials();
  const credentialsConfigured = Boolean(creds.email && creds.password);

  const fileSession = loadSavedSessionFile();
  if (fileSession && fileSession.cookies && fileSession.cookies.length > 0) {
    const expiries = fileSession.cookies.map((c) => c.expires).filter((e) => typeof e === 'number' && e > 0);
    const expiresAt = expiries.length ? new Date(Math.max(...expiries) * 1000).toISOString() : null;
    const email = (fileSession.sellerEmail && !isPlaceholderCredential(fileSession.sellerEmail, ''))
      ? fileSession.sellerEmail
      : (creds.email || null);
    return {
      isLoggedIn: true,
      loggedIn: true,
      lastLogin: fileSession.savedAt || new Date().toISOString(),
      email,
      source: fileSession.source,
      cookieCount: fileSession.cookies.length,
      expiresAt,
      credentialsConfigured,
      reason: 'cookies_saved',
    };
  }

  try {
    const mpRes = await db.query(
      `SELECT state, last_login_at, last_validated_at, updated_at, COALESCE(jsonb_array_length(cookies_json), 0) AS cookie_count
       FROM marketplace_sessions
       WHERE marketplace = 'flipkart' AND state = 'valid'
       ORDER BY updated_at DESC LIMIT 1`
    );
    if (mpRes.rows.length && Number(mpRes.rows[0].cookie_count || 0) > 0) {
      return {
        isLoggedIn: true,
        loggedIn: true,
        lastLogin: mpRes.rows[0].last_validated_at || mpRes.rows[0].last_login_at || mpRes.rows[0].updated_at,
        email: creds.email || null,
        source: 'PostgreSQL marketplace_sessions',
        cookieCount: Number(mpRes.rows[0].cookie_count || 0),
        expiresAt: null,
        credentialsConfigured,
        reason: 'db_session',
      };
    }
  } catch (_) {}

  try {
    const res = await db.query(
      `SELECT seller_email, is_logged_in, last_login_at, updated_at, COALESCE(jsonb_array_length(cookies_json), 0) AS cookie_count
       FROM seller_sessions
       WHERE is_logged_in = true
       ORDER BY updated_at DESC LIMIT 1`
    );
    if (res.rows.length && res.rows[0].is_logged_in) {
      const dbEmail = isPlaceholderCredential(res.rows[0].seller_email, '') ? (creds.email || null) : res.rows[0].seller_email;
      return {
        isLoggedIn: true,
        loggedIn: true,
        lastLogin: res.rows[0].last_login_at || res.rows[0].updated_at,
        email: dbEmail,
        source: 'PostgreSQL seller_sessions',
        cookieCount: Number(res.rows[0].cookie_count || 0),
        expiresAt: null,
        credentialsConfigured,
        reason: 'db_session',
      };
    }
  } catch (_) {}

  return {
    isLoggedIn: false,
    loggedIn: false,
    lastLogin: null,
    email: creds.email || null,
    cookieCount: 0,
    expiresAt: null,
    credentialsConfigured,
    reason: credentialsConfigured ? 'credentials_saved_no_cookies' : 'not_signed_in',
  };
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

  if (userDataDir) {
    return launchResilientBrowser({
      profileDir: userDataDir,
      headless,
      browserPath,
      defaultViewport: { width: 1280, height: 800 },
      args,
    });
  }

  return puppeteerExtra.launch({
    headless: headless ? 'new' : false,
    executablePath: browserPath,
    args,
  });
}

async function performHumanLogin(page, notify) {
  const creds = getFlipkartLoginCredentials();
  const email = creds.email;
  const password = creds.password;

  if (!email || !password) {
    if (notify) {
      notify('Flipkart credentials not configured yet (Manual Login Mode). Sign in via the opened Chrome window, or save your Flipkart email & password in the Seller Session tab for hands-free login.');
    }
    return;
  }

  if (notify) notify(`Attempting login assistance for: ${email}...`);
  await sleep(1500);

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

  try {
    await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button, input[type="submit"], [role="button"]'));
      const nextBtn = btns.find((b) => /next|continue|proceed/i.test((b.innerText || b.value || '').trim()));
      if (nextBtn) nextBtn.click();
    });
  } catch (_) {}

  await sleep(2000);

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
  launchResilientBrowser,
  closeResilientBrowser,
  closeActiveLoginBrowser,
  clearProfileLocks,
  killOrphanChromeForProfile,
  isBrowserLockError,
  getFlipkartLoginCredentials,
  checkSavedLoginState,
  createHeadlessBrowser,
  checkIsLoggedIn,
  captureFlipkartCookies,
  syncSessionCookies,
  restoreSessionCookies,
  performHumanLogin
};
