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
}

async function loadSession(email) {
  const { rows } = await db.query('SELECT * FROM seller_sessions WHERE seller_email = $1', [email]);
  return rows[0] || null;
}

async function ensureLoggedIn(page, jobId, sellerCreds, log) {
  const waitForOtp = async () => {
    await updateJob(jobId, { status: 'awaiting_otp' });
    await appendLog(jobId, 'info', 'OTP required - enter it on the Recall page', log);
    const code = await otpBus.waitForOtp(`recall:${jobId}`, config.otpTimeoutMs);
    await updateJob(jobId, { status: 'running' });
    await appendLog(jobId, 'info', 'OTP received - verifying Seller Hub login', log);
    return code;
  };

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

async function navigateToRecallPage(page) {
  await page.goto(config.recallListUrl, { waitUntil: 'domcontentloaded', timeout: 90_000 }).catch(() =>
    page.goto(config.recallListUrl, { waitUntil: 'networkidle2', timeout: 90_000 })
  );
  await humanPause(1500);
  await dismissFlipkartOverlays(page);
  await page
    .waitForFunction(
      (selectors) => selectors.some((selector) => document.querySelector(selector)),
      { timeout: 60_000 },
      RECALL_PAGE_READY
    )
    .catch(() => null);
  await dismissFlipkartOverlays(page);
}

async function clickBulkRecallFile(page) {
  return page.evaluate(() => {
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

async function searchRecall(page, searchId) {
  const selector = 'input[placeholder*="Search by Recall ID" i]';
  await page.waitForSelector(selector, { visible: true, timeout: 45_000 });
  await page.click(selector, { clickCount: 3 });
  await page.keyboard.press('Backspace');
  await page.type(selector, String(searchId), { delay: 35 });
  await page.evaluate((sel) => {
    const input = document.querySelector(sel);
    if (!input) return;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, selector);

  const searchButton = await page.evaluate(() => {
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
    const input = document.querySelector('input[placeholder*="Search by Recall ID" i]');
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
  });
  if (searchButton.ok) {
    await page.mouse.move(searchButton.x, searchButton.y);
    await page.mouse.click(searchButton.x, searchButton.y, { delay: 40 });
    await page.keyboard.press('Enter').catch(() => null);
  } else {
    await page.keyboard.press('Enter');
  }

  await page
    .waitForFunction(
      (id) => {
        const text = document.body?.innerText || '';
        return text.includes(id) && !/Loading|Please wait/i.test(text);
      },
      { timeout: 45_000 },
      String(searchId)
    )
    .catch(() => null);
  await humanPause(800);
}

async function openRecallRowMenu(page, searchId) {
  const target = await page.evaluate((id) => {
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
    function ellipsisNodes(root = document) {
      return Array.from(
        root.querySelectorAll(
          [
            'i.styles__StyledIconClose-sc-13z9728-2.xlgSS.fa.fa-ellipsis-v',
            'i.fa.fa-ellipsis-v',
            'i[class*="fa-ellipsis-v"]',
            '[class*="ellipsis-v"]',
            '[class*="ellipsis"]',
            '[aria-label*="more" i]',
            '[aria-label*="action" i]',
          ].join(',')
        )
      ).filter(visible);
    }
    const bodyText = document.body?.innerText || '';
    if (!bodyText.includes(id)) return { ok: false, reason: 'recall id not visible' };

    const idNodes = Array.from(document.querySelectorAll('a, span, td, div')).filter((el) => {
      if (!visible(el)) return false;
      const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
      return text === id;
    });
    const idNode = idNodes[0] || null;

    const rowCandidates = [];
    if (idNode) {
      const row = idNode.closest('tr, [role="row"]');
      if (row && visible(row)) rowCandidates.push(row);
      let parent = idNode.parentElement;
      for (let depth = 0; parent && depth < 8; depth += 1, parent = parent.parentElement) {
        if (visible(parent) && (parent.innerText || '').includes(id)) rowCandidates.push(parent);
      }
    }

    let menu = null;
    for (const row of rowCandidates) {
      const icons = ellipsisNodes(row);
      if (icons.length) {
        menu = icons[icons.length - 1];
        break;
      }
    }

    if (!menu && idNode) {
      const idRect = idNode.getBoundingClientRect();
      const icons = ellipsisNodes().filter((el) => {
        const rect = el.getBoundingClientRect();
        const yDistance = Math.abs(rect.top + rect.height / 2 - (idRect.top + idRect.height / 2));
        return yDistance < 60 && rect.left > idRect.left;
      });
      icons.sort((a, b) => b.getBoundingClientRect().left - a.getBoundingClientRect().left);
      menu = icons[0] || null;
    }

    if (!menu) {
      const menuIcons = ellipsisNodes();
      menu = menuIcons[menuIcons.length - 1] || null;
    }
    if (!menu) return { ok: false, reason: 'row action menu not found' };

    const target = menu.closest('button, [role="button"]') || menu;
    target.scrollIntoView({ block: 'center', inline: 'center' });
    const point = centerOf(target);
    return { ok: true, direct: false, ...point };
  }, String(searchId));
  if (!target.ok) return target;
  await page.mouse.move(target.x, target.y);
  await page.mouse.click(target.x, target.y, { delay: 40 });
  return target;
}

async function clickDownloadFileMenuItem(page) {
  const target = await page.evaluate(() => {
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
  await searchRecall(page, candidate.recall_search_id);
  const opened = await openRecallRowMenu(page, candidate.recall_search_id);
  if (!opened.ok) throw new Error(`Could not open action menu for ${candidate.recall_search_id}: ${opened.reason}`);
  if (!opened.direct) {
    await page
      .waitForFunction(
        () =>
          Array.from(
            document.querySelectorAll('li[label="Download File"], li[class*="ListItem"], [label="Download File"], button, [role="button"], a, li')
          ).some((el) => {
            const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
            const label = (el.getAttribute('label') || '').trim();
            const rect = el.getBoundingClientRect();
            const style = window.getComputedStyle(el);
            return (
              (/^download\s+file$/i.test(text) || /^download\s+file$/i.test(label)) &&
              rect.width > 0 &&
              rect.height > 0 &&
              style.display !== 'none' &&
              style.visibility !== 'hidden'
            );
          }),
        { timeout: 5_000 }
      )
      .catch(() => null);
    const clicked = await clickDownloadFileMenuItem(page);
    if (!clicked) throw new Error(`Download File menu item not found for ${candidate.recall_search_id}`);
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

    browser = await launchBrowser();
    const page = await browser.newPage();
    await preparePage(page);
    await page.setUserAgent(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
    );
    await page.setViewport({ width: 1366, height: 900 });

    await ensureLoggedIn(page, jobId, sellerCreds, log);
    await navigateToRecallPage(page);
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
