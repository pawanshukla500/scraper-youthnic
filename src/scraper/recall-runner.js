'use strict';

const fs = require('fs');
const path = require('path');
const offerDb = require('../db/offerDb');
const config = require('../config');
const logger = require('../utils/logger');
const otpBus = require('../utils/otp-bus');
const googleSheets = require('../utils/googleSheets');
const { getSellerCredentials } = require('../utils/settings');
const {
  launchBrowser,
  closeBrowser,
  preparePage,
  restoreSession,
  captureSession,
  detectCaptcha,
  clearStaleChromeProfiles,
} = require('./browser');
const { loginToDashboard, waitForDashboard, requestOtpIfNeeded, humanPause } = require('./login');
const { dismissFlipkartOverlays } = require('./offers-list');
const { enableDownloads, cleanupDownloadDir } = require('./offer-details');
const { writeLocalFlipkartSessionFiles, readLocalFlipkartSessionFiles } = require('./session-files');
const {
  parseBulkRecallCsv,
  parseRecallDetailWorkbook,
  detailRowsToSheetValues,
  formatDateForSheet,
} = require('./recallCsv');

const db = offerDb;

const RECALL_PAGE_READY = [
  'button.downloadRecallFile',
  'button[class*="downloadRecallFile"]',
  'input[placeholder*="Search by Recall ID" i]',
];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isDetachedFrameError(err) {
  const msg = String((err && err.message) || err || '');
  return /detached frame|execution context.*destroyed|target closed|session closed|not attached to|frame was detached/i.test(
    msg
  );
}

async function settlePage(page, timeoutMs = 8000) {
  try {
    await page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: timeoutMs }).catch(() => null);
  } catch (_) {
    /* navigation already settled or still in flight - continue */
  }
  await sleep(800);
}

async function safeEvaluate(page, fn, ...args) {
  try {
    return await page.evaluate(fn, ...args);
  } catch (err) {
    if (!isDetachedFrameError(err)) throw err;
    await settlePage(page);
    return page.evaluate(fn, ...args);
  }
}

async function safeWaitForFunction(page, fn, options, ...args) {
  try {
    return await page.waitForFunction(fn, options, ...args);
  } catch (err) {
    if (!isDetachedFrameError(err)) return null;
    await settlePage(page);
    try {
      return await page.waitForFunction(fn, options, ...args);
    } catch (_) {
      return null;
    }
  }
}

function defaultLog(jobId) {
  return async (level, message) => {
    logger[level] ? logger[level]({ jobId }, message) : logger.info({ jobId }, message);
  };
}

async function appendLog(jobId, level, message, log = defaultLog(jobId)) {
  await log(level, message);
  try {
    await db.query(
      `INSERT INTO recall_scrape_job_logs (job_id, level, message) VALUES ($1,$2,$3)`,
      [jobId, level, message]
    );
  } catch (err) {
    logger.warn({ err: err.message, jobId }, 'Failed to write recall job log');
  }
}

async function updateJob(jobId, fields) {
  const entries = Object.entries(fields).filter(([, v]) => v !== undefined);
  if (!entries.length) return;
  const sets = [];
  const params = [];
  entries.forEach(([key, value], index) => {
    sets.push(`${key} = $${index + 1}${key === 'failed_recalls' ? '::jsonb' : ''}`);
    params.push(value);
  });
  params.push(jobId);
  await db.query(`UPDATE recall_scrape_jobs SET ${sets.join(', ')} WHERE id = $${params.length}`, params);
}

async function persistSession(page, email) {
  const { cookies, localStorageData } = await captureSession(page);
  await db.query(
    `INSERT INTO seller_sessions (seller_email, cookies_json, local_storage, is_logged_in, last_validated_at, updated_at)
     VALUES ($1, $2::jsonb, $3::jsonb, TRUE, now(), now())
     ON CONFLICT (seller_email) DO UPDATE SET
       cookies_json = EXCLUDED.cookies_json,
       local_storage = EXCLUDED.local_storage,
       is_logged_in = TRUE,
       last_validated_at = now(),
       updated_at = now()`,
    [email, JSON.stringify(cookies), JSON.stringify(localStorageData)]
  );
  writeLocalFlipkartSessionFiles({ email, cookies, localStorageData });
}

async function loadSession(email) {
  const { rows } = await db.query('SELECT * FROM seller_sessions WHERE seller_email = $1', [email]);
  if (rows[0]) return rows[0];
  return readLocalFlipkartSessionFiles(email);
}

async function forceFreshSettingsLogin(page, jobId, sellerCreds, log) {
  const waitForOtp = async () => {
    await updateJob(jobId, { status: 'awaiting_otp' });
    await appendLog(jobId, 'info', 'OTP required - enter it on the Recall page', log);
    const code = await otpBus.waitForOtp(`recall:${jobId}`, config.otpTimeoutMs);
    await updateJob(jobId, { status: 'running' });
    await appendLog(jobId, 'info', 'OTP received - verifying Seller Hub login', log);
    return code;
  };
  // Wipe in-browser auth state so the next login re-enters the Settings
  // email + password keystroke by keystroke (no session restore shortcut).
  try {
    const cookies = await page.cookies().catch(() => []);
    if (cookies.length) await page.deleteCookie(...cookies).catch(() => null);
  } catch (_) {}
  await safeEvaluate(page, () => {
    try { localStorage.clear(); } catch (_) {}
    try { sessionStorage.clear(); } catch (_) {}
  }).catch(() => null);
  await appendLog(jobId, 'info', 'Forcing fresh Settings login (cleared stored browser session)', log);
  await loginToDashboard(page, {
    email: sellerCreds.email,
    password: sellerCreds.password,
    waitForOtpCallback: waitForOtp,
  });
  await persistSession(page, sellerCreds.email);
  await db.query(
    `UPDATE seller_sessions SET last_login_at = now(), updated_at = now() WHERE seller_email = $1`,
    [sellerCreds.email]
  );
  await appendLog(jobId, 'info', 'Seller Hub login complete', log);
}

async function ensureLoggedIn(page, jobId, sellerCreds, log, { forceFresh = false } = {}) {
  const waitForOtp = async () => {
    await updateJob(jobId, { status: 'awaiting_otp' });
    await appendLog(jobId, 'info', 'OTP required - enter it on the Recall page', log);
    const code = await otpBus.waitForOtp(`recall:${jobId}`, config.otpTimeoutMs);
    await updateJob(jobId, { status: 'running' });
    await appendLog(jobId, 'info', 'OTP received - verifying Seller Hub login', log);
    return code;
  };

  if (forceFresh) {
    await forceFreshSettingsLogin(page, jobId, sellerCreds, log);
    return;
  }

  const session = await loadSession(sellerCreds.email);
  if (session && Array.isArray(session.cookies_json) && session.cookies_json.length) {
    await appendLog(jobId, 'info', 'Restoring Seller Hub session from DB', log);
    await restoreSession(page, session);
    await humanPause(1500);
    await page
      .goto('https://seller.flipkart.com/index.html#dashboard', {
        waitUntil: 'domcontentloaded',
        timeout: 60_000,
      })
      .catch(() => null);
    await humanPause(1500);
    let state = await waitForDashboard(page, { timeoutMs: 20_000 });
    if (state === 'OTP_REQUIRED') state = await requestOtpIfNeeded(page, waitForOtp);
    if (state === 'DASHBOARD') {
      await persistSession(page, sellerCreds.email);
      await appendLog(jobId, 'info', 'Seller Hub session valid', log);
      return;
    }
    await appendLog(jobId, 'warn', `Stored session is not valid (state=${state}) - logging in`, log);
  }

  await loginToDashboard(page, {
    email: sellerCreds.email,
    password: sellerCreds.password,
    waitForOtpCallback: waitForOtp,
  });
  await persistSession(page, sellerCreds.email);
  await db.query(
    `UPDATE seller_sessions SET last_login_at = now(), updated_at = now() WHERE seller_email = $1`,
    [sellerCreds.email]
  );
  await appendLog(jobId, 'info', 'Seller Hub login complete', log);
}

async function pushPreview(page, onPreview) {
  if (!page || !onPreview) return;
  try {
    const image = await page.screenshot({
      encoding: 'base64',
      type: 'jpeg',
      quality: 55,
      fullPage: false,
    });
    if (image) await onPreview(image);
  } catch (_) {
    /* preview is best effort */
  }
}

function attachDownloadInterceptor(page, matcher) {
  const state = { buffer: null, url: null, contentType: null };
  const onResponse = async (response) => {
    try {
      const url = response.url();
      const headers = response.headers();
      const cd = String(headers['content-disposition'] || '').toLowerCase();
      const ct = String(headers['content-type'] || '').toLowerCase();
      if (!matcher({ url, cd, ct })) return;
      const buffer = await response.buffer();
      if (!buffer || buffer.length < 20) return;
      state.buffer = buffer;
      state.url = url;
      state.contentType = ct;
    } catch (err) {
      logger.warn({ err: err.message }, 'Recall download response capture failed');
    }
  };
  page.on('response', onResponse);
  return {
    state,
    dispose() {
      page.off('response', onResponse);
    },
  };
}

async function waitForDownloadFile({ before = new Set(), timeoutMs = 90_000, extensions = [] } = {}) {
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

function pageBouncedToMarketing(page) {
  const url = page.url() || '';
  if (/referral_url=|\/\?($|#)/.test(url) && !/#dashboard/.test(url)) return true;
  return false;
}

async function captureRecallDiagnostics(page, tag) {
  const info = await safeEvaluate(page, () => ({
    url: location.href,
    title: document.title || '',
    textLen: (document.body?.innerText || '').length,
    textHead: ((document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 300)),
    htmlLen: (document.documentElement?.outerHTML || '').length,
    scripts: Array.from(document.scripts || []).map((s) => s.src || 'inline').slice(0, 12),
    hasAppRoot: !!document.querySelector('#app, #root, [data-reactroot], #__NEXT_DATA__'),
    nextData: !!document.querySelector('#__NEXT_DATA__'),
    bodyHtmlHead: ((document.body?.innerHTML || '').replace(/\s+/g, ' ').trim().slice(0, 500)),
  })).catch(() => null);
  const snapshot = {
    at: new Date().toISOString(),
    tag,
    pageUrl: page.url(),
    ...info,
  };
  try {
    const dir = path.join(__dirname, '..', '..', 'tmp', 'recall-diag');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `recall-${Date.now()}-${tag}.json`), JSON.stringify(snapshot, null, 2));
  } catch (_) {}
  logger.warn(snapshot, 'Recall page diagnostics snapshot');
  return snapshot;
}

/**
 * Attempt 3 fallback: click through the Seller Hub SPA menu like a human
 * (Recall entry, else expand Orders/Fulfilment sections first) instead of
 * deep-linking. Returns true when recall controls appear.
 */
async function clickRecallMenuInSpa(page) {
  await humanPause(2000);
  const clicked = await safeEvaluate(page, () => {
    const all = Array.from(document.querySelectorAll('a, button, [role="button"], li, span, div'));
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      const s = window.getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
    };
    const direct = all.find((el) => visible(el) && /^recall(s)?$/i.test((el.innerText || '').trim()));
    const target = direct
      || all.find((el) => visible(el) && /recall/i.test((el.innerText || '').trim()) && (el.innerText || '').trim().length < 40);
    if (!target) return 'not-found';
    target.scrollIntoView({ block: 'center', inline: 'center' });
    (target.closest('a, button, [role="button"]') || target).click();
    return 'clicked-recall';
  }).catch(() => 'error');
  if (clicked === 'clicked-recall') {
    await settlePage(page);
    await humanPause(2500);
    const ready = await safeWaitForFunction(
      page,
      (selectors) => selectors.some((selector) => document.querySelector(selector)),
      { timeout: 45_000 },
      RECALL_PAGE_READY
    ).catch(() => null);
    if (ready) return true;
  }
  // Expand a parent section (Orders / Fulfilment / Returns) then look again.
  const expanded = await safeEvaluate(page, () => {
    const all = Array.from(document.querySelectorAll('a, button, [role="button"], li, span, div'));
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const parent = all.find((el) => visible(el) && /^(orders|fulfilment|fulfillment|returns)$/i.test((el.innerText || '').trim()));
    if (!parent) return false;
    parent.scrollIntoView({ block: 'center', inline: 'center' });
    (parent.closest('a, button, [role="button"]') || parent).click();
    return true;
  }).catch(() => false);
  if (!expanded) return false;
  await humanPause(2000);
  const clicked2 = await safeEvaluate(page, () => {
    const all = Array.from(document.querySelectorAll('a, button, [role="button"], li, span, div'));
    const target = all.find((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && /recall/i.test((el.innerText || '').trim()) && (el.innerText || '').trim().length < 40;
    });
    if (!target) return false;
    target.scrollIntoView({ block: 'center', inline: 'center' });
    (target.closest('a, button, [role="button"]') || target).click();
    return true;
  }).catch(() => false);
  if (!clicked2) return false;
  await settlePage(page);
  await humanPause(2500);
  const ready2 = await safeWaitForFunction(
    page,
    (selectors) => selectors.some((selector) => document.querySelector(selector)),
    { timeout: 45_000 },
    RECALL_PAGE_READY
  ).catch(() => null);
  return !!ready2;
}

async function navigateToRecallPage(page) {
  const failedUrls = [];
  const failedMsgs = [];
  try {
    page.on('requestfailed', (req) => {
      failedUrls.push(`${req.url().slice(0, 140)}:${req.failure()?.errorText || 'failed'}`);
      if (failedUrls.length > 25) failedUrls.shift();
    });
  } catch (_) {}
  try {
    page.on('console', (msg) => {
      const t = `${msg.type()}:${String(msg.text()).slice(0, 140)}`;
      if (/error|failed|blocked|denied|abort/i.test(t)) {
        failedMsgs.push(t);
        if (failedMsgs.length > 15) failedMsgs.shift();
      }
    });
  } catch (_) {}

  // Attempt 1: direct deep-link (existing behaviour).
  await page.goto(config.recallListUrl, { waitUntil: 'domcontentloaded', timeout: 90_000 }).catch(() =>
    page.goto(config.recallListUrl, { waitUntil: 'networkidle2', timeout: 90_000 })
  );
  await settlePage(page);
  // Cold deep-links can bounce an expired session back to the marketing
  // homepage. Surface that explicitly instead of a misleading selector error.
  if (pageBouncedToMarketing(page)) {
    throw new Error(
      'Seller session was redirected to the public homepage - automatic login ran but Seller Hub did not keep the session (bot wall / expired cookies). No manual login required: the worker already retries login automatically from Settings credentials — wait for cooldown, then retry.'
    );
  }
  await dismissFlipkartOverlays(page);
  let ready = await safeWaitForFunction(
    page,
    (selectors) => selectors.some((selector) => document.querySelector(selector)),
    { timeout: 60_000 },
    RECALL_PAGE_READY
  );
  if (ready) {
    await dismissFlipkartOverlays(page);
    return;
  }

  // Attempt 2 (human-like): go via dashboard shell first, pause like a human,
  // then navigate to the recall route from inside the SPA.
  await captureRecallDiagnostics(page, 'deep-link-empty');
  await humanPause(2500);
  await page.goto('https://seller.flipkart.com/index.html#dashboard', { waitUntil: 'domcontentloaded', timeout: 60_000 }).catch(() => null);
  await settlePage(page);
  await humanPause(2500);
  const viaDashboard = await safeEvaluate(page, () => {
    const links = Array.from(document.querySelectorAll('a'));
    const recall = links.find((a) => /newRecall|recall/i.test(a.href || '') || /recall/i.test(a.innerText || ''));
    return recall ? recall.href : null;
  }).catch(() => null);
  if (viaDashboard) {
    await page.goto(viaDashboard, { waitUntil: 'domcontentloaded', timeout: 90_000 }).catch(() => null);
  } else {
    await page.goto(config.recallListUrl, { waitUntil: 'domcontentloaded', timeout: 90_000 }).catch(() => null);
  }
  await settlePage(page);
  await dismissFlipkartOverlays(page);
  ready = await safeWaitForFunction(
    page,
    (selectors) => selectors.some((selector) => document.querySelector(selector)),
    { timeout: 60_000 },
    RECALL_PAGE_READY
  );
  if (pageBouncedToMarketing(page)) {
    throw new Error(
      'Seller session was redirected to the public homepage - automatic login ran but Seller Hub did not keep the session (bot wall / expired cookies). No manual login required: the worker already retries login automatically from Settings credentials — wait for cooldown, then retry.'
    );
  }
  if (!ready) {
    // Attempt 3 (human-like): click through the SPA menu instead of deep-linking.
    const viaMenu = await clickRecallMenuInSpa(page);
    if (viaMenu) {
      await dismissFlipkartOverlays(page);
      return;
    }
    const diag = await captureRecallDiagnostics(page, 'retry-empty');
    const sample = diag?.textHead || '';
    const err = new Error(
      `Recall page did not show expected controls (url=${page.url()} textLen=${diag?.textLen ?? '?'} htmlLen=${diag?.htmlLen ?? '?'} text=${JSON.stringify(sample)} failedReq=${failedUrls.slice(-4).join('|')} consoleErr=${failedMsgs.slice(-3).join('|')}). Selectors may have drifted - update RECALL_PAGE_READY. Diagnostics saved under tmp/recall-diag/.`
    );
    err.code = 'RECALL_MOUNT_FAILED';
    throw err;
  }
  await dismissFlipkartOverlays(page);
}

async function clickBulkRecallFile(page) {
  return safeEvaluate(page, () => {
    const buttons = Array.from(document.querySelectorAll('button, [role="button"]'));
    const btn =
      document.querySelector('button.downloadRecallFile') ||
      buttons.find((el) => /bulk\s+recall\s+file/i.test((el.innerText || el.textContent || '').replace(/\s+/g, ' ')));
    if (!btn) return false;
    btn.scrollIntoView({ block: 'center', inline: 'center' });
    btn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    btn.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
    btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    btn.click();
    return true;
  });
}

async function downloadBulkRecallCsv(page, jobId, log) {
  await enableDownloads(page);
  const before = new Set(fs.existsSync(config.downloadDir) ? fs.readdirSync(config.downloadDir) : []);
  const interceptor = attachDownloadInterceptor(page, ({ url, cd, ct }) => {
    const text = `${url} ${cd} ${ct}`.toLowerCase();
    return /recall/.test(text) && (/csv|visibility|bulk|download|file/.test(text) || cd.includes('filename'));
  });

  const clicked = await clickBulkRecallFile(page);
  if (!clicked) {
    interceptor.dispose();
    throw new Error('Bulk Recall File button not found');
  }

  const start = Date.now();
  while (Date.now() - start < 90_000) {
    if (interceptor.state.buffer) {
      const text = interceptor.state.buffer.toString('utf8');
      interceptor.dispose();
      return text;
    }
    const filePath = await waitForDownloadFile({ before, timeoutMs: 500, extensions: ['.csv'] });
    if (filePath) {
      const text = fs.readFileSync(filePath, 'utf8');
      try {
        fs.unlinkSync(filePath);
      } catch (_) {
        /* ignore */
      }
      interceptor.dispose();
      return text;
    }
    await sleep(300);
  }
  interceptor.dispose();
  await appendLog(jobId, 'warn', 'Bulk recall download timed out', log);
  throw new Error('Bulk recall CSV download timed out');
}

const RECALL_SEARCH_SELECTORS = [
  'input[placeholder*="Search by Recall ID" i]',
  'input[placeholder*="Recall ID" i]',
  'input[placeholder*="Search by" i]',
  'input[type="search"]',
  'input[placeholder*="Search" i]',
];

async function findRecallSearchInput(page, timeoutMs = 45_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    for (const sel of RECALL_SEARCH_SELECTORS) {
      try {
        const h = await page.$(sel);
        if (!h) continue;
        const visible = await page.evaluate((el) => {
          const style = window.getComputedStyle(el);
          const rect = el.getBoundingClientRect();
          return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
        }, h).catch(() => false);
        if (visible) return sel;
      } catch (_) {}
    }
    await sleep(500);
  }
  return null;
}

async function searchRecall(page, searchId, { onTrace = null } = {}) {
  const trace = async (phase) => {
    if (!onTrace) return;
    try {
      const snap = await safeEvaluate(page, (sel, id) => {
        const el = document.querySelector(sel);
        const links = Array.from(document.querySelectorAll('a'))
          .map((a) => (a.innerText || '').replace(/\s+/g, ' ').trim())
          .filter((t) => t && /^\d{5,}$/.test(t));
        return { value: el ? el.value || '' : null, recallLinks: links.slice(0, 12), linkCount: links.length };
      }, selector, String(searchId)).catch(() => null);
      await onTrace(phase, snap);
    } catch (_) {}
  };
  let selector = await findRecallSearchInput(page, 45_000);
  if (!selector) {
    const diag = await captureRecallDiagnostics(page, 'search-input-missing');
    const inputs = await safeEvaluate(page, () => Array.from(document.querySelectorAll('input')).map((el) => ({
      ph: el.getAttribute('placeholder') || '',
      type: el.type || '',
      name: el.name || '',
      id: el.id || '',
      cls: (el.className || '').toString().slice(0, 80),
    })).slice(0, 20)).catch(() => []);
    throw new Error(
      `Recall search input not found (tried ${RECALL_SEARCH_SELECTORS.length} variants, textLen=${diag?.textLen ?? '?'}). Inputs on page: ${JSON.stringify(inputs).slice(0, 500)}`
    );
  }
  await page.waitForSelector(selector, { visible: true, timeout: 15_000 });
  // Type with verification: Puppeteer clicks do not throw when an overlay
  // covers the input, so confirm focus + value actually stick, retrying
  // while a loading mask may still cover the box.
  let typedOk = false;
  let covering = '';
  for (let attempt = 0; attempt < 4 && !typedOk; attempt += 1) {
    const probe = await safeEvaluate(page, (sel) => {
      const el = document.querySelector(sel);
      if (!el) return { found: false };
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const r = el.getBoundingClientRect();
      const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      const covered = top && top !== el && !el.contains(top);
      return {
        found: true,
        disabled: el.disabled === true || el.getAttribute('aria-disabled') === 'true',
        readOnly: el.readOnly === true,
        covered,
        covering: covered && top ? `${top.tagName}.${String(top.className || '').slice(0, 60)}` : '',
        value: el.value || '',
      };
    }, selector).catch(() => null);
    if (probe && !probe.found) break;
    if (probe && (probe.disabled || probe.readOnly)) {
      covering = 'disabled/readonly';
      await humanPause(2500);
      continue;
    }
    if (probe && probe.covered) {
      covering = probe.covering || 'overlay';
      await humanPause(2500);
      continue;
    }
    // Keystrokes demonstrably never land (focus stolen by the list's
    // polling re-renders), so set the value the React-approved way:
    // native setter + bubbling input event, which updates React state.
    await page.click(selector, { clickCount: 3 }).catch(() => null);
    await humanPause(300);
    const setOk = await safeEvaluate(page, (sel, text) => {
      const el = document.querySelector(sel);
      if (!el) return false;
      try { el.focus(); } catch (_) {}
      try {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(el, text);
      } catch (_) {
        el.value = text;
      }
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }, selector, String(searchId)).catch(() => false);
    await humanPause(500);
    const check = await safeEvaluate(page, (sel) => {
      const el = document.querySelector(sel);
      return el ? el.value || '' : null;
    }, selector).catch(() => null);
    if (setOk && check !== null && String(check).includes(String(searchId))) typedOk = true;
    else covering = `value-after-type=${JSON.stringify(check)}`;
  }
  if (!typedOk) {
    throw new Error(
      `Recall search box would not accept text (covering=${covering || 'unknown'}). The list overlay never cleared.`
    );
  }
  // NOTE: no synthetic input/change dispatch here — page.type already fires
  // trusted key events, and a synthetic event afterwards makes React reset
  // this controlled input to its (empty) state value, wiping the typed text.

  const searchButton = await safeEvaluate(page, (sel) => {
    function centerOf(el) {
      const rect = el.getBoundingClientRect();
      return {
        ok: true,
        x: rect.left + rect.width / 2,
        y: rect.top + rect.height / 2,
        width: rect.width,
        height: rect.height,
      };
    }
    const input = document.querySelector(sel) || document.querySelector('input[placeholder*="Search by Recall ID" i]');
    const inputRect = input?.getBoundingClientRect();
    const root = input?.closest('div')?.parentElement || input?.parentElement || document;
    const localControls = Array.from(root.querySelectorAll('button, [role="button"], svg, i')).filter((el) => {
      const rect = el.getBoundingClientRect();
      const text = (el.innerText || el.getAttribute('aria-label') || el.className || '').toString();
      if (rect.width <= 0 || rect.height <= 0) return false;
      if (/clear|close|cross|times/i.test(text)) return false;
      if (/search|magnifier/i.test(text)) return true;
      return inputRect && rect.left >= inputRect.right - 8;
    });
    localControls.sort((a, b) => b.getBoundingClientRect().left - a.getBoundingClientRect().left);
    const local = localControls[0];
    if (local) {
      const target = local.closest('button, [role="button"]') || local;
      return centerOf(target);
    }
    const nodes = Array.from(document.querySelectorAll('button, [role="button"], i, svg'));
    const search = nodes.find((el) => {
      const text = (el.innerText || el.getAttribute('aria-label') || el.className || '').toString();
      return /search|magnifier/i.test(text);
    });
    if (search) {
      return centerOf(search.closest('button, [role="button"]') || search);
    }
    return { ok: false };
  }, selector);
  // Verify the typed text actually stuck in the box; re-type once if cleared.
  const boxValue = await safeEvaluate(page, (sel) => {
    const el = document.querySelector(sel);
    return el ? (el.value || '') : null;
  }, selector).catch(() => null);
  if (boxValue !== null && !String(boxValue).includes(String(searchId))) {
    await page.click(selector, { clickCount: 3 }).catch(() => null);
    await page.keyboard.press('Backspace').catch(() => null);
    await page.type(selector, String(searchId), { delay: 35 }).catch(() => null);
    await humanPause(600);
  }
  // Submit while the box still has focus: Enter first (no mouse movement,
  // so no blur-clear can wipe the text), then the magnifier icon.
  // Never click Apply for a text search — it re-fetches the unfiltered list.
  await trace('typed');
  await page.keyboard.press('Enter').catch(() => null);
  await humanPause(2000);
  await trace('after-enter');
  if (searchButton.ok) {
    await page.mouse.move(searchButton.x, searchButton.y);
    await page.mouse.click(searchButton.x, searchButton.y, { delay: 40 });
    await humanPause(2000);
    await trace('after-magnifier');
  }

  await safeWaitForFunction(
    page,
    (id) => {
      // Require the ID inside a recall link / row — a filter chip can echo
      // the search term while the result list is still empty. Observed DOM:
      // each recall is an <a> with the numeric ID plus a SEE DETAILS button.
      const links = Array.from(document.querySelectorAll('a'));
      const inRow = links.some((el) => (el.innerText || el.textContent || '').includes(id));
      const text = document.body?.innerText || '';
      return inRow && !/Loading|Please wait/i.test(text);
    },
    { timeout: 45_000 },
    String(searchId)
  );
  await humanPause(800);
}

/**
 * Click the list status tab matching the candidate (e.g. Completed) like a
 * human, then wait for its rows. The search box only finds recalls shown
 * under the active tab.
 */
async function clickRecallStatusTab(page, status) {
  const wanted = String(status || '').trim().toLowerCase();
  if (!wanted) return false;
  const clicked = await safeEvaluate(page, (want) => {
    const all = Array.from(document.querySelectorAll('button, [role="tab"], a, li, span, div'));
    const target = all.find((el) => {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      return (el.innerText || '').replace(/\s+/g, ' ').trim().toLowerCase() === want;
    });
    if (!target) return false;
    target.scrollIntoView({ block: 'center', inline: 'center' });
    (target.closest('button, [role="tab"], a') || target).click();
    return true;
  }, wanted).catch(() => false);
  if (!clicked) return false;
  await humanPause(2000);
  await safeWaitForFunction(
    page,
    () => !/Loading|Please wait/i.test(document.body?.innerText || ''),
    { timeout: 30_000 }
  ).catch(() => null);
  await humanPause(1200);
  return true;
}

async function openRecallRowMenu(page, searchIdOrIds) {
  const ids = [...new Set([searchIdOrIds].flat().map((s) => String(s)).filter(Boolean))];
  const target = await safeEvaluate(page, (idList) => {
    function visible(el) {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    }
    function centerOf(el) {
      const rect = el.getBoundingClientRect();
      return {
        x: rect.left + rect.width / 2,
        y: rect.top + rect.height / 2,
        width: rect.width,
        height: rect.height,
      };
    }
    // Observed DOM: each recall row is an <a> with the numeric recall ID
    // plus a "SEE DETAILS" button (no ellipsis menu).
    const bodyText = document.body?.innerText || '';
    if (!idList.some((id) => bodyText.includes(id))) return { ok: false, reason: 'recall id not visible' };

    const link = Array.from(document.querySelectorAll('a')).find((el) => {
      if (!visible(el)) return false;
      const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
      return idList.some((id) => text.includes(id));
    });
    if (!link) return { ok: false, reason: 'recall link not found' };

    link.scrollIntoView({ block: 'center', inline: 'center' });
    let container = link.closest('tr, [role="row"], li, div');
    for (let depth = 0; container && depth < 15; depth += 1) {
      const btns = Array.from(container.querySelectorAll('button, [role="button"], a')).filter((el) =>
        /see\s+details/i.test((el.innerText || '').replace(/\s+/g, ' ').trim())
      );
      const seeDetails = btns.find(visible);
      if (seeDetails) {
        seeDetails.scrollIntoView({ block: 'center', inline: 'center' });
        return { ok: true, direct: false, ...centerOf(seeDetails) };
      }
      container = container.parentElement;
    }
    // Fallback: SEE DETAILS button on the same visual row (y-proximity).
    const linkRect = link.getBoundingClientRect();
    const sameRow = Array.from(document.querySelectorAll('button, [role="button"]'))
      .filter(visible)
      .filter((el) => /see\s+details/i.test((el.innerText || '').replace(/\s+/g, ' ').trim()))
      .filter((el) => {
        const r = el.getBoundingClientRect();
        return Math.abs(r.top + r.height / 2 - (linkRect.top + linkRect.height / 2)) < 120;
      });
    if (sameRow.length) {
      sameRow.sort(
        (a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left
      );
      const btn = sameRow[sameRow.length - 1];
      btn.scrollIntoView({ block: 'center', inline: 'center' });
      return { ok: true, direct: false, ...centerOf(btn) };
    }
    // Last resort: the recall link itself usually navigates to the detail
    // view — click it and let the download-control step take over.
    return { ok: true, direct: false, ...centerOf(link), viaLink: true };
  }, ids);
  if (!target.ok) return target;
  await page.mouse.move(target.x, target.y);
  await page.mouse.click(target.x, target.y, { delay: 40 });
  return target;
}

async function clickDownloadFileMenuItem(page) {
  const target = await safeEvaluate(page, () => {
    function visible(el) {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    }
    function centerOf(el) {
      const rect = el.getBoundingClientRect();
      return {
        x: rect.left + rect.width / 2,
        y: rect.top + rect.height / 2,
        width: rect.width,
        height: rect.height,
      };
    }

    const isDownloadFile = (el) => {
      const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
      const label = (el.getAttribute('label') || '').trim();
      return (/^download\s+file$/i.test(text) || /^download\s+file$/i.test(label)) && visible(el);
    };

    const preferredNodes = Array.from(
      document.querySelectorAll(
        [
          'li[label="Download File"]',
          'li.styles__ListItem-sc-4vyflt-1',
          'li[class*="ListItem"]',
          '[label="Download File"]',
        ].join(',')
      )
    );
    const item =
      preferredNodes.find(isDownloadFile) ||
      Array.from(document.querySelectorAll('button, [role="button"], a, li')).find(isDownloadFile);
    if (!item) return { ok: false };
    const clickTarget = item.closest('button, [role="button"], a') || item;
    clickTarget.scrollIntoView({ block: 'center', inline: 'center' });
    return { ok: true, ...centerOf(clickTarget) };
  });
  if (!target.ok) return false;
  await page.mouse.move(target.x, target.y);
  await page.mouse.click(target.x, target.y, { delay: 40 });
  return true;
}

async function downloadRecallDetailFile(page, candidate, jobId, log) {
  await enableDownloads(page);
  const before = new Set(fs.existsSync(config.downloadDir) ? fs.readdirSync(config.downloadDir) : []);
  // The list is tabbed by status: open the candidate's tab first so the
  // search box can actually find it.
  const tabOk = await clickRecallStatusTab(page, candidate.current_status);
  await appendLog(jobId, tabOk ? 'info' : 'warn', tabOk ? `Opened ${candidate.current_status} recalls tab` : `Status tab not found for ${candidate.current_status} - searching anyway`, log);
  // Fallback when the search box will not filter (observed: typed text does
  // not stick): walk the list pages human-like via SEE NEXT and open the
  // row directly. Returns the openRecallRowMenu result.
  async function firstRowId() {
    return safeEvaluate(page, () => {
      const links = Array.from(document.querySelectorAll('a'))
        .map((a) => (a.innerText || '').replace(/\s+/g, ' ').trim())
        .filter((t) => /^\d{5,}$/.test(t));
      return links[0] || null;
    }).catch(() => null);
  }
  async function scanPagesForRecall(ids, maxPages = 12) {
    let lastFirst = await firstRowId();
    let stuckCount = 0;
    for (let p = 0; p < maxPages; p += 1) {
      const found = await openRecallRowMenu(page, ids);
      if (found.ok) return found;
      if (found.reason !== 'recall id not visible') return found;
      // Desktop pager = PageNavigatorContainer with a number input (SEE NEXT
      // is a hidden mobile element, display:none). Drive it human-like:
      // scroll to the bottom pager, click its next arrow, else type the
      // next page number and press Enter.
      await safeEvaluate(page, () => {
        window.scrollTo(0, document.body.scrollHeight);
        const scrollers = Array.from(document.querySelectorAll('div')).filter((el) => {
          const s = window.getComputedStyle(el);
          return (s.overflowY === 'auto' || s.overflowY === 'scroll') && el.scrollHeight > el.clientHeight;
        });
        for (const el of scrollers) el.scrollTop = el.scrollHeight;
      }).catch(() => null);
      await humanPause(2000);
      const advanced = await safeEvaluate(page, (want) => {
        const containers = Array.from(document.querySelectorAll('div')).filter((el) =>
          /PageNavigatorContainer/.test(el.className || '')
        );
        const pager = containers[containers.length - 1] || document;
        const visible = (el) => {
          const r = el.getBoundingClientRect();
          const s = window.getComputedStyle(el);
          return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
        };
        // Next arrow inside the pager (>, », →, or chevron icon button).
        const ctrls = Array.from(pager.querySelectorAll('a, button, [role="button"], i, svg, span'));
        const arrow = ctrls.find((el) => {
          if (!visible(el)) return false;
          const t = (el.innerText || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
          const cls = String(el.className || '');
          return /^(>|»|→|next)$/i.test(t) || /chevron-right|arrow-right|angle-right|caret-right|next/i.test(cls);
        });
        if (arrow) {
          const target = arrow.closest('a, button, [role="button"]') || arrow;
          if (target.getAttribute('disabled') != null || target.getAttribute('aria-disabled') === 'true') {
            return { moved: false, reason: 'next-disabled' };
          }
          target.scrollIntoView({ block: 'center', inline: 'center' });
          const r = target.getBoundingClientRect();
          return { moved: 'click', x: r.left + r.width / 2, y: r.top + r.height / 2 };
        }
        // Fallback: type the next page number into the pager input.
        const input = pager.querySelector('input[type="number"], input');
        if (input && visible(input)) {
          const cur = parseInt(input.value || '1', 10) || 1;
          try {
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
            setter.call(input, String(cur + 1));
          } catch (_) {
            input.value = String(cur + 1);
          }
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.dispatchEvent(new Event('change', { bubbles: true }));
          input.focus();
          return { moved: 'type-enter', page: cur + 1 };
        }
        return { moved: false, reason: 'no-pager-control' };
      }, 0).catch(() => null);
      if (!advanced || !advanced.moved) {
        return { ok: false, reason: `recall id not visible (pager: ${(advanced && advanced.reason) || 'not-found'})` };
      }
      if (advanced.moved === 'click') {
        await page.mouse.move(advanced.x, advanced.y, { steps: 6 });
        await page.mouse.click(advanced.x, advanced.y, { delay: 60 });
      } else {
        await page.keyboard.press('Enter').catch(() => null);
      }
      await settlePage(page);
      await humanPause(2000);
      await safeWaitForFunction(
        page,
        () => !/Loading|Please wait/i.test(document.body?.innerText || ''),
        { timeout: 30_000 }
      ).catch(() => null);
      // Progress check: if the first row did not change twice in a row the
      // pager is not advancing (arrow missed / number not committed) — stop
      // instead of re-scanning the same page.
      const cur = await firstRowId();
      if (cur && cur === lastFirst) {
        stuckCount += 1;
        if (stuckCount >= 2) return { ok: false, reason: `recall id not visible (pager stuck on row ${cur})` };
      } else {
        stuckCount = 0;
        lastFirst = cur;
      }
      await appendLog(jobId, 'info', `Page scan ${p + 1}: first row ${cur}`, log).catch(() => null);
    }
    return { ok: false, reason: 'recall id not visible (page scan exhausted)' };
  }
  // Try the full recall ID first (e.g. SP_5419716), then the numeric part:
  // the list search accepts one form more reliably than the other.
  const searchIds = [...new Set([candidate.recall_id, candidate.recall_search_id].map((s) => String(s || '')).filter(Boolean))];
  let opened = null;
  const tracer = async (phase, snap) => {
    await appendLog(jobId, 'info', `Search trace ${phase}: box=${JSON.stringify(snap?.value ?? null)} links=${snap?.linkCount ?? '?'} [${(snap?.recallLinks || []).slice(0, 6).join(',')}]`, log);
  };
  for (const searchId of searchIds) {
    await searchRecall(page, searchId, { onTrace: tracer });
    opened = await openRecallRowMenu(page, searchIds);
    if (opened.ok) break;
    await humanPause(1200);
  }
  if ((!opened || !opened.ok) && opened && opened.reason === 'recall id not visible') {
    await appendLog(jobId, 'info', 'Search box did not filter - scanning list pages human-like (SEE NEXT)', log);
    // Sort by Recall ID ascending so smaller IDs (older recalls) surface early.
    const sorted = await safeEvaluate(page, () => {
      const headers = Array.from(document.querySelectorAll('th, [role="columnheader"]'));
      const h = headers.find((el) => /recall\s*id/i.test((el.innerText || '').replace(/\s+/g, ' ')));
      if (!h) return 'no-header';
      h.scrollIntoView({ block: 'center', inline: 'center' });
      h.click();
      return 'clicked';
    }).catch(() => 'error');
    if (sorted === 'clicked') {
      await humanPause(2500);
      await safeWaitForFunction(
        page,
        () => !/Loading|Please wait/i.test(document.body?.innerText || ''),
        { timeout: 30_000 }
      ).catch(() => null);
      opened = await openRecallRowMenu(page, searchIds);
      if (opened.ok) await appendLog(jobId, 'info', 'Recall row found after sort', log);
    }
    if (!opened.ok) opened = await scanPagesForRecall(searchIds, 20);
    if (opened.ok) await appendLog(jobId, 'info', 'Recall row found by page scan', log);
  }
  if (!opened || !opened.ok) {
    const diag = await captureRecallDiagnostics(page, 'row-menu-missing').catch(() => null);
    try {
      const dom = await safeEvaluate(page, () => ({
        inputs: Array.from(document.querySelectorAll('input')).map((el) => ({
          ph: el.getAttribute('placeholder') || '', value: el.value || '', type: el.type || '',
          cls: String(el.className || '').slice(0, 60), id: el.id || '', name: el.name || '',
          rect: (() => { const r = el.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height), y: Math.round(r.top) }; })(),
        })),
        buttons: Array.from(document.querySelectorAll('button, [role="tab"], [role="button"], a'))
          .map((el) => ({
            text: (el.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 40),
            role: el.getAttribute('role') || el.tagName, sel: el.getAttribute('aria-selected') || '',
            cls: String(el.className || '').slice(0, 60),
          }))
          .filter((b) => b.text && b.text.length <= 40)
          .slice(0, 60),
      })).catch(() => null);
      if (dom) {
        const dir = path.join(__dirname, '..', '..', 'tmp', 'recall-diag');
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, `recall-dom-${Date.now()}.json`), JSON.stringify(dom, null, 2));
      }
      // Pager forensics: SEE NEXT element + ancestors + nearby pager HTML.
      try {
        const pager = await safeEvaluate(page, () => {
          const all = Array.from(document.querySelectorAll('a, button, [role="button"], input, div, span'));
          const seeNext = all.find((el) => /see\s*next/i.test((el.innerText || '').replace(/\s+/g, ' ')));
          const info = seeNext ? {
            tag: seeNext.tagName, text: (seeNext.innerText || '').slice(0, 80),
            cls: String(seeNext.className || '').slice(0, 120),
            display: window.getComputedStyle(seeNext).display,
            rect: (() => { const r = seeNext.getBoundingClientRect(); return { w: Math.round(r.w), h: Math.round(r.h), y: Math.round(r.top) }; })(),
            ancestors: (() => { const chain = []; let p = seeNext.parentElement; for (let i = 0; i < 4 && p; i += 1) { chain.push(`${p.tagName}.${String(p.className || '').slice(0, 60)}`); p = p.parentElement; } return chain; })(),
          } : null;
          const numbered = Array.from(document.querySelectorAll('input[type="number"]')).map((el) => {
            const r = el.getBoundingClientRect();
            return { value: el.value, w: Math.round(r.width), y: Math.round(r.top), parent: `${el.parentElement?.tagName}.${String(el.parentElement?.className || '').slice(0, 80)}` };
          });
          return { seeNext: info, numbered };
        }).catch(() => null);
        if (pager) {
          const dir = path.join(__dirname, '..', '..', 'tmp', 'recall-diag');
          fs.writeFileSync(path.join(dir, `recall-pager-${Date.now()}.json`), JSON.stringify(pager, null, 2));
        }
      } catch (_) {}
    } catch (_) {}
    try {
      const shot = path.join(__dirname, '..', '..', 'tmp', 'recall-diag', `recall-list-${Date.now()}.jpg`);
      await page.screenshot({ path: shot, type: 'jpeg', quality: 60, fullPage: false }).catch(() => null);
    } catch (_) {}
    const listState = await safeEvaluate(page, () => {
      const bodyText = (document.body?.innerText || '').replace(/\s+/g, ' ').trim();
      const inputs = Array.from(document.querySelectorAll('input')).map((el) => el.value || '').filter(Boolean);
      const rows = document.querySelectorAll('table tbody tr, [role="row"]').length;
      const tabs = Array.from(document.querySelectorAll('button, [role="tab"], a'))
        .map((el) => (el.innerText || '').replace(/\s+/g, ' ').trim())
        .filter((t) => t && /complet|dispatch|pick|recall|state/i.test(t))
        .slice(0, 8);
      return { textHead: bodyText.slice(0, 600), textLen: bodyText.length, inputs, rows, tabs };
    }).catch(() => null);
    throw new Error(
      `Could not open action menu for ${candidate.recall_search_id} (${candidate.recall_id}): ${opened ? opened.reason : 'unknown'} ` +
      `rows=${listState?.rows ?? '?'} tabs=${JSON.stringify(listState?.tabs ?? [])} ` +
      `searchInputs=${JSON.stringify(listState?.inputs ?? []).slice(0, 120)} ` +
      `pageText=${JSON.stringify((listState?.textHead || diag?.textHead || '')).slice(0, 400)}`
    );
  }
  if (!opened.direct) {
    // SEE DETAILS opens the recall detail view: settle, snapshot it for
    // diagnostics, then click whatever download control it offers.
    await settlePage(page);
    await humanPause(2000);
    try {
      const detail = await safeEvaluate(page, () => ({
        textHead: ((document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 600)),
        buttons: Array.from(document.querySelectorAll('button, [role="button"], a, li'))
          .map((el) => (el.innerText || el.getAttribute('label') || '').replace(/\s+/g, ' ').trim().slice(0, 40))
          .filter((t) => t)
          .slice(0, 40),
      })).catch(() => null);
      if (detail) {
        const dir = path.join(__dirname, '..', '..', 'tmp', 'recall-diag');
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, `recall-detail-${Date.now()}.json`), JSON.stringify(detail, null, 2));
        await appendLog(jobId, 'info', `Recall detail view: ${(detail.textHead || '').slice(0, 200)}`, log);
      }
    } catch (_) {}
    await safeWaitForFunction(
      page,
      () =>
        Array.from(
          document.querySelectorAll('li[label="Download File"], li[class*="ListItem"], [label="Download File"], button, [role="button"], a, li')
        ).some((el) => {
          const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
          const label = (el.getAttribute('label') || '').trim();
          const rect = el.getBoundingClientRect();
          const style = window.getComputedStyle(el);
          return (
            (/^download\s+file$/i.test(text) || /^download\s+file$/i.test(label) || /^download$/i.test(text)) &&
            rect.width > 0 &&
            rect.height > 0 &&
            style.display !== 'none' &&
            style.visibility !== 'hidden'
          );
        }),
      { timeout: 15_000 }
    ).catch(() => null);
    let clicked = await clickDownloadFileMenuItem(page);
    if (!clicked) {
      // Direct download button on the detail view (no menu).
      clicked = await safeEvaluate(page, () => {
        const all = Array.from(document.querySelectorAll('button, [role="button"], a'));
        const btn = all.find((el) => {
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return false;
          return /^download(\s+file)?$/i.test((el.innerText || '').replace(/\s+/g, ' ').trim());
        });
        if (!btn) return false;
        btn.scrollIntoView({ block: 'center', inline: 'center' });
        btn.click();
        return true;
      }).catch(() => false);
    }
    if (!clicked) throw new Error(`Download File control not found for ${candidate.recall_search_id}`);
  }

  const filePath = await waitForDownloadFile({
    before,
    timeoutMs: 90_000,
    extensions: ['.xlsx', '.xls', '.csv', '.zip'],
  });
  if (!filePath) {
    await appendLog(jobId, 'warn', `Detail download timed out for ${candidate.recall_id}`, log);
    throw new Error(`Detail file download timed out for ${candidate.recall_id}`);
  }
  return filePath;
}

function cleanupRecallRuntimeArtifacts() {
  cleanupDownloadDir();
  clearStaleChromeProfiles({
    olderThanMs: Math.max(
      60_000,
      Number(process.env.RECALL_STALE_PROFILE_MAX_AGE_MS || 6 * 60 * 60 * 1000)
    ),
  });
}

async function upsertCandidates(jobId, candidates) {
  for (const c of candidates) {
    await db.query(
      `INSERT INTO flipkart_recall_candidates (
         recall_id, recall_search_id, warehouse_id, current_status, action_date, action_key,
         raw_row, first_seen_job_id, last_seen_job_id, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$8,now())
       ON CONFLICT (recall_id, warehouse_id, action_key) DO UPDATE SET
         recall_search_id = EXCLUDED.recall_search_id,
         current_status = EXCLUDED.current_status,
         raw_row = EXCLUDED.raw_row,
         last_seen_job_id = EXCLUDED.last_seen_job_id,
         updated_at = now(),
         error_message = NULL`,
      [
        c.recall_id,
        c.recall_search_id,
        c.warehouse_id,
        c.current_status,
        c.action_date,
        c.action_key,
        JSON.stringify(c.raw_row || {}),
        jobId,
      ]
    );
  }
}

function dbValue(value) {
  return value === '' ? null : value;
}

async function upsertDetailRows(jobId, candidate, rows) {
  for (const row of rows) {
    await db.query(
      `INSERT INTO flipkart_recall_detail_rows (
         recall_id, recall_search_id, warehouse_id, action_date, row_key,
         product_name, fsn, listing_id, sku_id, model_id, style_code, size, color, isbn, brand,
         requested_quantity, dispatched_quantity, delivered_quantity, wsn, order_id, return_id,
         investigation_reason, return_reason, spf, raw_row, job_id, updated_at
       ) VALUES (
         $1,$2,$3,$4,$5,
         $6,$7,$8,$9,$10,$11,$12,$13,$14,$15,
         $16,$17,$18,$19,$20,$21,
         $22,$23,$24,$25::jsonb,$26,now()
       )
       ON CONFLICT (recall_id, row_key) DO UPDATE SET
         warehouse_id = EXCLUDED.warehouse_id,
         action_date = EXCLUDED.action_date,
         product_name = EXCLUDED.product_name,
         fsn = EXCLUDED.fsn,
         listing_id = EXCLUDED.listing_id,
         sku_id = EXCLUDED.sku_id,
         model_id = EXCLUDED.model_id,
         style_code = EXCLUDED.style_code,
         size = EXCLUDED.size,
         color = EXCLUDED.color,
         isbn = EXCLUDED.isbn,
         brand = EXCLUDED.brand,
         requested_quantity = EXCLUDED.requested_quantity,
         dispatched_quantity = EXCLUDED.dispatched_quantity,
         delivered_quantity = EXCLUDED.delivered_quantity,
         wsn = EXCLUDED.wsn,
         order_id = EXCLUDED.order_id,
         return_id = EXCLUDED.return_id,
         investigation_reason = EXCLUDED.investigation_reason,
         return_reason = EXCLUDED.return_reason,
         spf = EXCLUDED.spf,
         raw_row = EXCLUDED.raw_row,
         job_id = EXCLUDED.job_id,
         updated_at = now()`,
      [
        candidate.recall_id,
        candidate.recall_search_id,
        candidate.warehouse_id,
        candidate.action_date,
        row.row_key,
        dbValue(row.product_name),
        dbValue(row.fsn),
        dbValue(row.listing_id),
        dbValue(row.sku_id),
        dbValue(row.model_id),
        dbValue(row.style_code),
        dbValue(row.size),
        dbValue(row.color),
        dbValue(row.isbn),
        dbValue(row.brand),
        row.requested_quantity,
        row.dispatched_quantity,
        row.delivered_quantity,
        dbValue(row.wsn),
        dbValue(row.order_id),
        dbValue(row.return_id),
        dbValue(row.investigation_reason),
        dbValue(row.return_reason),
        dbValue(row.spf),
        JSON.stringify(row.raw_row || {}),
        jobId,
      ]
    );
  }
}

async function markCandidate(candidate, fields) {
  const allowed = {
    detail_rows: fields.detail_rows,
    appended_rows: fields.appended_rows,
    sheet_appended_at: fields.sheet_appended_at,
    skip_reason: fields.skip_reason,
    error_message: fields.error_message,
  };
  const entries = Object.entries(allowed).filter(([, value]) => value !== undefined);
  if (!entries.length) return;
  const sets = entries.map(([key], index) => `${key} = $${index + 1}`);
  const params = entries.map(([, value]) => value);
  params.push(candidate.recall_id, candidate.warehouse_id, candidate.action_key);
  await db.query(
    `UPDATE flipkart_recall_candidates
     SET ${sets.join(', ')}, updated_at = now()
     WHERE recall_id = $${params.length - 2}
       AND warehouse_id = $${params.length - 1}
       AND action_key = $${params.length}`,
    params
  );
}

async function runRecallScrape(
  jobId,
  { shouldAbort = () => false, onPreview = null, log = defaultLog(jobId) } = {}
) {
  await db.ensureSchema();
  const failed = [];
  let processed = 0;
  let skipped = 0;
  let appendedRows = 0;
  let browser = null;

  try {
    await updateJob(jobId, { status: 'running' });
    const sellerCreds = await getSellerCredentials({ fresh: true });
    if (!sellerCreds.email || !sellerCreds.password) {
      throw new Error('Flipkart seller email/password missing - set them in Admin Settings');
    }
    await appendLog(jobId, 'info', `Using Flipkart seller account: ${sellerCreds.email}`, log);

    // Stable per-worker browser profile: same fingerprint, cookies and storage
    // across runs (far less suspicious than a fresh temp profile every time).
    // Do NOT share the seller profile with other workers (Chrome profile lock).
    browser = await launchBrowser({ persistent: true, profileName: 'chrome-recall-profile' });
    const page = await browser.newPage();
    await preparePage(page);
    await page.setUserAgent(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
    );
    await page.setViewport({ width: 1366, height: 900 });

    await ensureLoggedIn(page, jobId, sellerCreds, log);
    try {
      await navigateToRecallPage(page);
    } catch (navErr) {
      // Restored sessions sometimes leave the FA recall micro-frontend
      // unmounted (dashboard home renders instead). Retry once: forced fresh
      // Settings login (re-types email + password, no restore shortcut),
      // then navigate again — still fully automatic, no manual login.
      if (navErr && navErr.code !== 'RECALL_MOUNT_FAILED') throw navErr;
      await appendLog(jobId, 'warn', 'Recall module did not mount on restored session - forcing fresh Settings login and retrying once', log);
      await forceFreshSettingsLogin(page, jobId, sellerCreds, log);
      await humanPause(2500);
      await navigateToRecallPage(page);
      await appendLog(jobId, 'info', 'Recall page mounted after fresh Settings login', log);
    }
    await pushPreview(page, onPreview);
    if (await detectCaptcha(page)) throw new Error('CAPTCHA detected before recall scrape');

    await appendLog(jobId, 'info', 'Downloading Bulk Recall File', log);
    const bulkCsv = await downloadBulkRecallCsv(page, jobId, log);
    const candidates = parseBulkRecallCsv(bulkCsv);
    await upsertCandidates(jobId, candidates);
    await updateJob(jobId, { total_recalls: candidates.length });
    await appendLog(
      jobId,
      'info',
      `Bulk file parsed: ${candidates.length} recall(s) with statuses ${config.recallStatusFilter.join(', ')}`,
      log
    );

    let existingSheetRecalls = new Set();
    if (googleSheets.enabled()) {
      await appendLog(jobId, 'info', `Checking existing Recall IDs in Google Sheet ${config.recallSheetName}`, log);
      existingSheetRecalls = await googleSheets.listExistingRecallIds();
      await appendLog(jobId, 'info', `Google Sheet lookup loaded: ${existingSheetRecalls.size} recall ID(s)`, log);
    } else if (String(process.env.RECALL_REQUIRE_GOOGLE_SHEET || 'true').toLowerCase() !== 'false') {
      throw new Error(
        googleSheets.getCredentialIssue() ||
          'Google Sheets credentials missing - set GOOGLE_SERVICE_ACCOUNT_JSON, then share the Sheet with its client_email'
      );
    } else {
      await appendLog(jobId, 'warn', 'Google Sheets disabled - detail rows will be stored locally only', log);
    }

    const max = Number(process.env.RECALL_MAX_IDS || 0);
    const seenInRun = new Set();
    const newCandidates = [];
    let sheetSkipCount = 0;
    let duplicateInBulkCount = 0;

    for (const candidate of candidates) {
      const lookupId = googleSheets.normalizeRecallForLookup(candidate.recall_id);
      if (lookupId && existingSheetRecalls.has(lookupId)) {
        sheetSkipCount += 1;
        skipped += 1;
        await markCandidate(candidate, { skip_reason: 'already_in_sheet', error_message: null });
        continue;
      }
      if (lookupId && seenInRun.has(lookupId)) {
        duplicateInBulkCount += 1;
        skipped += 1;
        await markCandidate(candidate, { skip_reason: 'duplicate_recall_id_in_bulk', error_message: null });
        continue;
      }
      if (lookupId) seenInRun.add(lookupId);
      newCandidates.push(candidate);
    }

    const queue = max > 0 ? newCandidates.slice(0, max) : newCandidates;
    await updateJob(jobId, { skipped, appended_rows: appendedRows });
    if (sheetSkipCount > 0 || duplicateInBulkCount > 0) {
      await appendLog(
        jobId,
        'info',
        `Pre-skip complete: ${sheetSkipCount} already in Sheet, ${duplicateInBulkCount} duplicate in bulk, ${newCandidates.length} new recall ID(s)`,
        log
      );
    }
    if (max > 0 && newCandidates.length > max) {
      await appendLog(jobId, 'info', `Limiting recall processing to first ${max} new ID(s)`, log);
    }

    for (const candidate of queue) {
      if (shouldAbort()) {
        await appendLog(jobId, 'warn', 'Stop requested - ending recall scrape early', log);
        await updateJob(jobId, {
          status: 'cancelled',
          processed,
          skipped,
          appended_rows: appendedRows,
          failed_recalls: JSON.stringify(failed),
          finished_at: new Date(),
        });
        return { status: 'cancelled', processed, skipped, appendedRows, failed };
      }

      const lookupId = googleSheets.normalizeRecallForLookup(candidate.recall_id);
      const localDone = await db.query(
        `SELECT sheet_appended_at FROM flipkart_recall_candidates
         WHERE recall_id = $1 AND warehouse_id = $2 AND action_key = $3`,
        [candidate.recall_id, candidate.warehouse_id, candidate.action_key]
      );
      if (existingSheetRecalls.has(lookupId) || localDone.rows[0]?.sheet_appended_at) {
        skipped += 1;
        await markCandidate(candidate, { skip_reason: 'already_in_sheet' });
        await updateJob(jobId, { processed, skipped, appended_rows: appendedRows });
        await appendLog(jobId, 'info', `Skipping ${candidate.recall_id} - already in Sheet`, log);
        continue;
      }

      let detailPath = null;
      try {
        await appendLog(
          jobId,
          'info',
          `Downloading detail file for ${candidate.recall_id} - search: ${candidate.recall_search_id} (${candidate.warehouse_id}, ${formatDateForSheet(candidate.action_date, candidate.action_raw)})`,
          log
        );
        detailPath = await downloadRecallDetailFile(page, candidate, jobId, log);
        const detailRows = await parseRecallDetailWorkbook(detailPath);
        if (!detailRows.length) throw new Error('Downloaded detail file has no rows');
        await upsertDetailRows(jobId, candidate, detailRows);

        let appended = 0;
        if (googleSheets.enabled()) {
          const values = detailRowsToSheetValues(candidate, detailRows);
          const result = await googleSheets.appendRows({ values });
          appended = result.appendedRows || values.length;
          existingSheetRecalls.add(lookupId);
          await db.query(
            `UPDATE flipkart_recall_detail_rows SET appended_at = now()
             WHERE recall_id = $1 AND job_id = $2`,
            [candidate.recall_id, jobId]
          );
        }

        await markCandidate(candidate, {
          detail_rows: detailRows.length,
          appended_rows: appended,
          sheet_appended_at: googleSheets.enabled() ? new Date() : null,
          skip_reason: null,
          error_message: null,
        });
        processed += 1;
        appendedRows += appended;
        await updateJob(jobId, { processed, skipped, appended_rows: appendedRows });
        await appendLog(
          jobId,
          'info',
          `Saved ${candidate.recall_id}: detail rows=${detailRows.length}, sheet rows=${appended}`,
          log
        );
        await persistSession(page, sellerCreds.email);
        await pushPreview(page, onPreview);
        await sleep(Math.max(700, Number(process.env.RECALL_PAUSE_MS || 1200)));
      } catch (err) {
        const message = err.message || String(err);
        failed.push({
          recall_id: candidate.recall_id,
          warehouse_id: candidate.warehouse_id,
          error: message,
        });
        await markCandidate(candidate, { error_message: message });
        await updateJob(jobId, {
          processed,
          skipped,
          appended_rows: appendedRows,
          failed_recalls: JSON.stringify(failed),
        });
        await appendLog(jobId, 'warn', `${candidate.recall_id} failed: ${message}`, log);
        if (/captcha/i.test(message)) throw err;
      } finally {
        if (detailPath) {
          try {
            fs.unlinkSync(detailPath);
          } catch (_) {
            /* ignore */
          }
        }
        cleanupDownloadDir();
      }
    }

    const status = failed.length ? (processed > 0 || skipped > 0 ? 'partial' : 'failed') : 'success';
    await updateJob(jobId, {
      status,
      processed,
      skipped,
      appended_rows: appendedRows,
      failed_recalls: JSON.stringify(failed),
      finished_at: new Date(),
      error_message: status === 'failed' ? 'Recall scrape failed' : null,
    });
    await appendLog(jobId, status === 'success' ? 'info' : 'warn', `Recall job finished: ${status}`, log);
    return { status, processed, skipped, appendedRows, failed };
  } catch (err) {
    await updateJob(jobId, {
      status: 'failed',
      error_message: err.message,
      failed_recalls: JSON.stringify(failed),
      processed,
      skipped,
      appended_rows: appendedRows,
      finished_at: new Date(),
    });
    await appendLog(jobId, 'error', err.message, log);
    throw err;
  } finally {
    if (browser) {
      try {
        await closeBrowser(browser);
      } catch (_) {
        /* ignore */
      }
    }
    cleanupRecallRuntimeArtifacts();
  }
}

module.exports = {
  runRecallScrape,
  waitForDownloadFile,
  navigateToRecallPage,
  downloadBulkRecallCsv,
  downloadRecallDetailFile,
};
