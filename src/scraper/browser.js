'use strict';

/**
 * Offer-scrape Chromium launcher (Hostinger KVM 2 / Ubuntu).
 *
 * Root cause of "browser is already running for /tmp/fk-chrome-…":
 * Ubuntu's /usr/bin/chromium-browser is a SNAP wrapper. Snap Chromium
 * cannot use Puppeteer's custom userDataDir cleanly, so launch fails
 * even on a brand-new temp profile. Fix: use Google Chrome (deb) and
 * never pass --single-process / --no-zygote.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execSync, spawnSync } = require('child_process');
// Reviews + offer scrapers rely on stealth (navigator.webdriver removal,
// plugins/languages spoofing). Plain `puppeteer` ignores the stealth plugin,
// so prefer `puppeteer-extra` when it is installed. Verified 18 Sep 2026:
// Amazon /dp/ works but all /customer-reviews/ + /product-reviews/ URLs
// redirect to /ap/signin even with stealth — without it *everything* walls.
let puppeteer;
try {
  // eslint-disable-next-line global-require
  puppeteer = require('puppeteer-extra');
  // eslint-disable-next-line global-require
  const StealthPlugin = require('puppeteer-extra-plugin-stealth');
  puppeteer.use(StealthPlugin());
} catch (_) {
  // eslint-disable-next-line global-require
  puppeteer = require('puppeteer');
}

let ghostCursor;
try {
  // eslint-disable-next-line global-require
  ghostCursor = require('ghost-cursor');
} catch (_) {
  ghostCursor = null;
}

function getHumanCursor(page) {
  if (!page) return null;
  if (page._ghostCursor) return page._ghostCursor;
  if (ghostCursor && typeof ghostCursor.createCursor === 'function') {
    const cursor = ghostCursor.createCursor(page);
    cursor.clickAt = async function (x, y, options) {
      await cursor.moveTo({ x, y });
      await new Promise((r) => setTimeout(r, 40 + Math.random() * 60));
      await cursor.click(undefined, options);
    };
    page._ghostCursor = cursor;
    return cursor;
  }
  return {
    async click(target) {
      if (typeof target === 'string') {
        const el = await page.$(target);
        if (el) await el.click();
      } else if (target && target.click) {
        await target.click();
      } else {
        await page.mouse.down();
        await page.mouse.up();
      }
    },
    async move(target) {
      if (typeof target === 'string') {
        const el = await page.$(target);
        if (el) {
          const box = await el.boundingBox();
          if (box) await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 5 });
        }
      }
    },
    async moveTo(point) {
      if (point && point.x != null && point.y != null) {
        await page.mouse.move(point.x, point.y, { steps: 7 });
      }
    },
    async clickAt(x, y) {
      await page.mouse.move(x, y, { steps: 5 });
      await page.mouse.down();
      await page.mouse.up();
    },
  };
}

const config = require('../config');
const logger = require('../utils/logger');
const { parseProxy, resolveProxy } = require('../utils/proxyTester');

function rimrafSafe(dir) {
  if (!dir || !fs.existsSync(dir)) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (err) {
    // Chrome sometimes leaves Default/ locked for a beat after close
    setTimeout(() => {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (err2) {
        logger.warn({ err: err2.message, dir }, 'Failed to remove Chrome profile dir');
      }
    }, 1500);
  }
}

function isSnapWrapper(exePath) {
  if (!exePath || !fs.existsSync(exePath)) return false;
  try {
    const real = fs.realpathSync(exePath);
    if (/\/snap\//i.test(real)) return true;
    if (fs.statSync(exePath).isFile() && exePath.endsWith('chromium-browser')) {
      const head = fs.readFileSync(exePath, 'utf8').slice(0, 400);
      if (/snap\/bin\/chromium/i.test(head)) return true;
    }
  } catch (_) {
    /* ignore */
  }
  return false;
}

function resolveChromePath() {
  const fromEnv = process.env.PUPPETEER_EXECUTABLE_PATH || config.puppeteerExecutablePath;
  const candidates = [
    fromEnv,
    ...(process.platform === 'win32'
      ? [
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
          path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
          'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
          'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        ]
      : []),
    '/usr/bin/google-chrome-stable',
    '/usr/bin/google-chrome',
    '/opt/google/chrome/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
  ].filter(Boolean);

  for (const p of candidates) {
    if (!fs.existsSync(p)) continue;
    if (isSnapWrapper(p)) {
      logger.warn({ path: p }, 'Skipping Snap Chromium (incompatible with Puppeteer profiles)');
      continue;
    }
    process.env.PUPPETEER_EXECUTABLE_PATH = p;
    return p;
  }
  if (process.platform === 'win32' && process.env.PUPPETEER_EXECUTABLE_PATH && !fs.existsSync(process.env.PUPPETEER_EXECUTABLE_PATH)) {
    delete process.env.PUPPETEER_EXECUTABLE_PATH;
  }
  return undefined; // puppeteer bundled
}

function killOrphanChrome() {
  if (process.platform !== 'linux') return;
  try {
    execSync("pkill -9 -f 'chrome|chromium|puppeteer' || true", {
      stdio: 'ignore',
      timeout: 5000,
    });
  } catch (_) {
    /* ignore */
  }
}

function clearProfileLockFiles(dir) {
  if (!dir || !fs.existsSync(dir)) return;
  for (const name of ['SingletonLock', 'SingletonCookie', 'SingletonSocket', 'lockfile', 'DevToolsActivePort']) {
    try {
      const target = path.join(dir, name);
      if (fs.existsSync(target)) fs.unlinkSync(target);
    } catch (_) {}
  }
}

function killOrphanChromeForProfile(profileDir) {
  if (!profileDir) return;
  const resolved = path.resolve(profileDir);
  if (process.platform === 'win32') {
    try {
      const psScript = [
        "$target = $env:FDW_TARGET_PROFILE",
        "if (-not $target) { exit 0 }",
        "$procs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { ($_.Name -eq 'chrome.exe' -or $_.Name -eq 'msedge.exe') -and $_.CommandLine -and $_.CommandLine.IndexOf($target, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 }",
        "foreach ($p in $procs) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }"
      ].join('\n');
      spawnSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psScript],
        {
          env: { ...process.env, FDW_TARGET_PROFILE: resolved },
          stdio: 'ignore',
          timeout: 8000,
          windowsHide: true,
        }
      );
    } catch (_) {}
    return;
  }
  if (process.platform === 'linux') {
    try {
      const res = spawnSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8', timeout: 4000 });
      for (const line of String(res.stdout || '').split('\n')) {
        const m = line.trim().match(/^(\d+)\s+(.*)$/);
        if (!m) continue;
        if (!/chrome|chromium|msedge/i.test(m[2]) || !m[2].includes(resolved)) continue;
        try { process.kill(Number(m[1]), 'SIGKILL'); } catch (_) {}
      }
    } catch (_) {}
  }
}

function clearStaleChromeProfiles({ olderThanMs = 0 } = {}) {
  const tmpDirs = new Set([os.tmpdir()]);
  if (fs.existsSync('/var/tmp')) tmpDirs.add('/var/tmp');
  try {
    for (const tmp of tmpDirs) {
      for (const name of fs.readdirSync(tmp)) {
        if (
          !/^puppeteer_dev_chrome_profile/i.test(name) &&
          !/^fk-chrome-/i.test(name) &&
          !/^fk-test-/i.test(name)
        ) {
          continue;
        }
        const full = path.join(tmp, name);
        if (olderThanMs > 0) {
          const st = fs.statSync(full);
          if (Date.now() - st.mtimeMs < olderThanMs) continue;
        }
        rimrafSafe(full);
      }
    }
  } catch (err) {
    logger.warn({ err: err.message }, 'clearStaleChromeProfiles failed');
  }
}

async function launchBrowser({ headlessOverride = null, extraArgs = [], persistent = false, profileName = null } = {}) {
  killOrphanChrome();
  if (!persistent && !profileName) {
    clearStaleChromeProfiles();
  }

  const executablePath = resolveChromePath();
  fs.mkdirSync(config.downloadDir, { recursive: true });

  let userDataDir;
  let isPersistentDir = false;

  if (persistent || profileName) {
    const folder = profileName || 'chrome-seller-profile';
    const dataRoot = process.env.WORKER_DATA_DIR
      ? path.resolve(process.env.WORKER_DATA_DIR)
      : path.join(__dirname, '..', '..', 'data');
    userDataDir = path.join(dataRoot, folder);
    fs.mkdirSync(userDataDir, { recursive: true });
    clearProfileLockFiles(userDataDir);
    isPersistentDir = true;
  } else {
    const base = fs.existsSync('/var/tmp') ? '/var/tmp' : os.tmpdir();
    userDataDir = fs.mkdtempSync(path.join(base, 'fk-chrome-'));
  }

  const args = [
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-dev-shm-usage',
    '--disable-blink-features=AutomationControlled',
    '--disable-notifications',
    '--window-size=1366,900',
    '--lang=en-IN,en-GB,en-US',
    ...((Array.isArray(extraArgs) ? extraArgs : []).filter(Boolean)),
  ];

  const settings = require('../utils/settings');
  const dbProxy = await settings.getSetting('seller_proxy_url').catch(() => null);
  // SCRAPER_NO_PROXY=1 runs the browser on the direct connection (no proxy).
  // Useful on a trusted residential IP where datacenter proxies raise bot scores.
  const noProxy = process.env.SCRAPER_NO_PROXY === '1';
  const proxy = noProxy ? null : dbProxy || process.env.SELLER_PROXY_URL || process.env.PROXY_URL;
  let proxyAuth = null;
  let hasProxy = false;
  if (proxy) {
    const parsedProxy = await resolveProxy(proxy);
    if (parsedProxy?.server) {
      args.push(`--proxy-server=${parsedProxy.server}`);
      logger.info({ server: parsedProxy.server, hasAuth: Boolean(parsedProxy.auth), fromApi: parsedProxy.fromApi }, 'Configured proxy for Chromium');
      hasProxy = true;
    }
    if (parsedProxy?.auth) {
      proxyAuth = parsedProxy.auth;
    }
  }

  if (!isPersistentDir) {
    args.push(
      '--disable-gpu',
      '--disable-software-rasterizer',
      '--mute-audio',
      '--no-first-run'
    );
  }

  const headless = headlessOverride == null ? config.scraperHeadless : Boolean(headlessOverride);

  logger.info(
    {
      headless,
      executablePath: executablePath || 'bundled',
      userDataDir,
      persistent: isPersistentDir,
    },
    headless ? 'Launching headless Chrome' : 'Launching visible Chrome window'
  );

  const launchOpts = {
    headless: headless ? 'new' : false,
    executablePath,
    userDataDir,
    args,
    ignoreHTTPSErrors: true,
    defaultViewport: config.scraperHeadless ? { width: 1366, height: 900 } : null,
    timeout: 90_000,
  };

  function configureBrowserInstance(inst, pDir, isPersist) {
    inst._fkUserDataDir = pDir;
    inst._isPersistentDir = isPersist;
    inst._proxyAuth = proxyAuth;
    inst._hasProxy = hasProxy;
    if (proxyAuth?.username) {
      inst.on('targetcreated', async (target) => {
        try {
          if (target.type() === 'page') {
            const p = await target.page().catch(() => null);
            if (p) await p.authenticate(proxyAuth).catch(() => {});
          }
        } catch (_) {}
      });
    }
    return inst;
  }

  const tmpBase = fs.existsSync('/var/tmp') ? '/var/tmp' : os.tmpdir();
  let browser;
  try {
    browser = await puppeteer.launch(launchOpts);
  } catch (err) {
    if (isPersistentDir) {
      logger.warn({ err: err.message }, 'Persistent Chrome profile failed to launch — clearing profile locks and retrying');
      killOrphanChromeForProfile(userDataDir);
      clearProfileLockFiles(userDataDir);
      await new Promise((r) => setTimeout(r, 900));
      try {
        browser = await puppeteer.launch(launchOpts);
        return configureBrowserInstance(browser, userDataDir, true);
      } catch (err2) {
        if (/already running for|ProcessSingleton|SingletonLock|lock|in use/i.test(String(err2.message || ''))) {
          logger.warn({ err: err2.message }, 'Persistent Chrome profile still locked — launching isolated fallback profile');
          const fallbackDir = fs.mkdtempSync(path.join(tmpBase, 'fk-chrome-fallback-'));
          browser = await puppeteer.launch({ ...launchOpts, userDataDir: fallbackDir });
          configureBrowserInstance(browser, fallbackDir, false);
          browser.on('disconnected', () => rimrafSafe(fallbackDir));
          return browser;
        }
        throw err2;
      }
    }
    logger.warn({ err: err.message }, 'Chrome launch failed — kill orphans and retry once');
    rimrafSafe(userDataDir);
    killOrphanChrome();
    clearStaleChromeProfiles();
    await new Promise((r) => setTimeout(r, 800));
    const retryDir = fs.mkdtempSync(path.join(tmpBase, 'fk-chrome-'));
    try {
      browser = await puppeteer.launch({ ...launchOpts, userDataDir: retryDir });
      configureBrowserInstance(browser, retryDir, false);
      browser.on('disconnected', () => rimrafSafe(retryDir));
      return browser;
    } catch (err2) {
      rimrafSafe(retryDir);
      throw err2;
    }
  }
  configureBrowserInstance(browser, userDataDir, isPersistentDir);
  browser.on('disconnected', () => {
    if (!isPersistentDir) rimrafSafe(userDataDir);
  });
  return browser;
}

async function closeBrowser(browser) {
  if (!browser) return;
  const dir = browser._fkUserDataDir;
  const isPersistent = browser._isPersistentDir;
  try {
    if (browser.isConnected?.()) {
      await browser.close();
    }
  } catch (_) {
    try {
      const proc = browser.process?.();
      if (proc && !proc.killed) proc.kill('SIGKILL');
    } catch (_) {
      /* ignore */
    }
  }
  if (!isPersistent) {
    rimrafSafe(dir);
  }
}

async function preparePage(page) {
  try {
    const proxyAuth = page?.browser?.()?._proxyAuth;
    if (proxyAuth?.username) {
      await page.authenticate(proxyAuth).catch(() => {});
    }
  } catch (_) {}

  // Conserve proxy bandwidth: block non-essential media & fonts when proxy is active
  try {
    const hasProxy = Boolean(page?.browser?.()?._hasProxy);
    if (hasProxy) {
      await page.setRequestInterception(true).catch(() => {});
      page.on('request', (req) => {
        try {
          if (req.isInterceptResolutionHandled?.()) return;
          const type = req.resourceType();
          const url = req.url();
          // Abort fonts and media completely
          if (type === 'font' || type === 'media') {
            return req.abort().catch(() => {});
          }
          // For images: allow recaptcha and verification icons, block heavy catalog banners/photos
          if (type === 'image') {
            if (/recaptcha|gstatic|google\.com\/recaptcha|captcha|favicon/i.test(url)) {
              return req.continue().catch(() => {});
            }
            return req.abort().catch(() => {});
          }
          return req.continue().catch(() => {});
        } catch (_) {
          req.continue().catch(() => {});
        }
      });
    }
  } catch (_) {}

  try {
    const ctx = page.browserContext();
    await ctx.overridePermissions('https://seller.flipkart.com', []);
  } catch (_) {}

  try {
    await page.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, 'webdriver', {
        get: () => undefined,
      });
      window.chrome = window.chrome || {
        app: { isInstalled: false },
        runtime: {},
      };
      Object.defineProperty(navigator, 'languages', {
        get: () => ['en-IN', 'en-GB', 'en-US', 'en'],
      });
      Object.defineProperty(navigator, 'plugins', {
        get: () => [1, 2, 3, 4, 5],
      });
    });
  } catch (_) {}
}

async function restoreSession(page, session) {
  const cookies = session?.cookies_json || [];
  const localStorageData = session?.local_storage || {};

  // 1. Inject cookies first (filter out expired)
  if (Array.isArray(cookies) && cookies.length > 0) {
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
    if (sanitized.length) {
      await page.setCookie(...sanitized).catch(() => {});
    }
  }

  // 2. Pre-inject localStorage before navigation so SPA starts authenticated
  if (localStorageData && typeof localStorageData === 'object' && Object.keys(localStorageData).length > 0) {
    await page.evaluateOnNewDocument((data) => {
      for (const [k, v] of Object.entries(data)) {
        try {
          localStorage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v));
        } catch (_) {}
      }
    }, localStorageData).catch(() => {});
  }

  // 3. Navigate to seller home
  await page.goto(config.sellerHomeUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 }).catch(() => {});

  // 4. Also safely set localStorage on the current page if evaluate succeeds
  if (localStorageData && typeof localStorageData === 'object' && Object.keys(localStorageData).length > 0) {
    try {
      await page.evaluate((data) => {
        for (const [k, v] of Object.entries(data)) {
          try {
            localStorage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v));
          } catch (_) {}
        }
      }, localStorageData);
    } catch (_) {
      /* ignore context destroyed on redirect */
    }
  }
}

async function captureSession(page) {
  try {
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
      cookies = await page.cookies();
    }
    const localStorageData = await page.evaluate(() => {
      const out = {};
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        out[key] = localStorage.getItem(key);
      }
      return out;
    }).catch(() => ({}));
    return { cookies, localStorageData };
  } catch (_) {
    return { cookies: [], localStorageData: {} };
  }
}

async function detectCaptcha(page) {
  try {
    if (!page || page.isClosed?.()) return false;
    return await page.evaluate(() => {
      const iframes = Array.from(
        document.querySelectorAll('iframe[src*="recaptcha"], iframe[src*="hcaptcha"]')
      );
      for (const iframe of iframes) {
        const rect = iframe.getBoundingClientRect();
        const style = window.getComputedStyle(iframe);
        const visible =
          style.display !== 'none' &&
          style.visibility !== 'hidden' &&
          rect.width >= 100 &&
          rect.height >= 60;
        if (visible) return true;
      }

      const widgets = Array.from(
        document.querySelectorAll('.g-recaptcha, #captcha, .captcha-box, .h-captcha')
      );
      for (const el of widgets) {
        const rect = el.getBoundingClientRect();
        if (rect.width >= 100 && rect.height >= 40) return true;
      }

      const text = document.body?.innerText || '';
      return /verify you are (a )?human|unusual traffic detected|complete the captcha to continue/i.test(
        text
      );
    });
  } catch (_) {
    return false;
  }
}

module.exports = {
  launchBrowser,
  closeBrowser,
  clearStaleChromeProfiles,
  resolveChromePath,
  preparePage,
  restoreSession,
  captureSession,
  detectCaptcha,
  getHumanCursor,
  parseProxy,
};
