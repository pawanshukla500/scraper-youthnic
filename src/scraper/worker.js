'use strict';

/**
 * Scrape worker — runs either as a worker_threads Worker OR (when required
 * directly) in-process. parentPort messaging keeps the same protocol either way.
 *
 * Messages from parent:
 *   { type: 'start', jobId }
 *   { type: 'otp', code }
 *   { type: 'stop' }
 *
 * Messages to parent:
 *   { type: 'log', level, message }
 *   { type: 'status', status, ... }
 *   { type: 'progress', processed, total, failed }
 *   { type: 'awaiting_otp' }
 *   { type: 'done', status }
 *   { type: 'error', message }
 */

const { parentPort, workerData, isMainThread } = require('worker_threads');
const path = require('path');
const fs = require('fs');

// Load .env when running as a Worker (separate thread)
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });

const config = require('../config');
const offerDb = require('../db/offerDb');
const logger = require('../utils/logger');
const { getSellerCredentials } = require('../utils/settings');
const { launchBrowser, closeBrowser, preparePage, restoreSession, captureSession, detectCaptcha, getHumanCursor } = require('./browser');
const { loginToDashboard, waitForDashboard, requestOtpIfNeeded } = require('./login');
const { collectOfferRows, navigateToOffersList, dismissFlipkartOverlays } = require('./offers-list');
const { scrapeOfferDetails, cleanupDownloadDir, cleanupScrapeArtifacts } = require('./offer-details');

// Offer scrape writes to Neon (offerDb); seller credentials still come from office settings.
const db = offerDb;

let abortRequested = false;
let currentActivePage = null;
let resumeCaptchaResolver = null;
/** Loaded from Postgres app_settings (admin panel) with .env fallback */
let sellerCreds = { email: '', password: '' };

function isAborted() {
  return abortRequested;
}

if (parentPort) {
  parentPort.on('message', async (msg) => {
    if (msg?.type === 'stop') {
      abortRequested = true;
    }
    if (msg?.type === 'interact_click') {
      if (currentActivePage && !currentActivePage.isClosed?.()) {
        try {
          const x = Math.max(0, Math.min(1366, Math.round(Number(msg.x))));
          const y = Math.max(0, Math.min(900, Math.round(Number(msg.y))));
          const cursor = getHumanCursor(currentActivePage);
          if (cursor && cursor.clickAt) {
            await cursor.clickAt(x, y);
          } else {
            await currentActivePage.mouse.move(x, y, { steps: 5 });
            await currentActivePage.mouse.down();
            await new Promise((r) => setTimeout(r, 50));
            await currentActivePage.mouse.up();
          }
          await new Promise((r) => setTimeout(r, 300));
          await pushPreview(currentActivePage);
        } catch (_) {}
      }
    }
    if (msg?.type === 'interact_type') {
      if (currentActivePage && !currentActivePage.isClosed?.() && typeof msg.text === 'string') {
        try {
          await currentActivePage.keyboard.type(msg.text, { delay: 35 });
          await new Promise((r) => setTimeout(r, 200));
          await pushPreview(currentActivePage);
        } catch (_) {}
      }
    }
    if (msg?.type === 'interact_key') {
      if (currentActivePage && !currentActivePage.isClosed?.() && msg.key) {
        try {
          await currentActivePage.keyboard.press(msg.key);
          await new Promise((r) => setTimeout(r, 250));
          await pushPreview(currentActivePage);
        } catch (_) {}
      }
    }
    if (msg?.type === 'interact_save_session') {
      if (currentActivePage && !currentActivePage.isClosed?.()) {
        try {
          await persistSession(currentActivePage, sellerCreds.email);
          log('info', 'Session manually saved to database from live preview');
          await pushPreview(currentActivePage);
        } catch (err) {
          log('warn', `Failed to save session manually: ${err.message}`);
        }
      }
    }
    if (msg?.type === 'interact_continue') {
      if (resumeCaptchaResolver) {
        resumeCaptchaResolver('RESUME');
        resumeCaptchaResolver = null;
      }
    }
  });
}

function send(msg) {
  if (parentPort) {
    parentPort.postMessage(msg);
  } else {
    logger.info(msg, 'worker-event');
  }
}

function log(level, message, extra = {}) {
  logger[level] ? logger[level](extra, message) : logger.info(extra, message);
  send({ type: 'log', level, message, ...extra });
}

async function pushPreview(page) {
  try {
    if (!page || page.isClosed?.()) return;
    const shot = await page.screenshot({
      encoding: 'base64',
      type: 'jpeg',
      quality: 50,
      fullPage: false,
    });
    if (shot) send({ type: 'preview', image: shot });
  } catch (_) {
    /* ignore preview failures */
  }
}

function startPreviewLoop(page, intervalMs = 8000) {
  const timer = setInterval(() => {
    pushPreview(page);
  }, intervalMs);
  // fire immediately
  pushPreview(page);
  return () => clearInterval(timer);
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
  const { rows } = await db.query(
    'SELECT * FROM seller_sessions WHERE seller_email = $1',
    [email]
  );
  return rows[0] || null;
}

async function upsertOffer(client, offer, jobId) {
  await client.query(
    `INSERT INTO offers (
       offer_id, title, offer_type, status, discount_text, discount_pct,
       start_date, end_date, last_scraped_at, last_job_id, raw_meta
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now(), $9, $10::jsonb)
     ON CONFLICT (offer_id) DO UPDATE SET
       title = COALESCE(EXCLUDED.title, offers.title),
       offer_type = COALESCE(EXCLUDED.offer_type, offers.offer_type),
       status = COALESCE(EXCLUDED.status, offers.status),
       discount_text = COALESCE(EXCLUDED.discount_text, offers.discount_text),
       discount_pct = COALESCE(EXCLUDED.discount_pct, offers.discount_pct),
       start_date = COALESCE(EXCLUDED.start_date, offers.start_date),
       end_date = COALESCE(EXCLUDED.end_date, offers.end_date),
       last_scraped_at = now(),
       last_job_id = EXCLUDED.last_job_id,
       raw_meta = EXCLUDED.raw_meta`,
    [
      offer.offerId,
      offer.title,
      offer.offerType,
      offer.status || offer.state || null,
      offer.discountText || null,
      offer.discountPct ?? null,
      offer.startDate || null,
      offer.endDate || null,
      jobId,
      JSON.stringify(offer.rawMeta || {}),
    ]
  );
}

/**
 * Daily upsert — never deletes prior days.
 * Batched multi-row INSERTs (chunk of 40) to avoid OOM on large CSVs (2k+ rows).
 */
async function upsertListingsDaily(client, { offer, listings, jobId, scrapeDate, downloadedAt }) {
  const CHUNK = Math.max(10, Math.min(80, Number(process.env.OFFER_LISTING_UPSERT_CHUNK || 40)));

  for (let i = 0; i < listings.length; i += CHUNK) {
    const chunk = listings.slice(i, i + CHUNK);

    // offer_listings — 11 params/row
    {
      const values = [];
      const params = [];
      let p = 1;
      for (const row of chunk) {
        const sku = row.sku || 'UNKNOWN';
        const listingId = row.listing_id || row.fsn || `sku:${sku}`;
        values.push(
          `($${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++}::jsonb)`
        );
        params.push(
          offer.offerId,
          scrapeDate,
          downloadedAt,
          jobId,
          listingId,
          row.fsn,
          sku,
          row.mrp,
          row.selling_price,
          row.benchmark_price,
          JSON.stringify({
            ...(row.raw_row || {}),
            'Offer ID': offer.offerId,
            'Downloaded Date': downloadedAt,
          })
        );
      }
      await client.query(
        `INSERT INTO offer_listings (
           offer_id, scrape_date, downloaded_at, job_id,
           listing_id, fsn, sku, mrp, selling_price, benchmark_price, raw_row
         ) VALUES ${values.join(',')}
         ON CONFLICT (offer_id, listing_id, scrape_date) DO UPDATE SET
           downloaded_at = EXCLUDED.downloaded_at,
           job_id = EXCLUDED.job_id,
           fsn = EXCLUDED.fsn,
           sku = EXCLUDED.sku,
           mrp = EXCLUDED.mrp,
           selling_price = EXCLUDED.selling_price,
           benchmark_price = EXCLUDED.benchmark_price,
           raw_row = EXCLUDED.raw_row`,
        params
      );
    }

    // sku_eligibility_daily — 15 params/row
    {
      const values = [];
      const params = [];
      let p = 1;
      for (const row of chunk) {
        const sku = row.sku || 'UNKNOWN';
        const listingId = row.listing_id || row.fsn || `sku:${sku}`;
        values.push(
          `($${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++})`
        );
        params.push(
          scrapeDate,
          offer.offerId,
          listingId,
          row.fsn,
          sku,
          offer.title,
          offer.status || offer.state,
          offer.offerType,
          offer.discountText,
          offer.startDate,
          offer.endDate,
          row.mrp,
          row.selling_price,
          row.benchmark_price,
          downloadedAt
        );
      }
      await client.query(
        `INSERT INTO sku_eligibility_daily (
           scrape_date, offer_id, listing_id, fsn, sku,
           offer_title, offer_status, offer_type, discount_text,
           offer_start, offer_end, mrp, selling_price, benchmark_price, downloaded_at
         ) VALUES ${values.join(',')}
         ON CONFLICT (scrape_date, offer_id, sku, listing_id) DO UPDATE SET
           fsn = EXCLUDED.fsn,
           offer_title = EXCLUDED.offer_title,
           offer_status = EXCLUDED.offer_status,
           offer_type = EXCLUDED.offer_type,
           discount_text = EXCLUDED.discount_text,
           offer_start = EXCLUDED.offer_start,
           offer_end = EXCLUDED.offer_end,
           mrp = EXCLUDED.mrp,
           selling_price = EXCLUDED.selling_price,
           benchmark_price = EXCLUDED.benchmark_price,
           downloaded_at = EXCLUDED.downloaded_at`,
        params
      );
    }

    // listing_first_seen — 6 params/row
    {
      const values = [];
      const params = [];
      let p = 1;
      for (const row of chunk) {
        const sku = row.sku || 'UNKNOWN';
        const listingId = row.listing_id || row.fsn || `sku:${sku}`;
        values.push(`($${p++},$${p++},$${p++},$${p++},$${p++},$${p++})`);
        params.push(offer.offerId, listingId, row.fsn, sku, scrapeDate, jobId);
      }
      await client.query(
        `INSERT INTO listing_first_seen (offer_id, listing_id, fsn, sku, first_seen_on, first_job_id)
         VALUES ${values.join(',')}
         ON CONFLICT (offer_id, listing_id) DO NOTHING`,
        params
      );
    }
  }
}

function isTransientBrowserError(message) {
  return /Target closed|Session closed|Protocol error|Browser disconnected|Navigation failed|net::ERR|Execution context was destroyed|Page crashed|Connection closed|browser has disconnected/i.test(
    String(message || '')
  );
}

function createOtpWaiter(jobId) {
  const waiters = [];

  if (parentPort) {
    parentPort.on('message', (msg) => {
      if (msg && msg.type === 'otp' && msg.code && waiters.length) {
        const resolve = waiters.shift();
        resolve(String(msg.code).trim());
      }
    });
  }

  return async () => {
    send({ type: 'awaiting_otp' });
    log('info', 'Awaiting OTP from team UI');
    const pending = new Promise((resolve) => waiters.push(resolve));
    const timeout = new Promise((_, reject) =>
      setTimeout(
        () => reject(new Error(`OTP not received within ${config.otpTimeoutMs / 1000}s`)),
        config.otpTimeoutMs
      )
    );
    return Promise.race([pending, timeout]);
  };
}

async function ensureLoggedIn(page, waitForOtp, onCaptcha) {
  const email = sellerCreds.email;
  const session = await loadSession(email);
  const { humanPause, hasHeaderLoginButton, hasLoginModal } = require('./login');

  if (session && Array.isArray(session.cookies_json) && session.cookies_json.length) {
    log('info', 'Restoring seller session from database');
    await restoreSession(page, session);
    await humanPause(1500);

    // Prove session: open dashboard app shell (marketing home alone is not enough)
    await page
      .goto('https://seller.flipkart.com/index.html#dashboard', {
        waitUntil: 'domcontentloaded',
        timeout: 60_000,
      })
      .catch(() => {});
    await humanPause(1500);

    let state = await waitForDashboard(page, { timeoutMs: 20_000 });

    if (state === 'CAPTCHA') {
      if (onCaptcha) {
        state = await onCaptcha({ page });
      }
      if (state === 'CAPTCHA') {
        throw new Error('CAPTCHA detected after session restore. Please solve on Live Preview or import fresh cookies in Settings.');
      }
    }

    if (state === 'OTP_REQUIRED') {
      state = await requestOtpIfNeeded(page, waitForOtp);
    }

    // Extra guard: header Login button means cookies are dead
    if (state === 'DASHBOARD' && ((await hasHeaderLoginButton(page)) || (await hasLoginModal(page)))) {
      state = 'LOGIN';
    }

    if (state === 'DASHBOARD') {
      await persistSession(page, email);
      await db.query(
        `UPDATE seller_sessions SET last_login_at = COALESCE(last_login_at, now()), updated_at = now()
         WHERE seller_email = $1`,
        [email]
      );
      log('info', 'Seller session valid — continuing');
      return;
    }

    log('warn', `Session invalid (state=${state}) — performing fresh login`);
  }

  await loginToDashboard(page, {
    email,
    password: sellerCreds.password,
    waitForOtpCallback: waitForOtp,
    onCaptchaCallback: onCaptcha,
  });

  await persistSession(page, email);
  await db.query(
    `UPDATE seller_sessions SET last_login_at = now(), updated_at = now() WHERE seller_email = $1`,
    [email]
  );
}

async function runScrape(jobId) {
  const waitForOtp = createOtpWaiter(jobId);
  let browser = null;
  const failedOffers = [];
  let processed = 0;
  let total = 0;

  sellerCreds = await getSellerCredentials({ fresh: true });
  if (!sellerCreds.email || !sellerCreds.password) {
    throw new Error('Flipkart seller email/password missing — set them in Admin → Settings');
  }
  log('info', `Using Flipkart seller account: ${sellerCreds.email}`);

  const jobRow = await db.query('SELECT scrape_date FROM scrape_jobs WHERE id = $1', [jobId]);
  const scrapeDate =
    jobRow.rows[0]?.scrape_date ||
    new Date().toISOString().slice(0, 10);

  send({ type: 'status', status: 'running' });
  log(
    'info',
    config.scraperHeadless
      ? 'Launching Chromium (headless)'
      : 'Launching visible Chrome window (like Python scraper)'
  );

  try {
    browser = await launchBrowser({ persistent: true, profileName: 'chrome-seller-profile' });
    let activePage = await browser.newPage();
    currentActivePage = activePage;
    await preparePage(activePage);
    await activePage.setUserAgent(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
    );
    await activePage.setViewport({ width: 1366, height: 900 });

    const onCaptcha = async ({ page }) => {
      try {
        const { attemptAutoSolve } = require('../utils/captchaSolver');
        log('info', 'Checking automated CAPTCHA solver...');
        const autoSolved = await attemptAutoSolve(page);
        if (autoSolved) {
          log('info', 'Automated solver injected solution token — checking for dashboard');
          await new Promise((r) => setTimeout(r, 2500));
          const state = await waitForDashboard(page, { timeoutMs: 15000 }).catch(() => null);
          if (state === 'DASHBOARD') return 'DASHBOARD';
        }
      } catch (err) {
        log('warn', `Auto-solver error: ${err.message}`);
      }

      log('warn', 'CAPTCHA challenge encountered during Flipkart Seller login — pausing for manual resolution');
      send({
        type: 'awaiting_captcha',
        message: 'CAPTCHA detected. Use Live Preview to click & solve manually or import session cookies.',
      });
      const fastTimer = setInterval(() => {
        pushPreview(page).catch(() => null);
      }, 1500);

      const startTime = Date.now();
      const timeoutMs = 8 * 60 * 1000; // 8 minutes wait

      try {
        while (Date.now() - startTime < timeoutMs) {
          if (isAborted()) break;
          await pushPreview(page);
          const currentState = await waitForDashboard(page, { timeoutMs: 2500 }).catch(() => null);
          if (currentState === 'DASHBOARD') {
            log('info', 'Flipkart dashboard reached after manual interaction / CAPTCHA solution');
            send({ type: 'status', status: 'running' });
            return 'DASHBOARD';
          }
          await new Promise((resolve) => {
            resumeCaptchaResolver = resolve;
            setTimeout(() => {
              if (resumeCaptchaResolver === resolve) {
                resumeCaptchaResolver = null;
                resolve(null);
              }
            }, 2500);
          });
        }
      } finally {
        clearInterval(fastTimer);
      }
      return 'CAPTCHA';
    };

    // Stream screenshots less often on 2GB VPS (base64 previews eat heap)
    let stopPreviewFn = startPreviewLoop(
      activePage,
      Number(process.env.OFFER_PREVIEW_MS || 10000)
    );
    const stopPreviewAll = () => {
      try {
        stopPreviewFn();
      } catch (_) {
        /* ignore */
      }
    };

    let offersSinceBrowserRecycle = 0;
    const recycleEvery = Math.max(3, Number(process.env.OFFER_BROWSER_RECYCLE_EVERY || 8));

    async function recycleBrowser(reason) {
      log('info', `Recycling Chrome (${reason}) to free RAM`);
      currentActivePage = null;
      stopPreviewAll();
      try {
        await closeBrowser(browser);
      } catch (_) {
        /* ignore */
      }
      browser = await launchBrowser({ persistent: true, profileName: 'chrome-seller-profile' });
      activePage = await browser.newPage();
      currentActivePage = activePage;
      await preparePage(activePage);
      await activePage.setUserAgent(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
      );
      await activePage.setViewport({ width: 1366, height: 900 });
      await ensureLoggedIn(activePage, waitForOtp, onCaptcha);
      await dismissFlipkartOverlays(activePage);
      stopPreviewFn = startPreviewLoop(
        activePage,
        Number(process.env.OFFER_PREVIEW_MS || 10000)
      );
      offersSinceBrowserRecycle = 0;
    }

    try {
    await ensureLoggedIn(activePage, waitForOtp, onCaptcha);
    await dismissFlipkartOverlays(activePage);
    await pushPreview(activePage);

    if (await detectCaptcha(activePage)) {
      throw new Error('CAPTCHA detected before offers scrape');
    }

    const jobMeta = await db.query(
      `SELECT triggered_by, offer_queue FROM scrape_jobs WHERE id = $1`,
      [jobId]
    );
    const triggeredBy = jobMeta.rows[0]?.triggered_by || '';
    const preQueue = jobMeta.rows[0]?.offer_queue;

    let offers;
    if (
      /retry/i.test(triggeredBy) &&
      Array.isArray(preQueue) &&
      preQueue.length > 0
    ) {
      offers = preQueue.map((o, i) => ({
        offerId: o.offerId,
        title: o.title || o.offerId,
        status: o.status || 'Ongoing',
        rowIndex: o.rowIndex != null ? o.rowIndex : i,
        discountText: o.discountText || null,
        discountPct: o.discountPct ?? null,
        startDate: o.startDate || null,
        endDate: o.endDate || null,
        rawMeta: { retry: true },
      }));
      log('info', `Retry queue loaded: ${offers.length} offer(s) — skipping full list collect`);
    } else {
      log('info', 'Collecting Ongoing Opted-In offer IDs only — saving queue before detail scrape');
      try {
        offers = await collectOfferRows(activePage);
      } catch (err) {
        if (/not logged in|session expired|login screen/i.test(err.message)) {
          log('warn', `${err.message} — session expired, attempting re-login`);
          await db.query(`UPDATE seller_sessions SET is_logged_in = false, updated_at = now() WHERE seller_email = $1`, [sellerCreds.email]);
          await ensureLoggedIn(activePage, waitForOtp, onCaptcha);
          await dismissFlipkartOverlays(activePage);
          await new Promise((r) => setTimeout(r, 1000));
          offers = await collectOfferRows(activePage);
        } else {
          throw err;
        }
      }
      if (!offers.length) {
        log(
          'warn',
          `Collected 0 Opted-In Ongoing offers (url=${activePage.url()}). Check Live preview — login or filters may be wrong.`
        );
      }
    }
    await pushPreview(activePage);
    if (config.maxOffers > 0 && offers.length > config.maxOffers) {
      log('info', `Limiting to first ${config.maxOffers} offers (FLIPKART_MAX_OFFERS)`);
      offers = offers.slice(0, config.maxOffers);
    }

    // Persist full ID list immediately (DB + temp file) before any detail scrape
    const queuePayload = offers.map((o, i) => ({
      i,
      offerId: o.offerId,
      title: o.title,
      status: o.status,
      rowIndex: o.rowIndex,
    }));
    const tmpDir = path.join(__dirname, '..', '..', 'tmp');
    fs.mkdirSync(tmpDir, { recursive: true });
    const queueFile = path.join(tmpDir, `job-${jobId}-offer-queue.json`);
    fs.writeFileSync(
      queueFile,
      JSON.stringify(
        { jobId, scrapedAt: new Date().toISOString(), total: queuePayload.length, offers: queuePayload },
        null,
        2
      )
    );
    await db.query(
      `UPDATE scrape_jobs
       SET offer_queue = $1::jsonb, total_offers = $2, status = $3
       WHERE id = $4`,
      [JSON.stringify(queuePayload), queuePayload.length, 'running', jobId]
    );
    log('info', `Saved ${queuePayload.length} offer IDs to queue (${queueFile})`);

    // Resume: skip offers already scraped today — but NOT in retry mode
    let alreadyDone = 0;
    if (config.skipScrapedToday && !/retry/i.test(triggeredBy)) {
      const done = await db.query(
        `SELECT DISTINCT offer_id FROM offer_listings WHERE scrape_date = $1`,
        [scrapeDate]
      );
      const doneSet = new Set(done.rows.map((r) => r.offer_id));
      const before = offers.length;
      offers = offers.filter((o) => !doneSet.has(o.offerId));
      alreadyDone = before - offers.length;
      if (alreadyDone > 0) {
        log('info', `Resume: ${alreadyDone} offers already scraped today — ${offers.length} remaining`);
      }
    }

    const queuedTotal = queuePayload.length;
    total = queuedTotal;
    processed = alreadyDone;
    log(
      'info',
      `Will process ${offers.length} remaining of ${queuedTotal} queued offers (headless=${config.scraperHeadless})`
    );

    await db.query('UPDATE scrape_jobs SET total_offers = $1, processed = $2, status = $3 WHERE id = $4', [
      queuedTotal,
      processed,
      'running',
      jobId,
    ]);
    send({ type: 'progress', processed, total: queuedTotal, failed: [] });

    let reloginAttempted = false;

    for (const offer of offers) {
      if (isAborted()) {
        log('warn', 'Stop requested — ending scrape early');
        send({
          type: 'done',
          status: 'cancelled',
          processed,
          total,
          failed: failedOffers,
        });
        return;
      }

      try {
        if (offersSinceBrowserRecycle >= recycleEvery) {
          await recycleBrowser(`every_${recycleEvery}_offers`);
        }

        if (await detectCaptcha(activePage)) {
          throw new Error('CAPTCHA detected mid-scrape');
        }

        const midState = await waitForDashboard(activePage, { timeoutMs: 2000 }).catch(() => null);
        if (midState === 'OTP_REQUIRED') {
          await requestOtpIfNeeded(activePage, waitForOtp);
          await navigateToOffersList(activePage);
        }

        log('info', `Scraping offer ${offer.offerId} (row ${offer.rowIndex})`);
        await dismissFlipkartOverlays(activePage);
        await pushPreview(activePage);
        let { listings, offerId: resolvedId } = await scrapeOfferDetails(activePage, {
          rowIndex: offer.rowIndex,
          offerId: offer.offerId,
          shouldAbort: isAborted,
        });
        await pushPreview(activePage);

        const downloadedAt = new Date().toISOString();
        let offerId = resolvedId || offer.offerId;
        // Prefer colon form from card over dashed URL form
        if (/^nb-[a-z0-9]+-[a-z0-9]+$/i.test(offerId) && /^nb:/i.test(offer.offerId)) {
          offerId = offer.offerId;
        } else if (/^nb-[a-z0-9]+-[a-z0-9]+$/i.test(offerId)) {
          offerId = offerId.replace(/-/g, ':');
        }

        const offerForDb = {
          ...offer,
          offerId,
        };

        const listingCount = listings?.length || 0;
        await db.withTransaction(async (client) => {
          await upsertOffer(client, offerForDb, jobId);
          await upsertListingsDaily(client, {
            offer: offerForDb,
            listings,
            jobId,
            scrapeDate,
            downloadedAt,
          });
        });
        // Drop CSV rows from heap ASAP (large offers were OOM cause)
        listings = null;

        // Free disk immediately: CSV already parsed + pushed to Postgres
        cleanupScrapeArtifacts({ keepJobId: jobId });

        await persistSession(activePage, sellerCreds.email);
        processed += 1;
        offersSinceBrowserRecycle += 1;
        reloginAttempted = false;

        // Live in-app preview frame
        await pushPreview(activePage);

        await db.query(
          `UPDATE scrape_jobs SET processed = $1, failed_offers = $2::jsonb WHERE id = $3`,
          [processed, JSON.stringify(failedOffers), jobId]
        );
        send({ type: 'progress', processed, total, failed: failedOffers });

        // Recycle after very large CSVs (Chrome + Node heap spike)
        if (listingCount >= Number(process.env.OFFER_RECYCLE_AFTER_LISTINGS || 800)) {
          await recycleBrowser(`large_csv_${listingCount}`);
        }

        // Pause between offers — avoids Flipkart rate / limit issues
        const pauseMs = config.offerPauseMs || 2500;
        log('info', `Pause ${Math.round(pauseMs / 1000)}s before next offer`);
        await new Promise((r) => setTimeout(r, pauseMs));
      } catch (err) {
        const message = err.message || String(err);
        if (err.code === 'ABORTED' || isAborted() || /stopped by user/i.test(message)) {
          log('warn', 'Stop requested — ending scrape early');
          send({
            type: 'done',
            status: 'cancelled',
            processed,
            total,
            failed: failedOffers,
          });
          return;
        }

        log('warn', `Offer ${offer.offerId} failed: ${message}`);
        cleanupScrapeArtifacts({ keepJobId: jobId });
        await pushPreview(activePage).catch(() => {});

        if (isTransientBrowserError(message)) {
          try {
            await recycleBrowser(`recover:${message.slice(0, 60)}`);
            // Re-attempt this offer once after browser recycle
            const { listings, offerId: resolvedId } = await scrapeOfferDetails(activePage, {
              rowIndex: offer.rowIndex,
              offerId: offer.offerId,
              shouldAbort: isAborted,
            });
            const downloadedAt = new Date().toISOString();
            let offerId = resolvedId || offer.offerId;
            if (/^nb-[a-z0-9]+-[a-z0-9]+$/i.test(offerId)) {
              offerId = offerId.replace(/-/g, ':');
            }
            const offerForDb = { ...offer, offerId };
            await db.withTransaction(async (client) => {
              await upsertOffer(client, offerForDb, jobId);
              await upsertListingsDaily(client, {
                offer: offerForDb,
                listings,
                jobId,
                scrapeDate,
                downloadedAt,
              });
            });
            cleanupScrapeArtifacts({ keepJobId: jobId });
            processed += 1;
            offersSinceBrowserRecycle += 1;
            await db.query(
              `UPDATE scrape_jobs SET processed = $1, failed_offers = $2::jsonb WHERE id = $3`,
              [processed, JSON.stringify(failedOffers), jobId]
            );
            send({ type: 'progress', processed, total, failed: failedOffers });
            await new Promise((r) => setTimeout(r, config.offerPauseMs || 2500));
            continue;
          } catch (reErr) {
            failedOffers.push({
              offerId: offer.offerId,
              rowIndex: offer.rowIndex,
              error: reErr.message,
            });
            if (/captcha/i.test(reErr.message)) throw reErr;
          }
        } else if (!reloginAttempted && /session|login|dashboard|otp/i.test(message)) {
          reloginAttempted = true;
          log('info', 'Attempting one re-login after session issue');
          try {
            await ensureLoggedIn(activePage, waitForOtp, onCaptcha);
            await navigateToOffersList(activePage);
            const { listings, offerId: resolvedId } = await scrapeOfferDetails(activePage, {
              rowIndex: offer.rowIndex,
              offerId: offer.offerId,
            });
            const downloadedAt = new Date().toISOString();
            let offerId = resolvedId || offer.offerId;
            if (/^nb-[a-z0-9]+-[a-z0-9]+$/i.test(offerId)) {
              offerId = offerId.replace(/-/g, ':');
            }
            const offerForDb = { ...offer, offerId };
            await db.withTransaction(async (client) => {
              await upsertOffer(client, offerForDb, jobId);
              await upsertListingsDaily(client, {
                offer: offerForDb,
                listings,
                jobId,
                scrapeDate,
                downloadedAt,
              });
            });
            cleanupScrapeArtifacts({ keepJobId: jobId });
            processed += 1;
            offersSinceBrowserRecycle += 1;
            await db.query(
              `UPDATE scrape_jobs SET processed = $1, failed_offers = $2::jsonb WHERE id = $3`,
              [processed, JSON.stringify(failedOffers), jobId]
            );
            send({ type: 'progress', processed, total, failed: failedOffers });
            await new Promise((r) => setTimeout(r, config.offerPauseMs || 2500));
            continue;
          } catch (reErr) {
            failedOffers.push({
              offerId: offer.offerId,
              rowIndex: offer.rowIndex,
              error: reErr.message,
            });
            if (/captcha/i.test(reErr.message) || /re-login|login did not/i.test(reErr.message)) {
              throw reErr;
            }
          }
        } else if (/captcha/i.test(message)) {
          throw err;
        } else {
          failedOffers.push({
            offerId: offer.offerId,
            rowIndex: offer.rowIndex,
            error: message,
          });
        }

        await db.query(
          `UPDATE scrape_jobs SET processed = $1, failed_offers = $2::jsonb WHERE id = $3`,
          [processed, JSON.stringify(failedOffers), jobId]
        );
        send({ type: 'progress', processed, total, failed: failedOffers });
        await new Promise((r) => setTimeout(r, config.offerPauseMs || 2500));
      }
    }

    // Second pass: retry offers that failed (e.g. transient UI / deep-link issues)
    if (failedOffers.length && !isAborted()) {
      const retryList = failedOffers.splice(0, failedOffers.length);
      log('info', `Retrying ${retryList.length} failed offer(s)`);
      for (const fail of retryList) {
        if (isAborted()) break;
        const offer = offers.find((o) => o.offerId === fail.offerId) || {
          offerId: fail.offerId,
          rowIndex: fail.rowIndex,
          title: fail.offerId,
          status: 'Ongoing',
        };
        try {
          log('info', `Retry scrape ${offer.offerId}`);
          await dismissFlipkartOverlays(activePage);
          let { listings, offerId: resolvedId } = await scrapeOfferDetails(activePage, {
            rowIndex: offer.rowIndex,
            offerId: offer.offerId,
            shouldAbort: isAborted,
          });
          const downloadedAt = new Date().toISOString();
          let offerId = resolvedId || offer.offerId;
          if (/^nb-[a-z0-9]+-[a-z0-9]+$/i.test(offerId)) {
            offerId = offerId.replace(/-/g, ':');
          }
          const offerForDb = { ...offer, offerId };
          await db.withTransaction(async (client) => {
            await upsertOffer(client, offerForDb, jobId);
            await upsertListingsDaily(client, {
              offer: offerForDb,
              listings,
              jobId,
              scrapeDate,
              downloadedAt,
            });
          });
          listings = null;
          cleanupScrapeArtifacts({ keepJobId: jobId });
          processed += 1;
          log('info', `Retry OK for ${offer.offerId}`);
        } catch (err) {
          cleanupScrapeArtifacts({ keepJobId: jobId });
          failedOffers.push({
            offerId: offer.offerId,
            rowIndex: offer.rowIndex,
            error: err.message || String(err),
          });
          log('warn', `Retry failed for ${offer.offerId}: ${err.message}`);
        }
        await db.query(
          `UPDATE scrape_jobs SET processed = $1, failed_offers = $2::jsonb WHERE id = $3`,
          [processed, JSON.stringify(failedOffers), jobId]
        );
        send({ type: 'progress', processed, total, failed: failedOffers });
        await new Promise((r) => setTimeout(r, config.offerPauseMs || 2500));
      }
    }

    try {
      const { syncUniqueListingsFromOffers } = require('./sync-unique-listings');
      const n = await syncUniqueListingsFromOffers();
      log('info', `Synced unique catalog listings: ${n}`);
    } catch (syncErr) {
      log('warn', `Unique listing sync failed: ${syncErr.message}`);
    }

    try {
      const { syncOffersNeonToLocal } = require('./sync-offer-db');
      const sync = await syncOffersNeonToLocal();
      if (sync.skipped) {
        log('info', `Neon → office offer sync skipped (${sync.reason})`);
      } else {
        log(
          'info',
          `Neon → office offer sync: jobs=${sync.jobs||0} offers=${sync.offers||0} listings=${sync.listings||0}`
        );
      }
    } catch (syncErr) {
      log('warn', `Neon → office offer sync failed: ${syncErr.message}`);
    }

    const status = failedOffers.length === 0 ? 'success' : processed > 0 ? 'partial' : 'failed';
    send({ type: 'done', status, processed, total, failed: failedOffers });
    } finally {
      stopPreviewAll();
    }
  } catch (err) {
    log('error', err.message);
    send({ type: 'error', message: err.message });
    send({ type: 'done', status: 'failed', processed, total, failed: failedOffers });
  } finally {
    cleanupScrapeArtifacts(); // drop downloads + tmp debug + queue files
    currentActivePage = null;
    if (browser) {
      try {
        await closeBrowser(browser);
      } catch (_) {
        /* ignore */
      }
      browser = null;
    }
  }
}

async function main() {
  const jobId = workerData?.jobId;
  if (!jobId) {
    send({ type: 'error', message: 'worker started without jobId' });
    return;
  }

  // Allow parent to push OTP before start races
  if (parentPort) {
    parentPort.on('message', (msg) => {
      if (msg?.type === 'start') {
        /* already starting */
      }
    });
  }

  await runScrape(jobId);
}

if (!isMainThread) {
  main().catch((err) => {
    send({ type: 'error', message: err.message });
    process.exitCode = 1;
  });
}

module.exports = { runScrape };
