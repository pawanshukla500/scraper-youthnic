'use strict';

/**
 * Flipkart.com customer selling price via Chromium.
 * One dedicated login tab stays open; PRICE_WORKERS scrape tabs share the session.
 */

const fs = require('fs');
const puppeteer = require('puppeteer');
const config = require('../config');
const logger = require('../utils/logger');

const PRICE_BLOCK_RE =
  /"fsp"\s*:\s*(?<fsp>\d+)\s*,\s*"finalPrice"\s*:\s*(?<final>\d+)\s*,\s*"mrp"\s*:\s*(?<mrp>\d+)/;
const FSP_ONLY_RE = /"fsp"\s*:\s*(\d+)/;
const FINAL_PRICE_RE = /"finalPrice"\s*:\s*(\d+)/;
const SCHEMA_PRICE_RE = /"price"\s*:\s*(\d+(?:\.\d+)?)\s*,\s*"priceCurrency"\s*:\s*"INR"/i;

const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const RECYCLE_EVERY = Math.max(40, Number(process.env.PRICE_BROWSER_RECYCLE_EVERY || 100));

function buildProductUrl(fsn, listingId) {
  const base =
    process.env.FLIPKART_PRODUCT_URL_TEMPLATE || 'https://www.flipkart.com/product/p/itm';
  const u = new URL(base);
  u.searchParams.set('pid', fsn);
  u.searchParams.set('marketplace', 'FLIPKART');
  u.searchParams.set('lid', listingId);
  return u.toString();
}

function parsePriceFromHtml(body) {
  const m0 = SCHEMA_PRICE_RE.exec(body);
  if (m0) {
    const n = Number(m0[1]);
    if (Number.isFinite(n) && n > 0) return n;
  }
  const m = PRICE_BLOCK_RE.exec(body);
  if (m) return Number(m.groups.fsp);
  const m2 = FSP_ONLY_RE.exec(body);
  if (m2) return Number(m2[1]);
  const m3 = FINAL_PRICE_RE.exec(body);
  if (m3) return Number(m3[1]);
  return null;
}

async function extractPriceFromPage(page) {
  return page.evaluate(() => {
    const scripts = Array.from(document.querySelectorAll('script[type="application/ld+json"]'));
    for (const s of scripts) {
      try {
        const data = JSON.parse(s.textContent || '');
        const list = Array.isArray(data) ? data : [data];
        for (const item of list) {
          const offers = item?.offers;
          const offerList = Array.isArray(offers) ? offers : offers ? [offers] : [];
          for (const o of offerList) {
            const p = Number(o?.price);
            if (Number.isFinite(p) && p > 0) return p;
          }
        }
      } catch (_) {
        /* ignore */
      }
    }
    const nodes = document.querySelectorAll('div[class*="price"], span[class*="price"], div, span');
    for (const el of nodes) {
      const t = (el.textContent || '').trim();
      const m = /^₹\s*([\d,]+(?:\.\d+)?)$/.exec(t);
      if (!m) continue;
      const n = Number(m[1].replace(/,/g, ''));
      if (Number.isFinite(n) && n > 0 && n < 10_000_000) return n;
    }
    return null;
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function workerPauseMs() {
  const lo = Number(process.env.PRICE_WORKER_PAUSE_MS_MIN || 180);
  const hi = Number(process.env.PRICE_WORKER_PAUSE_MS_MAX || 400);
  return lo + Math.random() * Math.max(0, hi - lo);
}

function chromePath() {
  const fromEnv = process.env.PUPPETEER_EXECUTABLE_PATH || config.puppeteerExecutablePath;
  const candidates = [
    fromEnv,
    '/usr/bin/google-chrome-stable',
    '/usr/bin/google-chrome',
    '/opt/google/chrome/google-chrome',
    '/usr/bin/chromium-browser',
    '/usr/bin/chromium',
  ].filter(Boolean);
  for (const p of candidates) {
    if (!p || !fs.existsSync(p)) continue;
    // Skip snap wrapper script
    try {
      if (/\/snap\//i.test(fs.realpathSync(p))) continue;
      if (p.endsWith('chromium-browser')) {
        const head = fs.readFileSync(p, 'utf8').slice(0, 200);
        if (/snap\/bin\/chromium/i.test(head)) continue;
      }
    } catch (_) {
      /* ignore */
    }
    return p;
  }
  return undefined;
}

function isDeadBrowserError(msg) {
  return /connection closed|target closed|session closed|browser.*closed/i.test(
    String(msg || '')
  );
}

class PriceBrowserSession {
  constructor() {
    this.browser = null;
    this.loginPage = null;
    this.pages = [];
    this.pageLocks = [];
    this.pageCount = 1;
    this.navCount = 0;
    this.consecutiveFail = 0;
    this.launchLock = Promise.resolve();
    this.closed = false;
    this.loggedIn = false;
    this.isRecycling = false;
    this.loginHooks = null;
    this.previewTimer = null;
    this.onPreview = null;
  }

  setPreviewHandler(fn) {
    this.onPreview = typeof fn === 'function' ? fn : null;
  }

  stopPreviewLoop() {
    if (this.previewTimer) {
      clearInterval(this.previewTimer);
      this.previewTimer = null;
    }
  }

  startPreviewLoop(page, intervalMs = 4000) {
    this.stopPreviewLoop();
    if (!page || !this.onPreview) return;
    const tick = async () => {
      try {
        if (!page || page.isClosed?.()) return;
        const image = await page.screenshot({
          encoding: 'base64',
          type: 'jpeg',
          quality: 50,
          fullPage: false,
        });
        if (image) this.onPreview(image);
      } catch (_) {
        /* ignore */
      }
    };
    tick();
    this.previewTimer = setInterval(tick, intervalMs);
  }

  async start(pageCount = 1, loginHooks = null) {
    // Cap parallel scrape tabs (each ~300–500MB). Override with PRICE_WORKERS_MAX.
    const maxPages = Number(process.env.PRICE_WORKERS_MAX || config.priceWorkers || 1);
    this.pageCount = Math.max(1, Math.min(4, maxPages, pageCount));
    this.closed = false;
    this.loginHooks = loginHooks;
    await this._launch();
  }

  async _launch() {
    await this._killBrowser();
    const executablePath = chromePath();
    const args = [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-default-apps',
      '--disable-sync',
      '--metrics-recording-only',
      '--mute-audio',
      '--no-first-run',
      '--disable-blink-features=AutomationControlled',
      '--window-size=1280,800',
      '--js-flags=--max-old-space-size=256',
    ];

    logger.info(
      { executablePath: executablePath || 'bundled', pages: this.pageCount },
      'Launching Chromium for Flipkart.com price scrape'
    );

    this.browser = await puppeteer.launch({
      headless: 'new',
      executablePath,
      args,
      defaultViewport: { width: 1280, height: 800 },
    });

    this.browser.on('disconnected', () => {
      logger.warn('Chromium disconnected');
      this.browser = null;
      this.loginPage = null;
      this.pages = [];
    });

    // Login tab first (no heavy request blocking — OTP UI needs styles/scripts)
    this.loginPage = await this._newPage({ blockHeavy: false, warm: false });
    this.loggedIn = false;
    if (this.loginHooks && !this.isRecycling) {
      const hooks = { ...this.loginHooks };
      if (this.onPreview && !hooks.onPreview) {
        hooks.onPreview = async (image) => this.onPreview(image);
      }
      const { ensureFlipkartLogin } = require('./flipkart-login');
      // Stream live preview during login / OTP wait
      this.startPreviewLoop(this.loginPage, 3500);
      try {
        const loginRes = await ensureFlipkartLogin(this.loginPage, hooks);
        this.loggedIn = Boolean(loginRes && loginRes.loggedIn);
        if (!this.loggedIn) {
          logger.warn(
            { via: loginRes?.via, reason: loginRes?.reason },
            'Flipkart.com login not active — proceeding without login'
          );
          if (typeof hooks.onLoginSkipped === 'function') {
            await hooks.onLoginSkipped(loginRes?.reason || loginRes?.via || 'not_logged_in');
          }
        }
      } catch (loginErr) {
        logger.warn(
          { err: loginErr.message },
          'Flipkart.com login error — proceeding without login'
        );
        this.loggedIn = false;
        if (typeof hooks.onLoginSkipped === 'function') {
          await hooks.onLoginSkipped(loginErr.message);
        }
      }
      // Park login tab on homepage so session stays warm; keep preview loop
      await this.loginPage
        .goto('https://www.flipkart.com/', { waitUntil: 'domcontentloaded', timeout: 45_000 })
        .catch(() => {});
      this.startPreviewLoop(this.loginPage, 8000);
    } else if (this.isRecycling && this.loginPage) {
      // During recycle, only restore cookies if present without blocking on OTP
      try {
        const { restoreCookies, isLoggedIn } = require('./flipkart-login');
        const restored = await restoreCookies(this.loginPage);
        if (restored) {
          this.loggedIn = await isLoggedIn(this.loginPage);
        }
      } catch (_) {}
    }

    this.pages = [];
    this.pageLocks = Array.from({ length: this.pageCount }, () => Promise.resolve());
    for (let i = 0; i < this.pageCount; i++) {
      this.pages[i] = await this._newPage({ blockHeavy: true, warm: true });
    }
    this.navCount = 0;
  }

  async _newPage({ blockHeavy = true, warm = true } = {}) {
    if (!this.browser) throw new Error('Browser not launched');
    const page = await this.browser.newPage();
    await page.setUserAgent(process.env.FLIPKART_PRICE_UA || DEFAULT_UA);
    await page.setExtraHTTPHeaders({ 'Accept-Language': 'en-IN,en;q=0.9' });
    if (!blockHeavy) {
      try {
        const { applyStealth } = require('./flipkart-login');
        await applyStealth(page);
      } catch (_) {
        /* ignore */
      }
    }
    if (blockHeavy) {
      await page.setRequestInterception(true);
      page.on('request', (req) => {
        const type = req.resourceType();
        if (type === 'image' || type === 'media' || type === 'font' || type === 'stylesheet') {
          req.abort().catch(() => {});
        } else {
          req.continue().catch(() => {});
        }
      });
    }
    if (warm) {
      try {
        await page.goto('https://www.flipkart.com/', {
          waitUntil: 'domcontentloaded',
          timeout: 45_000,
        });
        await sleep(250);
      } catch (err) {
        logger.warn({ err: err.message }, 'Price browser warm-up failed');
      }
    }
    return page;
  }

  async _killBrowser() {
    const b = this.browser;
    this.browser = null;
    this.loginPage = null;
    this.pages = [];
    if (!b) return;
    try {
      await b.close();
    } catch (_) {
      /* ignore */
    }
  }

  async restart(reason) {
    const run = async () => {
      logger.warn({ reason }, 'Recycling Chromium for price scrape');
      this.isRecycling = true;
      // Persist cookies before kill if login tab still alive
      if (this.loginPage) {
        try {
          const { saveCookies } = require('./flipkart-login');
          await saveCookies(this.loginPage);
        } catch (_) {
          /* ignore */
        }
      }
      try {
        await this._launch();
      } finally {
        this.isRecycling = false;
      }
    };
    this.launchLock = this.launchLock.then(run, run);
    await this.launchLock;
  }

  async _ensurePage(idx) {
    await this.launchLock;
    if (this.closed) throw new Error('Price browser closed');
    if (!this.browser || !this.pages[idx]) {
      await this.restart('missing_browser');
    }
    await this.launchLock;
    const page = this.pages[idx];
    if (!page) {
      throw new Error('Price page unavailable after browser restart');
    }
    return page;
  }

  async withPage(pageIndex, fn) {
    if (this.closed) throw new Error('Price browser closed');
    const idx = Math.max(0, Math.min(Math.max(this.pageCount, 1) - 1, Number(pageIndex) || 0));

    const run = async () => {
      let page = await this._ensurePage(idx);
      if (this.navCount > 0 && this.navCount % RECYCLE_EVERY === 0) {
        await this.restart(`every_${RECYCLE_EVERY}`);
        page = await this._ensurePage(idx);
      }
      try {
        this.navCount += 1;
        return await fn(page);
      } catch (err) {
        const msg = String(err?.message || err);
        const browserAlive = Boolean(this.browser && (typeof this.browser.isConnected !== 'function' || this.browser.isConnected()));
        if (!browserAlive || isDeadBrowserError(msg)) {
          await this.restart(msg.slice(0, 120));
          page = await this._ensurePage(idx);
          this.navCount += 1;
          return await fn(page);
        }
        // If only the individual tab crashed or detached, recreate this tab only!
        if (page.isClosed?.() || /detached frame|Target closed|reading 'goto'/i.test(msg)) {
          try {
            if (!page.isClosed?.()) await page.close().catch(() => {});
            this.pages[idx] = await this._newPage({ blockHeavy: true, warm: false });
            page = this.pages[idx];
            return await fn(page);
          } catch (_) {
            await this.restart(msg.slice(0, 120));
            page = await this._ensurePage(idx);
            return await fn(page);
          }
        }
        throw err;
      }
    };

    if (!this.pageLocks[idx]) this.pageLocks[idx] = Promise.resolve();
    const prev = this.pageLocks[idx];
    let release;
    this.pageLocks[idx] = new Promise((r) => {
      release = r;
    });
    await prev;
    try {
      return await run();
    } finally {
      release();
    }
  }

  async close() {
    this.closed = true;
    this.stopPreviewLoop();
    await this._killBrowser();
  }
}

async function fetchSellingPriceWithPage(page, fsn, listingId, session, { timeoutMs = 28_000 } = {}) {
  const url = buildProductUrl(fsn, listingId);
  let res = null;
  try {
    res = await page.goto(url, {
      waitUntil: 'domcontentloaded',
      timeout: timeoutMs,
    });
  } catch (navErr) {
    if (/detached|Execution context was destroyed/i.test(navErr.message)) {
      await sleep(400);
      try {
        res = await page.goto(url, {
          waitUntil: 'domcontentloaded',
          timeout: timeoutMs,
        });
      } catch (retryErr) {
        throw retryErr;
      }
    } else {
      throw navErr;
    }
  }
  const status = res ? res.status() : 0;
  await sleep(Number(process.env.PRICE_NAV_SETTLE_MS || 200));

  let body = '';
  try {
    body = await page.content();
  } catch (_) {
    body = '';
  }

  if (status === 529 || /site is overloaded/i.test(body)) {
    session.consecutiveFail += 1;
    if (session.consecutiveFail >= 4) {
      await sleep(90_000);
      await session.restart('HTTP529_streak');
      session.consecutiveFail = 0;
    }
    return { ok: false, status: 'error', error: 'ERR:HTTP529' };
  }

  if (status && status >= 400) {
    return { ok: false, status: 'error', error: `ERR:HTTP${status}` };
  }

  if (!body || body.length < 5000) {
    await sleep(900);
    try {
      body = await page.content();
    } catch (_) {
      /* keep previous */
    }
  }

  let price = parsePriceFromHtml(body);
  if (price == null) {
    try {
      price = await extractPriceFromPage(page);
    } catch (_) {
      price = null;
    }
  }

  if (price != null && Number.isFinite(price) && price > 0) {
    session.consecutiveFail = 0;
    return { ok: true, price };
  }

  const low = body.toLowerCase();
  if (low.includes('currently unavailable') || low.includes('sold out')) {
    return { ok: false, status: 'unavailable', error: 'UNAVAILABLE' };
  }
  if (body.length < 2000) {
    return { ok: false, status: 'error', error: 'ERR:SHORT_BODY' };
  }
  return { ok: false, status: 'error', error: 'ERR:no_price_in_html' };
}

async function fetchSellingPrice(fsn, listingId, session, pageIndex = 0) {
  try {
    return await session.withPage(pageIndex, async (page) =>
      fetchSellingPriceWithPage(page, fsn, listingId, session)
    );
  } catch (err) {
    const msg = err.name === 'TimeoutError' ? 'TIMEOUT' : err.message || 'NavError';
    return { ok: false, status: 'error', error: `ERR:${msg}`.slice(0, 180) };
  }
}

class CookieJar {
  constructor() {
    this.map = new Map();
  }
  header() {
    return '';
  }
  mergeFromResponse() {}
}

async function warmSession() {
  return 200;
}

module.exports = {
  CookieJar,
  warmSession,
  fetchSellingPrice,
  fetchSellingPriceWithPage,
  PriceBrowserSession,
  buildProductUrl,
  workerPauseMs,
  sleep,
  parsePriceFromHtml,
  extractPriceFromPage,
};
