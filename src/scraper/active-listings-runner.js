'use strict';

const fs = require('fs');
const path = require('path');
const config = require('../config');
const offerDb = require('../db/offerDb');
const logger = require('../utils/logger');
const otpBus = require('../utils/otp-bus');
const { getSellerCredentials } = require('../utils/settings');
const {
  launchBrowser,
  closeBrowser,
  preparePage,
  restoreSession,
  captureSession,
  clearStaleChromeProfiles,
} = require('./browser');
const { loginToDashboard, waitForDashboard, humanPause } = require('./login');
const { dismissFlipkartOverlays } = require('./offers-list');
const { enableDownloads, cleanupDownloadDir } = require('./offer-details');
const { parseActiveListingsFile } = require('./active-listings-parser');
const { analyzeDrawerScreenshot } = require('../utils/geminiVision');

const db = offerDb;

const ACTIVE_LISTINGS_URL =
  'https://seller.flipkart.com/index.html#dashboard/listings-management?listingState=ACTIVE';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function defaultLog(jobId) {
  return async (level, message) => {
    logger[level] ? logger[level]({ jobId }, message) : logger.info({ jobId }, message);
    try {
      await db.query(
        `INSERT INTO active_listing_job_logs (job_id, level, message) VALUES ($1,$2,$3)`,
        [jobId, level, message]
      );
    } catch (err) {
      logger.warn({ err: err.message, jobId }, 'Failed to write active listing job log');
    }
  };
}

async function appendLog(jobId, level, message, log = defaultLog(jobId)) {
  await log(level, message);
}

async function updateJob(jobId, fields) {
  const entries = Object.entries(fields).filter(([, v]) => v !== undefined);
  if (!entries.length) return;
  const sets = [];
  const params = [];
  entries.forEach(([key, value], index) => {
    sets.push(`${key} = $${index + 1}`);
    params.push(value);
  });
  params.push(jobId);
  await db.query(`UPDATE active_listing_jobs SET ${sets.join(', ')} WHERE id = $${params.length}`, params);
}

async function persistSession(page, email) {
  const { cookies, localStorageData } = await captureSession(page);
  const accounts = [email];
  if (email !== 'desktop-manual-session') accounts.push('desktop-manual-session');

  for (const acc of accounts) {
    await db.query(
      `INSERT INTO seller_sessions (seller_email, cookies_json, local_storage, is_logged_in, last_validated_at, updated_at)
       VALUES ($1, $2::jsonb, $3::jsonb, TRUE, now(), now())
       ON CONFLICT (seller_email) DO UPDATE SET
         cookies_json = EXCLUDED.cookies_json,
         local_storage = EXCLUDED.local_storage,
         is_logged_in = TRUE,
         last_validated_at = now(),
         updated_at = now()`,
      [acc, JSON.stringify(cookies), JSON.stringify(localStorageData)]
    );
  }

  // Also write to local application files
  try {
    const payload = {
      sellerEmail: email,
      savedAt: new Date().toISOString(),
      cookieCount: cookies.length,
      cookies,
      localStorage: localStorageData
    };
    const localAppData = process.env.LOCALAPPDATA;
    const targets = [
      path.resolve(__dirname, '..', '..', 'data'),
      localAppData ? path.join(localAppData, 'FlipkartScraperWorker') : null
    ].filter(Boolean);
    for (const dir of targets) {
      try {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'flipkart-session.json'), JSON.stringify(payload, null, 2), 'utf8');
        fs.writeFileSync(path.join(dir, 'flipkart-session-cookies.json'), JSON.stringify(cookies, null, 2), 'utf8');
      } catch (_) {}
    }
  } catch (_) {}
}

async function loadSession(email) {
  let { rows } = await db.query('SELECT * FROM seller_sessions WHERE seller_email = $1', [email]);
  if (!rows.length) {
    const fallback = await db.query('SELECT * FROM seller_sessions WHERE is_logged_in = true ORDER BY updated_at DESC LIMIT 1');
    rows = fallback.rows;
  }
  if (!rows.length) {
    try {
      const localAppData = process.env.LOCALAPPDATA;
      const candidates = [
        localAppData ? path.join(localAppData, 'FlipkartScraperWorker', 'flipkart-session.json') : null,
        path.resolve(__dirname, '..', '..', 'data', 'flipkart-session.json')
      ].filter(Boolean);
      for (const c of candidates) {
        if (fs.existsSync(c)) {
          const parsed = JSON.parse(fs.readFileSync(c, 'utf8'));
          if (parsed && Array.isArray(parsed.cookies)) {
            return {
              seller_email: parsed.sellerEmail || email,
              cookies_json: parsed.cookies,
              local_storage: parsed.localStorage || {}
            };
          }
        }
      }
    } catch (_) {}
  }
  return rows[0] || null;
}

async function ensureLoggedIn(page, jobId, sellerCreds, log) {
  const effectiveEmail = (sellerCreds && sellerCreds.email) || 'desktop-manual-session';
  const waitForOtp = async () => {
    await updateJob(jobId, { status: 'awaiting_otp' });
    await appendLog(jobId, 'info', 'OTP required - enter it on the Active Listings page', log);
    const code = await otpBus.waitForOtp(`active_listings:${jobId}`, config.otpTimeoutMs);
    await updateJob(jobId, { status: 'running' });
    await appendLog(jobId, 'info', 'OTP received - verifying Seller Hub login', log);
    return code;
  };

  const savedSession = await loadSession(effectiveEmail);
  if (savedSession) {
    await appendLog(jobId, 'info', 'Restoring saved Flipkart seller session', log);
    await restoreSession(page, savedSession);
    try {
      await page.goto(config.offersListUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      await dismissFlipkartOverlays(page);
      const isDashboard = await waitForDashboard(page, 15_000);
      if (isDashboard) {
        await appendLog(jobId, 'info', 'Seller session validated successfully', log);
        await persistSession(page, savedSession.seller_email || effectiveEmail);
        return;
      }
    } catch (err) {
      await appendLog(jobId, 'warn', `Session validation failed (${err.message}) - re-authenticating`, log);
    }
  }

  if (!sellerCreds || !sellerCreds.email || !sellerCreds.password) {
    throw new Error('Flipkart seller session expired and no credentials are configured. Configure them in Settings or Desktop.');
  }

  await appendLog(jobId, 'info', `Signing into Flipkart Seller Hub as ${sellerCreds.email}`, log);
  await loginToDashboard(page, sellerCreds, waitForOtp);
  await persistSession(page, sellerCreds.email);
  await appendLog(jobId, 'info', 'Login complete and session saved', log);
}

async function waitForDownloadFile({ before = new Set(), timeoutMs = 120_000, extensions = ['.xls', '.xlsx'] } = {}) {
  const start = Date.now();
  const allowed = extensions.map((x) => x.toLowerCase());
  while (Date.now() - start < timeoutMs) {
    if (!fs.existsSync(config.downloadDir)) {
      await sleep(400);
      continue;
    }
    const files = fs
      .readdirSync(config.downloadDir)
      .filter((name) => !name.endsWith('.crdownload') && !name.endsWith('.tmp') && !before.has(name))
      .filter((name) => {
        if (!allowed.length) return true;
        const lower = name.toLowerCase();
        return allowed.some((ext) => lower.endsWith(ext));
      });
    if (files.length) {
      files.sort(
        (a, b) =>
          fs.statSync(path.join(config.downloadDir, b)).mtimeMs -
          fs.statSync(path.join(config.downloadDir, a)).mtimeMs
      );
      const full = path.join(config.downloadDir, files[0]);
      const first = fs.statSync(full);
      await sleep(500);
      const second = fs.statSync(full);
      if (first.size > 0 && first.size === second.size) return full;
    }
    await sleep(400);
  }
  return null;
}

/**
 * Safe page.evaluate wrapper that intercepts detached frame and context destroyed errors
 */
async function safeEvaluate(page, fn, fallback = null) {
  try {
    if (!page || page.isClosed()) return fallback;
    return await page.evaluate(fn);
  } catch (err) {
    const msg = (err && err.message) || String(err);
    if (
      msg.includes('detached Frame') ||
      msg.includes('Execution context was destroyed') ||
      msg.includes('Cannot find context with specified id') ||
      msg.includes('Target closed') ||
      msg.includes('Session closed') ||
      msg.includes('Protocol error') ||
      msg.includes('frame was detached')
    ) {
      logger.warn({ err: msg }, 'safeEvaluate caught transient frame/context detachment - continuing');
      return fallback;
    }
    throw err;
  }
}

/**
 * Click the "Downloads" button on the Active Listings page
 */
async function clickDownloadsButton(page) {
  return safeEvaluate(page, () => {
    function fireClick(el) {
      if (!el) return;
      el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true }));
      el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
      el.click();
    }

    // 1. Direct testid trigger match (verified in Flipkart Seller Hub DOM)
    const trigger = document.querySelector('[data-testid="trigger-menu-download-menu-btn"]');
    if (trigger) {
      const btn = trigger.querySelector('button') || trigger;
      fireClick(btn);
      return { clicked: true, method: 'trigger-testid', tagName: btn.tagName };
    }

    // 2. Try class matching user snippet
    const userSpan = document.querySelector('span[class*="hHCbNw"]');
    if (userSpan) {
      const btn = userSpan.closest('button, [role="button"]') || userSpan;
      fireClick(btn);
      return { clicked: true, method: 'user-span-class', tagName: btn.tagName };
    }

    // 3. Match by text "Downloads"
    const candidates = Array.from(document.querySelectorAll('button, span, div, a'));
    for (const el of candidates) {
      const text = (el.innerText || '').trim();
      if (/^downloads$/i.test(text)) {
        const btn = (el.tagName.toLowerCase() === 'div' && el.querySelector('button')) ||
                     el.closest('button, [role="button"]') || el;
        fireClick(btn);
        return { clicked: true, method: 'text-match', tagName: btn.tagName };
      }
    }
    return { clicked: false };
  }, { clicked: false });
}

/**
 * Click "Download Listing File" in the dropdown menu
 */
async function clickDownloadListingFileOption(page) {
  return safeEvaluate(page, () => {
    function fireClick(el) {
      if (!el) return;
      el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true }));
      el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
      el.click();
    }

    // 1. Direct testid match (verified in Flipkart Seller Hub DOM)
    const testidEl = document.querySelector('[data-testid="option-item-Download Listing File-download-menu-btn"]');
    if (testidEl) {
      fireClick(testidEl);
      return { clicked: true, method: 'testid' };
    }
    // 2. Partial testid
    const partialEl = document.querySelector('[data-testid*="Download Listing File"]');
    if (partialEl) {
      fireClick(partialEl);
      return { clicked: true, method: 'partial-testid' };
    }
    // 3. Match text
    const elements = Array.from(document.querySelectorAll('div, li, button, span, a'));
    for (const el of elements) {
      const text = (el.innerText || '').trim();
      if (/^download\s+listing\s+file$/i.test(text)) {
        const clickable = el.closest('[data-testid], [role="menuitem"], li, button, div') || el;
        fireClick(clickable);
        return { clicked: true, method: 'text', text };
      }
    }
    return { clicked: false };
  }, { clicked: false });
}

/**
 * Inspect Downloads History drawer status
 */
async function inspectDownloadsHistoryDrawer(page) {
  return safeEvaluate(page, () => {
    // 1. Locate the Downloads History drawer container
    let drawer = null;
    const allEls = Array.from(document.querySelectorAll('h1, h2, h3, h4, h5, div, span, p'));
    for (const el of allEls) {
      const text = (el.innerText || '').trim();
      if (/^downloads\s+history$/i.test(text)) {
        let cur = el.parentElement;
        while (cur && cur !== document.body) {
          const curText = (cur.innerText || '');
          if (/file\s*type/i.test(curText) && /status/i.test(curText)) {
            drawer = cur;
            break;
          }
          cur = cur.parentElement;
        }
        if (!drawer) {
          cur = el.parentElement;
          while (cur && cur !== document.body) {
            const role = cur.getAttribute('role');
            const cls = (cur.className || '').toString().toLowerCase();
            if (cur.tagName.toLowerCase() === 'dialog' || role === 'dialog' || cls.includes('drawer') || cls.includes('modal') || cls.includes('sidebar')) {
              drawer = cur;
              break;
            }
            cur = cur.parentElement;
          }
        }
        if (drawer) break;
      }
    }

    if (!drawer) {
      const dialogs = Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"], dialog, [class*="drawer" i], [class*="Drawer" i], [class*="modal" i]'));
      for (const d of dialogs) {
        if (/downloads\s+history/i.test(d.innerText || '')) {
          drawer = d;
          break;
        }
      }
    }

    const hasDrawer = Boolean(drawer);
    const drawerText = drawer ? (drawer.innerText || '').replace(/\s+/g, ' ').trim() : (document.body.innerText || '').replace(/\s+/g, ' ').trim();
    const hasBanner = /file already under download/i.test(drawerText);

    // Global drawer check: Is ANY file currently generating in the drawer?
    const drawerHasGenerating = /generating|\b\d+(\.\d+)?%\b|queued|in\s*progress/i.test(drawerText);
    const globalPctMatch = drawerText.match(/generating\s*(\d+(?:\.\d+)?%?)/i) || drawerText.match(/(\d+(?:\.\d+)?%)/);
    const globalPercent = globalPctMatch ? (globalPctMatch[1].includes('%') ? globalPctMatch[1] : globalPctMatch[1] + '%') : (drawerHasGenerating ? '0%' : null);

    let rows = [];
    if (drawer) {
      rows = Array.from(drawer.querySelectorAll('tbody tr, table tr:not(:first-child)'));
      if (!rows.length) {
        const candidates = Array.from(drawer.querySelectorAll('div, [role="row"], li'));
        rows = candidates.filter(el => {
          const t = (el.innerText || '').replace(/\s+/g, ' ').trim();
          if (t.length > 250 || t.length < 10) return false;
          if (/document\s+file\s+type/i.test(t)) return false;
          const hasType = /listing|catalog|variant|report/i.test(t);
          const hasStatus = /generating|\d+(\.\d+)?%|\.xls|default|success|completed|failed/i.test(t);
          const hasDateOrTime = /january|february|march|april|may|june|july|august|september|october|november|december|\b(am|pm)\b|\d{1,2}:\d{2}/i.test(t);
          return hasType && (hasStatus || hasDateOrTime) && el.children.length >= 2;
        });
        rows = rows.filter(r => !rows.some(other => other !== r && other.contains(r)));
      }
    }

    const listingRows = [];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const text = (r.innerText || '').replace(/\s+/g, ' ').trim();
      if (!text || /document\s+file\s+type/i.test(text)) continue;

      const isListing = /listing/i.test(text) || /s_listing/i.test(text);
      if (!isListing) continue;

      const isGenerating = /generating|\b\d+(\.\d+)?%\b|queued|in\s*progress/i.test(text);
      const matchPct = text.match(/generating\s*(\d+(?:\.\d+)?%?)/i) || text.match(/(\d+(?:\.\d+)?%)/);
      const percent = matchPct ? (matchPct[1].includes('%') ? matchPct[1] : matchPct[1] + '%') : (isGenerating ? '0%' : null);

      const btns = Array.from(r.querySelectorAll('button, a, svg, [role="button"], span[class*="download" i], div[class*="download" i]'));
      const hasDownloadBtn = btns.some(b => {
        const aria = (b.getAttribute('aria-label') || '').toLowerCase();
        const title = (b.getAttribute('title') || '').toLowerCase();
        const cls = (b.className || '').toString().toLowerCase();
        return aria.includes('download') || title.includes('download') || cls.includes('download') || b.tagName.toLowerCase() === 'svg';
      }) && !isGenerating;

      listingRows.push({
        index: i,
        text: text.slice(0, 160),
        isGenerating,
        percent,
        hasDownloadBtn,
        isReady: hasDownloadBtn && !isGenerating && !drawerHasGenerating,
      });
    }

    // Determine topListing status
    let topListing = listingRows[0] || null;

    // CRITICAL: If drawer clearly shows generating anywhere, top listing is generating!
    if (drawerHasGenerating) {
      if (!topListing) {
        topListing = {
          index: 0,
          text: drawerText.slice(0, 160),
          isGenerating: true,
          percent: globalPercent || '0%',
          hasDownloadBtn: false,
          isReady: false,
        };
      } else {
        topListing.isGenerating = true;
        topListing.isReady = false;
        if (!topListing.percent && globalPercent) {
          topListing.percent = globalPercent;
        }
      }
    }

    return {
      hasDrawer,
      hasBanner,
      drawerHasGenerating,
      totalListingRows: listingRows.length,
      topListing,
      drawerTextSnippet: drawerText.slice(0, 200),
    };
  }, {
    hasDrawer: false,
    hasBanner: false,
    drawerHasGenerating: false,
    totalListingRows: 0,
    topListing: null,
    drawerTextSnippet: '',
  });
}

/**
 * Click download icon/button for the TOP ready listing file in Downloads History
 */
async function clickTopListingDownloadButton(page) {
  return safeEvaluate(page, () => {
    let drawer = null;
    const allEls = Array.from(document.querySelectorAll('h1, h2, h3, h4, h5, div, span, p'));
    for (const el of allEls) {
      const text = (el.innerText || '').trim();
      if (/^downloads\s+history$/i.test(text)) {
        let cur = el.parentElement;
        while (cur && cur !== document.body) {
          const curText = (cur.innerText || '');
          if (/file\s*type/i.test(curText) && /status/i.test(curText)) {
            drawer = cur;
            break;
          }
          cur = cur.parentElement;
        }
        if (!drawer) {
          cur = el.parentElement;
          while (cur && cur !== document.body) {
            const role = cur.getAttribute('role');
            const cls = (cur.className || '').toString().toLowerCase();
            if (cur.tagName.toLowerCase() === 'dialog' || role === 'dialog' || cls.includes('drawer') || cls.includes('modal') || cls.includes('sidebar')) {
              drawer = cur;
              break;
            }
            cur = cur.parentElement;
          }
        }
        if (drawer) break;
      }
    }
    if (!drawer) {
      const dialogs = Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"], dialog, [class*="drawer" i], [class*="Drawer" i], [class*="modal" i]'));
      for (const d of dialogs) {
        if (/downloads\s+history/i.test(d.innerText || '')) {
          drawer = d;
          break;
        }
      }
    }
    if (!drawer) {
      return { clicked: false, reason: 'drawer_not_found' };
    }

    const drawerText = (drawer.innerText || '').replace(/\s+/g, ' ').trim();
    // Safety guard: if drawer has ANY generating indicator, DO NOT click anything!
    if (/generating|\b\d+(\.\d+)?%\b|queued|in\s*progress/i.test(drawerText)) {
      return { clicked: false, reason: 'still_generating_in_drawer', drawerSnippet: drawerText.slice(0, 100) };
    }

    let rows = Array.from(drawer.querySelectorAll('tbody tr, table tr:not(:first-child)'));
    if (!rows.length) {
      const candidates = Array.from(drawer.querySelectorAll('div, [role="row"], li'));
      rows = candidates.filter(el => {
        const t = (el.innerText || '').replace(/\s+/g, ' ').trim();
        if (t.length > 250 || t.length < 10) return false;
        if (/document\s+file\s+type/i.test(t)) return false;
        const hasType = /listing|catalog|variant|report/i.test(t);
        const hasStatus = /generating|\d+(\.\d+)?%|\.xls|default|success|completed|failed/i.test(t);
        const hasDateOrTime = /january|february|march|april|may|june|july|august|september|october|november|december|\b(am|pm)\b|\d{1,2}:\d{2}/i.test(t);
        return hasType && (hasStatus || hasDateOrTime) && el.children.length >= 2;
      });
      rows = rows.filter(r => !rows.some(other => other !== r && other.contains(r)));
    }

    if (!rows.length) {
      return { clicked: false, reason: 'no_rows_found' };
    }

    // Inspect the top listing row
    const topRow = rows[0];
    const topText = (topRow.innerText || '').replace(/\s+/g, ' ').trim();

    // If the top listing is still generating, DO NOT click anything!
    if (/generating|\b\d+(\.\d+)?%\b|queued|in\s*progress/i.test(topText)) {
      return { clicked: false, reason: 'top_row_still_generating', rowSnippet: topText.slice(0, 100) };
    }

    // Must be a listing row
    if (!/listing|s_listing/i.test(topText)) {
      return { clicked: false, reason: 'top_row_not_listing', rowSnippet: topText.slice(0, 100) };
    }

    // Find clickable download icon/button in the top row
    const btns = Array.from(topRow.querySelectorAll('button, a, [role="button"], svg, span, div'));
    for (let j = btns.length - 1; j >= 0; j--) {
      const el = btns[j];
      const aria = (el.getAttribute('aria-label') || '').toLowerCase();
      const title = (el.getAttribute('title') || '').toLowerCase();
      const cls = (el.className || '').toString().toLowerCase();
      if (aria.includes('download') || title.includes('download') || cls.includes('download') || el.tagName.toLowerCase() === 'svg') {
        const clickTarget = el.closest('button, a, [role="button"]') || el;
        clickTarget.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true }));
        clickTarget.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
        clickTarget.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
        clickTarget.click();
        return { clicked: true, rowSnippet: topText.slice(0, 100) };
      }
    }
    return { clicked: false, reason: 'no_download_button_in_top_row', rowSnippet: topText.slice(0, 100) };
  }, { clicked: false, reason: 'safe_evaluate_fallback' });
}

/**
 * Main active listings download & ingest runner
 */
async function runActiveListingsScrape({
  jobId,
  credentials = null,
  isAborted = () => false,
  log = defaultLog(jobId),
  onPreview = () => {},
  onProgress = () => {},
} = {}) {
  await offerDb.ensureSchema();
  await updateJob(jobId, { status: 'running', started_at: new Date() });
  await appendLog(jobId, 'info', `Active listings scrape job #${jobId} started`, log);

  clearStaleChromeProfiles({ olderThanMs: 15 * 60_000 });

  const dbCreds = await getSellerCredentials();
  const sellerCreds =
    credentials && credentials.email && credentials.password
      ? credentials
      : dbCreds;
  const savedSessionFallback = (!sellerCreds.email || !sellerCreds.password)
    ? await loadSession(sellerCreds.email || 'desktop-manual-session')
    : null;
  if ((!sellerCreds.email || !sellerCreds.password) && !savedSessionFallback) {
    throw new Error('Flipkart seller credentials missing. Configure them in Settings or .env');
  }

  const browser = await launchBrowser();
  let page = null;
  let previewInterval = null;

  try {
    page = await browser.newPage();
    await preparePage(page);
    await enableDownloads(page);

    // Setup preview pusher
    previewInterval = setInterval(async () => {
      try {
        if (!page || page.isClosed()) return;
        const shot = await page.screenshot({ encoding: 'base64', type: 'jpeg', quality: 50 });
        if (shot) onPreview(shot);
      } catch (_) {}
    }, 5000);

    // 1. Ensure logged into Flipkart Seller Hub
    await ensureLoggedIn(page, jobId, sellerCreds, log);
    if (isAborted()) throw new Error('Job aborted by user');

    // 2. Navigate to Active Listings page
    await appendLog(jobId, 'info', `Navigating to Active Listings: ${ACTIVE_LISTINGS_URL}`, log);
    await page.goto(ACTIVE_LISTINGS_URL, { waitUntil: 'domcontentloaded', timeout: 90_000 }).catch(() =>
      page.goto(ACTIVE_LISTINGS_URL, { waitUntil: 'networkidle2', timeout: 90_000 })
    );

    await humanPause(2500);
    await dismissFlipkartOverlays(page);

    // 3. Find and click "Downloads" button
    await appendLog(jobId, 'info', 'Locating and clicking "Downloads" button', log);
    let dlClicked = false;
    for (let attempt = 1; attempt <= 3; attempt++) {
      const res = await clickDownloadsButton(page);
      if (res.clicked) {
        dlClicked = true;
        await appendLog(jobId, 'info', `Clicked "Downloads" button (attempt ${attempt} via ${res.method})`, log);
        break;
      }
      await humanPause(1500);
    }
    if (!dlClicked) {
      throw new Error('Failed to find or click "Downloads" button on Active Listings page');
    }

    await humanPause(1500);

    // 4. Click "Download Listing File"
    await appendLog(jobId, 'info', 'Clicking "Download Listing File" menu item', log);
    let itemClicked = false;
    for (let attempt = 1; attempt <= 5; attempt++) {
      const res = await clickDownloadListingFileOption(page);
      if (res.clicked) {
        itemClicked = true;
        await appendLog(jobId, 'info', `Clicked "Download Listing File" via ${res.method}`, log);
        break;
      }
      // If dropdown menu wasn't open, re-trigger Downloads button
      if (attempt === 2 || attempt === 3) {
        await appendLog(jobId, 'info', `Re-triggering "Downloads" button for attempt ${attempt}...`, log);
        await clickDownloadsButton(page);
      }
      await humanPause(1200);
    }
    if (!itemClicked) {
      throw new Error('Failed to find or click "Download Listing File" option in menu');
    }

    await humanPause(2000);

    // 5. Wait for Downloads History drawer to open and monitor file readiness
    await appendLog(jobId, 'info', 'Monitoring Downloads History drawer for ready listing file...', log);
    const maxWaitMs = Number(process.env.ACTIVE_LISTINGS_MAX_WAIT_MS) || (60 * 60_000); // up to 60 minutes for Flipkart to generate large file (11.6k listings)
    const waitStart = Date.now();
    let fileReady = false;
    let downloadedFilePath = null;
    let pollCount = 0;
    let lastPercent = null;
    let lastKeepAliveMs = Date.now();

    const beforeDownload = new Set(
      fs.existsSync(config.downloadDir) ? fs.readdirSync(config.downloadDir) : []
    );

    // Stop background preview interval so it does not collide with page operations
    if (previewInterval) {
      clearInterval(previewInterval);
      previewInterval = null;
    }

    while (Date.now() - waitStart < maxWaitMs) {
      if (isAborted()) throw new Error('Job aborted by user');
      pollCount++;

      // 1. Capture current screenshot buffer for preview & AI vision analysis
      let shotBuf = null;
      try {
        if (page && !page.isClosed()) {
          shotBuf = await page.screenshot({ type: 'jpeg', quality: 65 });
          if (shotBuf && onPreview) {
            onPreview(shotBuf.toString('base64'));
          }
        }
      } catch (err) {
        logger.debug({ err: err.message }, 'Preview screenshot skipped');
      }

      // 2. Visual AI Analysis via Gemini 2.5 Flash (if available)
      let aiResult = null;
      if (shotBuf && config.geminiApiKey) {
        try {
          aiResult = await analyzeDrawerScreenshot(shotBuf);
          if (aiResult.ok) {
            logger.debug({ aiResult }, 'Gemini Vision drawer analysis result');
          }
        } catch (err) {
          logger.debug({ err: err.message }, 'Gemini Vision check skipped');
        }
      }

      // 3. DOM Inspector Analysis (safe evaluate)
      const info = await inspectDownloadsHistoryDrawer(page);
      if (info.hasBanner) {
        await appendLog(
          jobId,
          'info',
          'Flipkart notice: "File already under download for seller. Please wait for download to complete"',
          log
        );
      }

      // Determine state: AI Vision takes top precedence if ok
      let isGenerating = false;
      let isReady = false;
      let percent = '';

      if (aiResult?.ok) {
        if (aiResult.isGenerating || aiResult.topRowStatus === 'generating') {
          isGenerating = true;
          isReady = false; // Strictly false if AI sees it generating!
          percent = aiResult.percent || '';
        } else if (aiResult.isReady || aiResult.topRowStatus === 'ready') {
          isReady = true;
          isGenerating = false;
        }
      } else {
        // Fallback to DOM inspector if AI Vision failed or not configured
        isGenerating = info.topListing?.isGenerating || info.drawerHasGenerating || false;
        isReady = info.topListing?.isReady || false;
        percent = info.topListing?.percent || '';
      }

      // Safeguard: if DOM detects generation anywhere in drawer, honor it strictly!
      if (info.drawerHasGenerating || info.topListing?.isGenerating) {
        isGenerating = true;
        isReady = false;
        if (!percent && info.topListing?.percent) {
          percent = info.topListing.percent;
        }
      }

      const elapsedMin = ((Date.now() - waitStart) / 60_000).toFixed(1);

      if (isGenerating) {
        const percentStr = percent ? ` (${percent})` : '';
        if (percent !== lastPercent || pollCount % 4 === 0) {
          lastPercent = percent;
          const aiNote = aiResult?.ok ? ` [AI Vision: ${aiResult.explanation}]` : '';
          await appendLog(
            jobId,
            'info',
            `Flipkart listing file generation in progress${percentStr} (elapsed: ${elapsedMin} min). Waiting for completion...${aiNote}`,
            log
          );
        }
        // Strict guard: Do NOT click download button while row 1 is still generating!
      } else if (isReady) {
        const aiNote = aiResult?.ok ? ` [AI Vision confirmed: ${aiResult.explanation}]` : '';
        await appendLog(
          jobId,
          'info',
          `Flipkart listing file is READY! (total wait: ${elapsedMin} min). Initiating download of generated file...${aiNote}`,
          log
        );

        // Click download button only on the ready TOP row
        const clickRes = await clickTopListingDownloadButton(page);
        if (clickRes.clicked) {
          await appendLog(jobId, 'info', `Clicked download button on ready row: ${clickRes.rowSnippet || ''}`, log);

          // Wait for download to finish
          const dlPath = await waitForDownloadFile({
            before: beforeDownload,
            timeoutMs: 180_000,
            extensions: ['.xls', '.xlsx'],
          });

          if (dlPath) {
            downloadedFilePath = dlPath;
            fileReady = true;
            await appendLog(
              jobId,
              'info',
              `Downloaded fresh listing file: ${path.basename(dlPath)} (${(fs.statSync(dlPath).size / 1024 / 1024).toFixed(2)} MB)`,
              log
            );
            break;
          }
        } else {
          await appendLog(jobId, 'warn', `Download button click returned: ${clickRes.reason}`, log);
        }
      } else {
        if (aiResult?.ok && aiResult.drawerOpen) {
          await appendLog(jobId, 'info', `Drawer open: ${aiResult.explanation}. Waiting for file generation to start...`, log);
        } else if (info.hasDrawer) {
          await appendLog(jobId, 'info', `Drawer open, awaiting row status. Elapsed: ${elapsedMin} min...`, log);
        } else {
          await appendLog(jobId, 'info', `Waiting for Downloads History drawer to appear (elapsed: ${elapsedMin} min)...`, log);
        }
      }

      // Sleep 6 seconds before next check
      await sleep(6000);

      // Keep alive / drawer refresh every 180 seconds or if drawer closed
      const now = Date.now();
      const drawerStillOpen = await safeEvaluate(
        page,
        () => /downloads\s+history/i.test(document.body.innerText || ''),
        true
      );
      if (!drawerStillOpen || (now - lastKeepAliveMs > 180_000)) {
        lastKeepAliveMs = now;
        if (!drawerStillOpen) {
          await appendLog(jobId, 'info', 'Reopening Downloads History drawer...', log);
        } else {
          logger.debug({ jobId }, 'Refreshing Downloads History drawer keepalive');
        }
        await clickDownloadsButton(page);
        await sleep(1500);
        await safeEvaluate(page, () => {
          const item = document.querySelector('[data-testid="option-item-View Recent Downloads-download-menu-btn"]') ||
                       document.querySelector('[data-testid*="Recent Downloads"]') ||
                       Array.from(document.querySelectorAll('div, li, button, span, a')).find(el => /recent\s+downloads/i.test(el.innerText || ''));
          if (item) {
            const target = item.closest('button, li, div') || item;
            target.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true }));
            target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
            target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
            target.click();
          }
        });
        await sleep(2000);
      }
    }

    if (!fileReady || !downloadedFilePath) {
      const totalWaitMin = Math.round((Date.now() - waitStart) / 60_000);
      throw new Error(`Active listing file was not ready or download timed out after ${totalWaitMin} minutes`);
    }

    // 6. Ingest into PostgreSQL database
    await appendLog(jobId, 'info', `Parsing and ingesting listing records into database...`, log);
    const parseResult = await parseActiveListingsFile(downloadedFilePath, {
      jobId,
      onProgress: (processed, total) => {
        onProgress(processed, total);
        if (processed % 2000 === 0 || processed === total) {
          appendLog(jobId, 'info', `Upserted ${processed} / ${total} listings...`, log);
        }
      },
    });

    await updateJob(jobId, {
      status: 'success',
      finished_at: new Date(),
      total_listings: parseResult.total,
      new_listings: parseResult.newCount,
      updated_listings: parseResult.processed,
      file_name: path.basename(downloadedFilePath),
    });

    await appendLog(
      jobId,
      'info',
      `Active listings scrape completed successfully! Total: ${parseResult.total}, New today: ${parseResult.newCount}`,
      log
    );

    return {
      status: 'success',
      total: parseResult.total,
      newCount: parseResult.newCount,
      fileName: path.basename(downloadedFilePath),
    };
  } catch (err) {
    const msg = err.message || String(err);
    await appendLog(jobId, 'error', `Active listings scrape failed: ${msg}`, log);
    await updateJob(jobId, {
      status: isAborted() ? 'cancelled' : 'failed',
      finished_at: new Date(),
      error_message: msg,
    });
    throw err;
  } finally {
    if (previewInterval) clearInterval(previewInterval);
    if (browser) {
      try {
        await closeBrowser(browser);
      } catch (_) {}
    }
  }
}

module.exports = {
  runActiveListingsScrape,
  clickDownloadsButton,
  clickDownloadListingFileOption,
  inspectDownloadsHistoryDrawer,
  clickTopListingDownloadButton,
  clickDrawerDownloadButton: clickTopListingDownloadButton,
  waitForDownloadFile,
};
