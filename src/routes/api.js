'use strict';

const express = require('express');
const jobManager = require('../jobs/jobManager');
const officeDb = require('../db');
const offerDb = require('../db/offerDb');
const priceDb = require('../db/priceDb');
const logger = require('../utils/logger');
const config = require('../config');
const { buildListingsWorkbook, buildNewListingsWorkbook, buildSellingPriceWorkbook, buildActiveListingsWorkbook, buildMonthlySettlementWorkbook } = require('../utils/xlsx');
const { attachDaySellingPrices } = require('../utils/mapDayPrices');
const priceJobManager = require('../jobs/priceJobManager');
const recallJobManager = require('../jobs/recallJobManager');
const activeListingsJobManager = require('../jobs/activeListingsJobManager');
const { syncUniqueListingsFromOffers } = require('../scraper/sync-unique-listings');
const urgentListingParser = require('../utils/urgent-listing-parser');
const bbdSheetJobManager = require('../jobs/bbdSheetJobManager');

const db = offerDb;
const router = express.Router();

const auth = require('../utils/auth');
const neonAuth = require('../utils/neonAuth');
const accessUtil = require('../utils/access');
const { sanitizeUserError } = require('../utils/userError');
const jobQueue = require('../utils/jobQueue');

/** Automatically sanitize any error messages sent in JSON API responses */
router.use((req, res, next) => {
  const origJson = res.json.bind(res);
  res.json = function (data) {
    if (data && typeof data === 'object' && data.error) {
      data.error = sanitizeUserError(data.error);
    }
    return origJson(data);
  };
  next();
});

/** Public: Neon Auth → Hostinger session bridge */
router.post('/auth/neon/bridge', async (req, res) => {
  try {
    const { token } = req.body || {};
    if (!token) return res.status(401).json({ error: 'Verified Neon Auth session required' });

    let verified;
    try {
      verified = await neonAuth.verifyNeonSessionToken(token);
    } catch (err) {
      logger.warn({ err: err.message }, 'Neon session bridge verification failed');
      return res.status(401).json({ error: 'Invalid Neon Auth session' });
    }

    const verifiedEmail = String(verified.user.email || '').trim().toLowerCase();
    const verifiedName = verified.user.name || verifiedEmail.split('@')[0];
    const verifiedNeonId = verified.user.id || null;
    if (!verifiedEmail) return res.status(401).json({ error: 'Verified Neon user email missing' });

    const user = await neonAuth.bridgeNeonUser({
      neonUserId: verifiedNeonId,
      email: verifiedEmail,
      name: verifiedName,
    });

    if (!user) return res.status(500).json({ error: 'Could not create app user' });

    auth.setSessionCookie(res, user, req);
    res.json({
      ok: true,
      redirectTo: '/',
      user: { id: user.id, email: user.email, role: user.role, name: user.name },
    });
  } catch (err) {
    logger.warn({ err: err.message }, 'Neon bridge failed');
    res.status(500).json({ error: err.message });
  }
});

/** Public: self-signup → pending member account awaiting admin approval (Protocol §7) */
router.post('/auth/signup', async (req, res) => {
  try {
    const { signup } = require('../utils/signupService');
    const { user } = await signup(
      {
        name: req.body?.name,
        email: req.body?.email,
        password: req.body?.password,
        honeypot: req.body?.website,
      },
      req.ip || req.socket?.remoteAddress
    );
    return res.status(201).json({
      ok: true,
      pendingApproval: true,
      user: user ? { id: user.id, name: user.name, email: user.email, role: user.role } : null,
    });
  } catch (err) {
    if (err.retryAfterSec) res.set('Retry-After', String(err.retryAfterSec));
    const status = err.status || 400;
    return res.status(status).json({ ok: false, code: err.code || 'bad_request', error: err.message });
  }
});

/** Public: request password reset email (Resend/legacy provider + Hostinger token; Neon Auth UI also has forgot-password) */
router.post('/auth/forgot-password', async (req, res) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!email) return res.status(400).json({ error: 'email required' });
    const { requestPasswordReset } = require('../utils/passwordReset');
    await requestPasswordReset(email, req);
    // Always OK to avoid email enumeration
    res.json({ ok: true, message: 'If that account exists, a reset link was sent.' });
  } catch (err) {
    logger.warn({ err: err.message }, 'forgot-password failed');
    res.json({ ok: true, message: 'If that account exists, a reset link was sent.' });
  }
});

function requireAuth(req, res, next) {
  if (req.isAuthenticated) return next();
  // Cloud Scheduler / automation only
  const bearer = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  const headerToken = (req.headers['x-team-token'] || req.headers['x-api-key'] || '').trim();
  if (config.scraperApiKey && (bearer === config.scraperApiKey || headerToken === config.scraperApiKey)) {
    req.isAuthenticated = true;
    req.user = { role: 'admin', id: null, name: 'api', access: accessUtil.adminAccess() };
    return next();
  }
  return res.status(401).json({ error: 'Unauthorized' });
}

function requireAdminApi(req, res, next) {
  if (req.user?.role === 'admin' || req.headers['x-api-key'] || req.headers.authorization) {
    // API key path already marked admin; members blocked for mutate
    if (req.user?.role === 'member' || req.user?.role === 'viewer') {
      return res.status(403).json({ error: 'Admin only — members can view/download reports' });
    }
    return next();
  }
  if (!req.user) return next(); // api key
  return next();
}

function requireScrapeAdmin(req, res, next) {
  if (req.user?.role === 'admin') return next();
  if (req.user?.role === 'viewer' || req.user?.access?.report_only || req.user?.access?.can_scrape === false) {
    return res.status(403).json({ error: 'Scrape not allowed for this account' });
  }
  if (req.user?.role === 'member' && req.user?.access?.can_scrape === false) {
    return res.status(403).json({ error: 'Scrape not allowed for this account' });
  }
  // Legacy: members without explicit can_scrape=false may scrape if panel allows
  if (req.user?.role === 'member') return next();
  return next();
}

function requireRecallAccess(req, res, next) {
  if (req.user?.role === 'admin') return next();
  if (!accessUtil.canAccessPath(req.user, '/recalls/live')) {
    return res.status(403).json({ error: 'Recall files panel is not enabled for this account' });
  }
  return next();
}

function requireMyntraScrapeAccess(req, res, next) {
  if (req.user?.role === 'admin') return next();
  if (!accessUtil.canAccessPath(req.user, '/myntra/scrape')) {
    return res.status(403).json({ error: 'Myntra scrape panel is not enabled for this account' });
  }
  return next();
}

function requireDownloadAccess(req, res, next) {
  if (req.user?.role === 'admin' || req.headers['x-api-key'] || (req.headers.authorization && req.headers.authorization === `Bearer ${config.scraperApiKey}`)) {
    return next();
  }
  if (req.user?.access?.can_download === false) {
    return res.status(403).json({ error: 'Data download is not permitted for your account.' });
  }
  return next();
}

function parseCsvList(value) {
  if (Array.isArray(value)) {
    return value.flatMap((item) => parseCsvList(item));
  }
  return String(value || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function optionalNumber(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

router.use(requireAuth);

router.post('/scrape', requireScrapeAdmin, async (req, res) => {
  try {
    const force = req.query.force === '1' || req.body?.force === true;
    const triggeredBy = req.body?.triggeredBy || req.user?.email || 'web-dashboard';

    if (await jobQueue.shouldQueueForDesktop(req)) {
      await db.ensureSchema();
      await jobQueue.checkOrSupersedeActive({
        db,
        table: 'scrape_jobs',
        force,
        label: 'Offer scrape',
      });
      const options = {
        force: Boolean(force),
        skipToday: !force,
      };
      const insertRes = await db.query(
        `INSERT INTO scrape_jobs (status, started_at, scrape_date, triggered_by, total_offers, processed, options)
         VALUES ('queued', now(), CURRENT_DATE, $1, 0, 0, $2::jsonb)
         RETURNING id`,
        [triggeredBy, JSON.stringify(options)]
      );
      const jobId = insertRes.rows[0].id;
      await jobQueue.notifyQueueEvent(db, 'scrape_jobs', jobId, 'queued');
      return res.status(202).json({
        ok: true,
        jobId,
        status: 'queued',
        executionMode: 'desktop',
        force: Boolean(force),
        message: 'Offer scrape job queued! Your Desktop Worker will execute this job automatically and sync data here.',
      });
    }

    const jobId = await jobManager.startScrape({ triggeredBy, force });
    res.status(202).json({ ok: true, jobId, status: 'queued', executionMode: 'vps' });
  } catch (err) {
    logger.warn({ err: err.message }, 'start scrape failed');
    res.status(err.status || (err.code === 'ALREADY_RUNNING' ? 409 : 500)).json({
      error: err.message,
      jobId: err.jobId || null,
    });
  }
});

router.post('/otp', requireScrapeAdmin, async (req, res) => {
  try {
    const { jobId, code } = req.body || {};
    if (!jobId || !code) {
      return res.status(400).json({ error: 'jobId and code are required' });
    }
    jobManager.submitOtp(Number(jobId), String(code).trim());
    res.json({ ok: true });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

router.post('/jobs/:id/stop', requireScrapeAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (jobManager.jobs && jobManager.jobs.get(id)?.worker) {
      const result = await jobManager.stopScrape(id);
      return res.json(result);
    }
    await db.ensureSchema();
    const { rows } = await db.query(`SELECT id, status FROM scrape_jobs WHERE id = $1`, [id]);
    if (!rows[0]) {
      return res.status(404).json({ error: `Job #${id} not found` });
    }
    if (!jobQueue.DEFAULT_ACTIVE_STATUSES.includes(rows[0].status)) {
      return res.status(409).json({ error: `Job #${id} is already ${rows[0].status}` });
    }
    await jobQueue.cancelJobs({ db, table: 'scrape_jobs', jobId: id, reason: 'Stopped by user' });
    res.json({ ok: true, jobId: id, status: 'cancelled' });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

router.post('/seller-session/import', requireScrapeAdmin, async (req, res) => {
  try {
    const { cookies, email } = req.body || {};
    if (!cookies) return res.status(400).json({ error: 'Cookies content required' });
    const { importSellerCookies } = require('../utils/sellerSession');
    const result = await importSellerCookies({ cookies, email });
    res.json(result);
  } catch (err) {
    logger.error({ err: err.message }, 'Failed to import seller session');
    res.status(500).json({ error: err.message });
  }
});

router.post('/seller-session/test', requireScrapeAdmin, async (_req, res) => {
  try {
    const { testSellerSession } = require('../utils/sellerSession');
    const result = await testSellerSession();
    res.json(result);
  } catch (err) {
    logger.error({ err: err.message }, 'Failed to test seller session');
    res.status(500).json({ error: err.message });
  }
});

router.get('/seller-session/status', async (_req, res) => {
  try {
    const { getSessionStatus } = require('../utils/sellerSession');
    const result = await getSessionStatus();
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/** Standalone Interactive Remote Browser Endpoints */
const remoteBrowser = require('../utils/remoteBrowser');

router.post('/remote-browser/start', requireScrapeAdmin, async (req, res) => {
  try {
    const { url } = req.body || {};
    const status = await remoteBrowser.startSession({ url });
    res.json({ ok: true, status });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/remote-browser/status', async (_req, res) => {
  try {
    const status = await remoteBrowser.getStatus();
    res.json(status);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/remote-browser/preview', async (_req, res) => {
  const preview = remoteBrowser.getPreview();
  if (!preview) return res.status(404).json({ error: 'No remote preview available' });
  res.json(preview);
});

router.post('/remote-browser/click', requireScrapeAdmin, async (req, res) => {
  try {
    const { x, y } = req.body || {};
    const preview = await remoteBrowser.click(x, y);
    res.json({ ok: true, preview });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/remote-browser/type', requireScrapeAdmin, async (req, res) => {
  try {
    const { text } = req.body || {};
    const preview = await remoteBrowser.type(text);
    res.json({ ok: true, preview });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/remote-browser/key', requireScrapeAdmin, async (req, res) => {
  try {
    const { key } = req.body || {};
    const preview = await remoteBrowser.pressKey(key);
    res.json({ ok: true, preview });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/remote-browser/scroll', requireScrapeAdmin, async (req, res) => {
  try {
    const { deltaY } = req.body || {};
    const preview = await remoteBrowser.scroll(deltaY);
    res.json({ ok: true, preview });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/remote-browser/navigate', requireScrapeAdmin, async (req, res) => {
  try {
    const { url } = req.body || {};
    if (!url) return res.status(400).json({ error: 'URL required' });
    const preview = await remoteBrowser.navigate(url);
    res.json({ ok: true, preview });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/remote-browser/autofill', requireScrapeAdmin, async (_req, res) => {
  try {
    const result = await remoteBrowser.autoFillLogin();
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/remote-browser/save-session', requireScrapeAdmin, async (_req, res) => {
  try {
    const result = await remoteBrowser.saveSession();
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/remote-browser/close', requireScrapeAdmin, async (_req, res) => {
  try {
    const result = await remoteBrowser.closeSession();
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/settings/test-proxy', requireScrapeAdmin, async (req, res) => {
  try {
    const { testProxy } = require('../utils/proxyTester');
    const proxyUrl = req.body?.proxy_url;
    const result = await testProxy(proxyUrl);
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/jobs/active', async (_req, res) => {
  try {
    const { rows } = await offerDb.query(
      `SELECT id, status, started_at, processed, total_offers
       FROM scrape_jobs
       WHERE status IN ('queued', 'running', 'awaiting_otp', 'awaiting_captcha', 'cancelling')
       ORDER BY id DESC LIMIT 1`
    );
    res.json({ activeJob: rows[0] || null });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/jobs/:id', async (req, res) => {
  try {
    const job = await jobManager.getStatus(Number(req.params.id));
    if (!job) return res.status(404).json({ error: 'Job not found' });
    // Don't dump huge base64 in full status unless asked
    if (req.query.preview !== '1' && job.preview) {
      job.preview = { at: job.preview.at, available: true };
    }
    res.json(job);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/jobs/:id/preview', async (req, res) => {
  const preview = jobManager.getPreview(req.params.id);
  if (!preview) return res.status(404).json({ error: 'No preview yet' });
  res.json(preview);
});

router.post('/jobs/:id/interact/click', requireScrapeAdmin, async (req, res) => {
  try {
    const { x, y } = req.body || {};
    const ok = jobManager.sendClick(req.params.id, x, y);
    if (!ok) return res.status(404).json({ error: 'Job not active or worker not reachable' });
    await new Promise((r) => setTimeout(r, 400));
    const preview = jobManager.getPreview(req.params.id);
    res.json({ ok: true, preview });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/jobs/:id/interact/type', requireScrapeAdmin, async (req, res) => {
  try {
    const { text } = req.body || {};
    const ok = jobManager.sendType(req.params.id, text);
    if (!ok) return res.status(404).json({ error: 'Job not active or worker not reachable' });
    await new Promise((r) => setTimeout(r, 300));
    const preview = jobManager.getPreview(req.params.id);
    res.json({ ok: true, preview });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/jobs/:id/interact/key', requireScrapeAdmin, async (req, res) => {
  try {
    const { key } = req.body || {};
    const ok = jobManager.sendKey(req.params.id, key);
    if (!ok) return res.status(404).json({ error: 'Job not active or worker not reachable' });
    await new Promise((r) => setTimeout(r, 350));
    const preview = jobManager.getPreview(req.params.id);
    res.json({ ok: true, preview });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/jobs/:id/interact/save-session', requireScrapeAdmin, async (req, res) => {
  try {
    const ok = jobManager.saveSession(req.params.id);
    if (!ok) return res.status(404).json({ error: 'Job not active or worker not reachable' });
    res.json({ ok: true, message: 'Session save signal sent to worker' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/jobs/:id/interact/continue', requireScrapeAdmin, async (req, res) => {
  try {
    const ok = jobManager.resumeScrape(req.params.id);
    if (!ok) return res.status(404).json({ error: 'Job not active or worker not reachable' });
    res.json({ ok: true, message: 'Resume signal sent' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/jobs', async (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 20, 100);
  const { rows } = await db.query(
    `SELECT id, status, started_at, finished_at, scrape_date, total_offers, processed, error_message, triggered_by
     FROM scrape_jobs ORDER BY id DESC LIMIT $1`,
    [limit]
  );
  res.json({ jobs: rows });
});

router.get('/offers', async (req, res) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(Number(req.query.limit) || 50, 200);
  const offset = (page - 1) * limit;
  const q = (req.query.q || '').trim();
  const status = (req.query.status || '').trim();

  const where = [];
  const params = [];
  if (q) {
    params.push(`%${q}%`);
    where.push(`(offer_id ILIKE $${params.length} OR title ILIKE $${params.length})`);
  }
  if (status) {
    params.push(status);
    where.push(`status ILIKE $${params.length}`);
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const countRes = await db.query(`SELECT COUNT(*)::int AS n FROM offers ${whereSql}`, params);
  const total = countRes.rows[0].n;

  params.push(limit, offset);
  const { rows } = await db.query(
    `SELECT offer_id, title, offer_type, status, discount_text, discount_pct,
            start_date, end_date, last_scraped_at, last_job_id
     FROM offers ${whereSql}
     ORDER BY last_scraped_at DESC
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );

  res.json({ page, limit, total, offers: rows });
});

router.get('/offers/:id', async (req, res) => {
  const offerId = req.params.id;
  const { rows } = await db.query(`SELECT * FROM offers WHERE offer_id = $1`, [offerId]);
  if (!rows[0]) return res.status(404).json({ error: 'Offer not found' });

  const listings = await db.query(
    `SELECT listing_id, fsn, sku, mrp, selling_price, benchmark_price,
            scrape_date, downloaded_at, offer_id
     FROM offer_listings
     WHERE offer_id = $1 AND scrape_date = (
       SELECT MAX(scrape_date) FROM offer_listings WHERE offer_id = $1
     )
     ORDER BY id LIMIT 5000`,
    [offerId]
  );

  res.json({ offer: rows[0], listings: listings.rows });
});

router.get('/analysis/sku/:sku', async (req, res) => {
  const { rows } = await db.query(
    `SELECT * FROM sku_eligibility_daily
     WHERE sku ILIKE $1
     ORDER BY scrape_date DESC, offer_id
     LIMIT 1000`,
    [`%${req.params.sku}%`]
  );
  res.json({ sku: req.params.sku, history: rows });
});

async function queryExportRows({ date, offerId, q, newOnly }) {
  const where = [];
  const params = [];

  if (date) {
    params.push(date);
    where.push(`ol.scrape_date = $${params.length}`);
  } else {
    where.push(`ol.scrape_date = CURRENT_DATE`);
  }
  if (offerId) {
    params.push(offerId);
    where.push(`ol.offer_id = $${params.length}`);
  }
  if (q) {
    params.push(`%${q}%`);
    where.push(
      `(ol.sku ILIKE $${params.length} OR ol.fsn ILIKE $${params.length} OR ol.listing_id ILIKE $${params.length})`
    );
  }
  if (newOnly) {
    where.push('fs.first_seen_on = ol.scrape_date');
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const { rows } = await db.query(
    `SELECT
       ol.listing_id, ol.fsn, ol.sku, ol.mrp, ol.selling_price, ol.benchmark_price,
       ol.offer_id, ol.scrape_date, ol.downloaded_at,
       o.title AS offer_title, o.status AS offer_status, o.discount_text,
       o.start_date AS offer_start, o.end_date AS offer_end,
       CASE WHEN fs.first_seen_on = ol.scrape_date THEN TRUE ELSE FALSE END AS is_new
     FROM offer_listings ol
     LEFT JOIN offers o ON o.offer_id = ol.offer_id
     LEFT JOIN listing_first_seen fs
       ON fs.offer_id = ol.offer_id AND fs.listing_id = ol.listing_id
     ${whereSql}
     ORDER BY ol.offer_id, ol.sku
     LIMIT 50000`,
    params
  );
  return attachDaySellingPrices(rows);
}

router.get('/export/listings.xlsx', requireDownloadAccess, async (req, res) => {
  try {
    const rawDate = (req.query.date || '').trim();
    const date = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(rawDate) ? rawDate : null;
    const offerId = (req.query.offer_id || '').trim() || null;
    const q = (req.query.q || '').trim() || null;
    const newOnly = req.query.new === '1';

    const rows = await queryExportRows({ date, offerId, q, newOnly });
    const buffer = newOnly
      ? await buildNewListingsWorkbook(rows)
      : await buildListingsWorkbook(rows);

    const stamp = (date || new Date().toISOString().slice(0, 10)).replace(/[^0-9-]/g, '');
    const name = newOnly
      ? `flipkart-new-listings-${stamp}.xlsx`
      : `flipkart-listings-${stamp}.xlsx`;

    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    res.send(Buffer.from(buffer));
  } catch (err) {
    logger.error({ err }, 'xlsx export failed');
    res.status(500).json({ error: err.message });
  }
});

router.post('/price-scrape/parse-urgent', requireScrapeAdmin, async (req, res) => {
  try {
    const { fileBase64, filename, rawText, listings } = req.body || {};
    const parsed = await urgentListingParser.parseUrgentListingsInput({
      fileBase64,
      filename,
      rawText,
      listings,
    });
    res.json({ ok: true, count: parsed.length, listings: parsed });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

router.post('/price-scrape', requireScrapeAdmin, async (req, res) => {
  try {
    const force = req.query.force === '1' || req.body?.force === true;
    const { listings, fileBase64, filename, rawText } = req.body || {};
    let targetListings = null;

    if ((Array.isArray(listings) && listings.length > 0) || fileBase64 || rawText) {
      targetListings = await urgentListingParser.parseUrgentListingsInput({
        listings,
        fileBase64,
        filename,
        rawText,
      });
      if (!targetListings.length) {
        return res.status(400).json({ error: 'No valid FSN or Listing ID found in upload' });
      }
    }

    const triggeredBy =
      req.body?.triggeredBy ||
      (targetListings ? 'ui:urgent_upload' : req.user?.email || 'web-dashboard');

    if (await jobQueue.shouldQueueForDesktop(req)) {
      await priceDb.ensureSchema();
      const readyTargetListings = targetListings
        ? await urgentListingParser.upsertTargetListings(targetListings)
        : null;
      const supersede = Boolean(force || readyTargetListings);

      await jobQueue.checkOrSupersedeActive({
        db: priceDb,
        table: 'price_scrape_jobs',
        force: supersede,
        label: 'Price scrape',
      });

      if (supersede || /retry/i.test(String(triggeredBy || ''))) {
        try {
          if (force) {
            await priceDb.query(`UPDATE listing_selling_prices SET attempt_count = 0 WHERE price_date = CURRENT_DATE`);
          } else {
            await priceDb.query(
              `UPDATE listing_selling_prices
               SET attempt_count = 0
               WHERE price_date = CURRENT_DATE
                 AND selling_price IS NULL
                 AND status IN ('error','unavailable')`
            );
          }
        } catch (_) {}
      }

      const options = {
        forceAll: Boolean(force),
        ...(readyTargetListings ? { targetListings: readyTargetListings } : {}),
      };
      const insertRes = await priceDb.query(
        `INSERT INTO price_scrape_jobs
           (status, started_at, scrape_date, triggered_by, total, processed, ok_count, fail_count, options)
         VALUES ('queued', now(), CURRENT_DATE, $1, $2, 0, 0, 0, $3::jsonb)
         RETURNING id`,
        [triggeredBy, readyTargetListings ? readyTargetListings.length : 0, JSON.stringify(options)]
      );
      const jobId = insertRes.rows[0].id;
      await jobQueue.notifyQueueEvent(priceDb, 'price_scrape_jobs', jobId, 'queued');
      return res.status(202).json({
        ok: true,
        jobId,
        status: 'queued',
        executionMode: 'desktop',
        urgent: Boolean(readyTargetListings),
        count: readyTargetListings ? readyTargetListings.length : null,
        message: 'Price scrape job queued! Your Desktop Worker will execute this job automatically and sync data here.',
      });
    }

    const jobId = await priceJobManager.startPriceScrape({
      triggeredBy: req.body?.triggeredBy || (targetListings ? 'ui:urgent_upload' : req.ip || 'api'),
      force: targetListings ? true : force,
      targetListings,
    });
    res.status(202).json({
      ok: true,
      jobId,
      status: 'queued',
      executionMode: 'vps',
      urgent: Boolean(targetListings),
      count: targetListings ? targetListings.length : null,
    });
  } catch (err) {
    res.status(err.status || (err.code === 'ALREADY_RUNNING' ? 409 : 500)).json({
      error: err.message,
      jobId: err.jobId || null,
    });
  }
});

router.post('/price-scrape/stop', requireScrapeAdmin, async (req, res) => {
  try {
    await priceDb.ensureSchema();
    const dbCancel = await jobQueue.cancelJobs({ db: priceDb, table: 'price_scrape_jobs', reason: 'Stopped by user' });
    const localId = await priceJobManager.stopPriceScrape().catch(() => null);
    res.json({ ok: true, jobId: dbCancel.jobId || localId || null });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/bbd-sheet/stats', async (req, res) => {
  try {
    const stats = await bbdSheetJobManager.getSheetStats();
    res.json({ ok: true, stats });
  } catch (err) {
    // Sheet reads go to Google upstream; a missing/unreachable sheet is a
    // degraded state for the page, not a server fault. Return empty stats
    // with the reason so the UI can say so without a 500.
    res.json({
      ok: false,
      stats: { total: 0, priced: 0, pending: 0 },
      error: `Google Sheet unavailable: ${err.message}`,
    });
  }
});

router.get('/bbd-sheet/status', async (req, res) => {
  try {
    const active = await bbdSheetJobManager.hasActiveJob();
    const recent = await bbdSheetJobManager.recentJobs(5);
    res.json({ ok: true, activeJob: active, recentJobs: recent });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.post('/bbd-sheet/scrape', requireScrapeAdmin, async (req, res) => {
  try {
    const force = req.query.force === '1' || req.body?.force === true;
    const workers = Number(req.body?.workers || 3);
    const jobId = await bbdSheetJobManager.startJob({
      triggeredBy: req.body?.triggeredBy || req.ip || 'ui:bbd-sheet',
      force,
      workers,
    });
    res.status(202).json({ ok: true, jobId, status: 'queued' });
  } catch (err) {
    res.status(err.status || 500).json({ ok: false, error: err.message });
  }
});

router.post('/bbd-sheet/stop', requireScrapeAdmin, async (req, res) => {
  try {
    const id = await bbdSheetJobManager.stopJob();
    res.json({ ok: true, jobId: id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/bbd-sheet/jobs/:id', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const after = Number(req.query.after || 0);
    const job = await bbdSheetJobManager.getJob(id);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    const logs = await bbdSheetJobManager.getLogs(id, after);
    res.json({ ...job, logs });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/bbd-sheet/jobs/:id/preview', async (req, res) => {
  try {
    const preview = bbdSheetJobManager.getPreview(req.params.id);
    res.json(preview || { image: null });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/recall-scrape', requireScrapeAdmin, requireRecallAccess, async (req, res) => {
  try {
    const force = req.query.force === '1' || req.body?.force === true;
    const triggeredBy = req.body?.triggeredBy || req.user?.email || 'web-dashboard';

    if (await jobQueue.shouldQueueForDesktop(req)) {
      await db.ensureSchema();
      await jobQueue.checkOrSupersedeActive({
        db,
        table: 'recall_scrape_jobs',
        force,
        label: 'FBF Recall scrape',
      });
      const insertRes = await db.query(
        `INSERT INTO recall_scrape_jobs (status, started_at, scrape_date, triggered_by, total_recalls, processed, options)
         VALUES ('queued', now(), CURRENT_DATE, $1, 0, 0, $2::jsonb)
         RETURNING id`,
        [triggeredBy, JSON.stringify({ force: Boolean(force) })]
      );
      const jobId = insertRes.rows[0].id;
      await jobQueue.notifyQueueEvent(db, 'recall_scrape_jobs', jobId, 'queued');
      return res.status(202).json({
        ok: true,
        jobId,
        status: 'queued',
        executionMode: 'desktop',
        message: 'FBF Recall scrape job queued! Your Desktop Worker will execute this job automatically and sync data here.',
      });
    }

    const jobId = await recallJobManager.startRecallScrape({
      triggeredBy,
      force,
    });
    res.status(202).json({ ok: true, jobId, status: 'queued', executionMode: 'vps' });
  } catch (err) {
    res.status(err.status || (err.code === 'ALREADY_RUNNING' ? 409 : 500)).json({
      error: err.message,
      jobId: err.jobId || null,
    });
  }
});

router.post('/recall-scrape/stop', requireScrapeAdmin, requireRecallAccess, async (_req, res) => {
  try {
    await db.ensureSchema();
    const dbCancel = await jobQueue.cancelJobs({ db, table: 'recall_scrape_jobs', reason: 'Stopped by user' });
    const localId = await recallJobManager.stopRecallScrape().catch(() => null);
    res.json({ ok: true, jobId: dbCancel.jobId || localId || null });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

router.post('/recall-otp', requireScrapeAdmin, requireRecallAccess, async (req, res) => {
  try {
    const { jobId, code } = req.body || {};
    if (!jobId || !code) return res.status(400).json({ error: 'jobId and code are required' });
    const cleanOtp = String(code).trim();
    // Local delivery for jobs running in this process...
    try {
      recallJobManager.submitOtp(Number(jobId), cleanOtp);
    } catch (_) {}
    // ...plus a relay row so a DESKTOP-claimed run (different process)
    // can pick the code up via its OTP relay poller.
    try {
      await db.query('INSERT INTO recall_otp_relay (job_id, code) VALUES ($1, $2)', [Number(jobId), cleanOtp]);
    } catch (relayErr) {
      logger.warn({ err: relayErr.message }, 'recall OTP relay insert failed');
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

router.get('/recall-jobs/:id', requireRecallAccess, async (req, res) => {
  try {
    const job = await recallJobManager.getJob(Number(req.params.id));
    if (!job) return res.status(404).json({ error: 'Job not found' });
    const logs = await recallJobManager.getLogs(job.id, Number(req.query.after || 0));
    const preview = recallJobManager.getPreview(job.id);
    res.json({
      ...job,
      logs,
      preview: preview ? { at: preview.at, available: true } : null,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/recall-jobs/:id/preview', requireRecallAccess, async (req, res) => {
  const preview = recallJobManager.getPreview(Number(req.params.id));
  if (!preview) return res.status(404).json({ error: 'No preview yet' });
  res.json(preview);
});

router.get('/price-jobs/:id', async (req, res) => {
  try {
    const job = await priceJobManager.getJob(Number(req.params.id));
    if (!job) return res.status(404).json({ error: 'Job not found' });
    const logs = await priceJobManager.getLogs(job.id, Number(req.query.after || 0));
    const preview = priceJobManager.getPreview(job.id);
    res.json({
      ...job,
      logs,
      preview: preview ? { at: preview.at, available: true } : null,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/price-jobs/:id/preview', async (req, res) => {
  const preview = priceJobManager.getPreview(Number(req.params.id));
  if (!preview) return res.status(404).json({ error: 'No preview yet' });
  res.json(preview);
});

router.post('/price-scrape/skip-login', requireScrapeAdmin, async (req, res) => {
  try {
    const { jobId } = req.body || {};
    const otpBus = require('../utils/otp-bus');
    if (jobId) {
      otpBus.submitOtp(Number(jobId), 'SKIP');
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Active Listings API endpoints ---
router.post('/listings-active/start', requireAuth, requireScrapeAdmin, async (req, res) => {
  try {
    const force = req.body?.force === true || req.query.force === '1';
    const triggeredBy = req.body?.triggeredBy || req.user?.email || 'ui';

    if (await jobQueue.shouldQueueForDesktop(req)) {
      await offerDb.ensureSchema();
      await jobQueue.checkOrSupersedeActive({
        db: offerDb,
        table: 'active_listing_jobs',
        force,
        label: 'Active listings scrape',
      });
      const insertRes = await offerDb.query(
        `INSERT INTO active_listing_jobs (status, triggered_by, scrape_date)
         VALUES ('queued', $1, CURRENT_DATE)
         RETURNING id`,
        [triggeredBy]
      );
      const jobId = insertRes.rows[0].id;
      await jobQueue.notifyQueueEvent(offerDb, 'active_listing_jobs', jobId, 'queued');
      return res.status(202).json({
        ok: true,
        jobId,
        status: 'queued',
        executionMode: 'desktop',
        message: 'Active Listings scrape queued for Desktop Worker!',
      });
    }

    const jobId = await activeListingsJobManager.startJob({
      triggeredBy,
      force,
    });
    res.status(202).json({ ok: true, jobId, status: 'queued', executionMode: 'vps', message: 'Active Listings scrape started on server!' });
  } catch (err) {
    res.status(err.status || (err.code === 'ALREADY_RUNNING' ? 409 : 500)).json({ ok: false, error: err.message, jobId: err.jobId || null });
  }
});

router.post('/listings-active/stop', requireAuth, requireScrapeAdmin, async (req, res) => {
  try {
    const jobId = Number(req.body?.jobId) || null;
    await offerDb.ensureSchema();
    const dbCancel = await jobQueue.cancelJobs({ db: offerDb, table: 'active_listing_jobs', jobId, reason: 'Cancelled by user' });
    if (jobId) {
      await activeListingsJobManager.stopJob(jobId).catch(() => {});
    } else {
      activeListingsJobManager.abortRequested = true;
    }
    res.json({ ok: true, jobId: dbCancel.jobId });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.post('/listings-active/otp', requireAuth, requireScrapeAdmin, async (req, res) => {
  try {
    const { jobId, code } = req.body || {};
    if (!jobId || !code) return res.status(400).json({ error: 'jobId and code required' });
    const cleanOtp = String(code).trim();
    try {
      activeListingsJobManager.submitOtp(Number(jobId), cleanOtp);
    } catch (_) {}
    try {
      await offerDb.query(
        'INSERT INTO active_listings_otp_relay (job_id, code) VALUES ($1, $2)',
        [Number(jobId), cleanOtp]
      );
    } catch (relayErr) {
      logger.warn({ err: relayErr.message }, 'active listings OTP relay insert failed');
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.get('/listings-active/status', requireAuth, async (req, res) => {
  try {
    const jobId = Number(req.query.jobId);
    let job = null;
    if (jobId) {
      const { rows } = await offerDb.query('SELECT * FROM active_listing_jobs WHERE id = $1', [jobId]);
      job = rows[0] || null;
    }
    if (!job) {
      const active = await activeListingsJobManager.hasActiveJob();
      if (active) {
        const { rows } = await offerDb.query('SELECT * FROM active_listing_jobs WHERE id = $1', [active.id]);
        job = rows[0] || null;
      }
    }
    const retry = await activeListingsJobManager.checkRetryEligibility().catch(() => null);
    res.json({ job, retry });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/listings-active/logs', requireAuth, async (req, res) => {
  try {
    const jobId = Number(req.query.jobId);
    const after = Number(req.query.after || 0);
    if (!jobId) return res.json({ logs: [] });
    const { rows } = await offerDb.query(
      'SELECT id, level, message, created_at FROM active_listing_job_logs WHERE job_id = $1 AND id > $2 ORDER BY id ASC LIMIT 200',
      [jobId, after]
    );
    res.json({ logs: rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/listings-active/preview', requireAuth, async (req, res) => {
  const jobId = Number(req.query.jobId);
  if (!jobId) return res.json({ image: null });
  const preview = activeListingsJobManager.getPreview(jobId);
  res.json(preview || { image: null });
});

router.get('/export/active-listings.xlsx', requireAuth, requireDownloadAccess, async (req, res) => {
  try {
    await offerDb.ensureSchema();

    let fromDate = (req.query.from || req.query.from_date || '').trim();
    let toDate = (req.query.to || req.query.to_date || '').trim();
    const singleDate = (req.query.date || '').trim();

    if (!fromDate && !toDate && singleDate) {
      fromDate = singleDate;
      toDate = singleDate;
    }

    if (!fromDate || !toDate) {
      const latestDateRes = await offerDb.query(
        'SELECT metric_date::text AS d FROM active_listing_daily_metrics ORDER BY metric_date DESC LIMIT 1'
      );
      const def = latestDateRes.rows[0]?.d || new Date().toISOString().slice(0, 10);
      fromDate = fromDate || def;
      toDate = toDate || fromDate || def;
    }

    if (fromDate > toDate) {
      const tmp = fromDate;
      fromDate = toDate;
      toDate = tmp;
    }

    const q = (req.query.q || '').trim();
    const stockStatus = (req.query.stock_status || '').trim();
    const newOnly = req.query.new_only === '1' || req.query.new_only === 'true';

    const where = ['m.metric_date BETWEEN $1::date AND $2::date'];
    const params = [fromDate, toDate];

    if (newOnly) {
      where.push('c.first_seen_on BETWEEN $1::date AND $2::date');
    }
    if (q) {
      params.push(`%${q}%`);
      where.push(`(c.listing_id ILIKE $${params.length} OR c.fsn ILIKE $${params.length} OR c.sku ILIKE $${params.length} OR c.product_title ILIKE $${params.length})`);
    }
    if (stockStatus === 'in_stock') {
      where.push('COALESCE(m.system_stock, 0) > 0');
    } else if (stockStatus === 'out_of_stock') {
      where.push('COALESCE(m.system_stock, 0) <= 0');
    }

    const datesRes = await offerDb.query(
      `SELECT DISTINCT metric_date::text AS d
       FROM active_listing_daily_metrics
       WHERE metric_date BETWEEN $1::date AND $2::date
       ORDER BY d ASC`,
      [fromDate, toDate]
    );
    const dates = datesRes.rows.map((r) => r.d);

    const [listRes, newRes, summaryRes] = await Promise.all([
      offerDb.query(
        `SELECT c.listing_id, c.fsn, c.sku, c.product_title, c.sub_category, c.first_seen_on,
                m.metric_date::text AS metric_date, m.system_stock, m.your_stock, m.selling_price, m.bank_settlement,
                m.listing_status, m.mrp, m.benchmark_price,
                CASE WHEN c.first_seen_on = m.metric_date THEN TRUE ELSE FALSE END AS is_new
         FROM active_listing_catalog c
         JOIN active_listing_daily_metrics m ON c.listing_id = m.listing_id
         WHERE ${where.join(' AND ')}
         ORDER BY c.sku ASC, m.metric_date ASC`,
        params
      ),
      offerDb.query(
        `SELECT DISTINCT ON (c.listing_id)
                c.listing_id, c.fsn, c.sku, c.product_title, c.sub_category, c.first_seen_on,
                m.metric_date::text AS metric_date, m.system_stock, m.selling_price, m.bank_settlement, m.mrp, m.listing_status
         FROM active_listing_catalog c
         JOIN active_listing_daily_metrics m ON c.listing_id = m.listing_id
         WHERE c.first_seen_on BETWEEN $1::date AND $2::date
         ORDER BY c.listing_id, m.metric_date ASC`,
        [fromDate, toDate]
      ),
      offerDb.query(
        `SELECT 
           m.metric_date::text AS metric_date,
           COUNT(*)::int AS total_listings,
           COUNT(*) FILTER (WHERE c.first_seen_on = m.metric_date)::int AS new_discovered,
           COUNT(*) FILTER (WHERE COALESCE(m.system_stock, 0) > 0)::int AS in_stock,
           COUNT(*) FILTER (WHERE COALESCE(m.system_stock, 0) <= 0)::int AS out_of_stock,
           ROUND(AVG(m.selling_price), 2) AS avg_selling_price,
           ROUND(AVG(m.bank_settlement), 2) AS avg_bank_settlement
         FROM active_listing_daily_metrics m
         JOIN active_listing_catalog c ON c.listing_id = m.listing_id
         WHERE m.metric_date BETWEEN $1::date AND $2::date
         GROUP BY m.metric_date
         ORDER BY m.metric_date ASC`,
        [fromDate, toDate]
      ),
    ]);

    // Pivot unique listings for the comparison matrix
    const byListing = new Map();
    for (const r of listRes.rows) {
      let item = byListing.get(r.listing_id);
      if (!item) {
        item = {
          sku: r.sku || '',
          fsn: r.fsn || '',
          listing_id: r.listing_id,
          product_title: r.product_title || '',
          sub_category: r.sub_category || '',
          mrp: r.mrp != null ? Number(r.mrp) : null,
          first_seen_on: r.first_seen_on,
          dates: {},
        };
        byListing.set(r.listing_id, item);
      }
      item.dates[r.metric_date] = {
        selling_price: r.selling_price != null ? Number(r.selling_price) : null,
        bank_settlement: r.bank_settlement != null ? Number(r.bank_settlement) : null,
        system_stock: r.system_stock != null ? Number(r.system_stock) : null,
        listing_status: r.listing_status || 'ACTIVE',
      };
    }

    const buf = await buildActiveListingsWorkbook(Array.from(byListing.values()), {
      fromDate,
      toDate,
      dates: dates.length ? dates : [fromDate],
      rawMetricsRows: listRes.rows,
      newRows: newRes.rows,
      summaryRows: summaryRes.rows,
      title: 'Flipkart Active Listings Settlement Report',
    });

    const filename = fromDate === toDate
      ? `Flipkart_Settlement_${fromDate}.xlsx`
      : `Flipkart_Settlement_${fromDate}_to_${toDate}.xlsx`;

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(buf);
  } catch (err) {
    logger.error({ err: err.message }, 'Failed to export active listings XLSX');
    res.status(500).send('Export error: ' + err.message);
  }
});

router.get('/export/active-listings-monthly.xlsx', requireAuth, requireDownloadAccess, async (req, res) => {
  try {
    await offerDb.ensureSchema();

    let month = (req.query.month || '').trim();
    let compareMonth = (req.query.compare_month || '').trim();
    const q = (req.query.q || '').trim();

    if (!month || month === 'all') {
      const latestMonthRes = await offerDb.query(
        `SELECT to_char(metric_date, 'YYYY-MM') AS ym FROM active_listing_daily_metrics ORDER BY metric_date DESC LIMIT 1`
      );
      month = latestMonthRes.rows[0]?.ym || new Date().toISOString().slice(0, 7);
    }

    const where = [];
    const params = [];

    if (month && month !== 'all') {
      params.push(month);
      where.push(`(to_char(m.metric_date, 'YYYY-MM') = $${params.length} OR to_char(m.metric_date, 'Mon-YYYY') ILIKE $${params.length})`);
    }

    if (q) {
      params.push(`%${q}%`);
      where.push(`(c.listing_id ILIKE $${params.length} OR c.fsn ILIKE $${params.length} OR c.sku ILIKE $${params.length} OR c.product_title ILIKE $${params.length})`);
    }

    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

    const listQuery = `
      SELECT 
        to_char(m.metric_date, 'Mon-YYYY') AS month_label,
        to_char(m.metric_date, 'YYYY-MM') AS month_ym,
        c.sku,
        c.fsn,
        c.listing_id,
        c.product_title,
        c.sub_category,
        c.mrp,
        c.first_seen_on,
        COUNT(DISTINCT m.metric_date)::int AS days_tracked,
        ROUND(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY m.bank_settlement)::numeric, 2) AS median_settlement,
        MIN(m.bank_settlement) AS min_settlement,
        MAX(m.bank_settlement) AS max_settlement,
        ROUND(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY m.selling_price)::numeric, 2) AS median_selling_price,
        MIN(m.selling_price) AS min_selling_price,
        MAX(m.selling_price) AS max_selling_price
      FROM active_listing_daily_metrics m
      JOIN active_listing_catalog c ON c.listing_id = m.listing_id
      ${whereSql}
      GROUP BY month_label, month_ym, c.sku, c.fsn, c.listing_id, c.product_title, c.sub_category, c.mrp, c.first_seen_on
      ORDER BY c.sku ASC
    `;

    const summaryQuery = `
      WITH monthly_base AS (
        SELECT 
          to_char(m.metric_date, 'Mon-YYYY') AS month_label,
          to_char(m.metric_date, 'YYYY-MM') AS month_ym,
          COUNT(DISTINCT c.sku)::int AS total_skus,
          ROUND(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY m.bank_settlement)::numeric, 2) AS catalog_median_settlement,
          ROUND(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY m.selling_price)::numeric, 2) AS catalog_median_price,
          COUNT(DISTINCT m.metric_date)::int AS days_tracked
        FROM active_listing_daily_metrics m
        JOIN active_listing_catalog c ON c.listing_id = m.listing_id
        GROUP BY to_char(m.metric_date, 'Mon-YYYY'), to_char(m.metric_date, 'YYYY-MM')
      ),
      new_catalog AS (
        SELECT to_char(first_seen_on, 'YYYY-MM') AS month_ym, COUNT(*)::int AS new_skus
        FROM active_listing_catalog
        GROUP BY to_char(first_seen_on, 'YYYY-MM')
      )
      SELECT 
        b.month_label,
        b.month_ym,
        b.total_skus,
        COALESCE(n.new_skus, 0) AS new_skus,
        b.catalog_median_settlement,
        b.catalog_median_price,
        b.days_tracked
      FROM monthly_base b
      LEFT JOIN new_catalog n ON b.month_ym = n.month_ym
      ORDER BY b.month_ym DESC
    `;

    const [rowsRes, summaryRes] = await Promise.all([
      offerDb.query(listQuery, params),
      offerDb.query(summaryQuery),
    ]);

    let compareRows = [];
    if (compareMonth) {
      const compRes = await offerDb.query(`
        WITH m1 AS (
          SELECT m.listing_id,
                 ROUND(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY m.bank_settlement)::numeric, 2) AS med_settlement_1,
                 ROUND(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY m.selling_price)::numeric, 2) AS med_price_1
          FROM active_listing_daily_metrics m
          WHERE to_char(m.metric_date, 'YYYY-MM') = $1 OR to_char(m.metric_date, 'Mon-YYYY') ILIKE $1
          GROUP BY m.listing_id
        ),
        m2 AS (
          SELECT m.listing_id,
                 ROUND(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY m.bank_settlement)::numeric, 2) AS med_settlement_2,
                 ROUND(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY m.selling_price)::numeric, 2) AS med_price_2
          FROM active_listing_daily_metrics m
          WHERE to_char(m.metric_date, 'YYYY-MM') = $2 OR to_char(m.metric_date, 'Mon-YYYY') ILIKE $2
          GROUP BY m.listing_id
        )
        SELECT c.sku, c.fsn, c.product_title,
               m1.med_settlement_1, m2.med_settlement_2,
               (m2.med_settlement_2 - m1.med_settlement_1) AS settlement_diff,
               m1.med_price_1, m2.med_price_2,
               (m2.med_price_2 - m1.med_price_1) AS price_diff
        FROM active_listing_catalog c
        LEFT JOIN m1 ON c.listing_id = m1.listing_id
        LEFT JOIN m2 ON c.listing_id = m2.listing_id
        WHERE m1.med_settlement_1 IS NOT NULL OR m2.med_settlement_2 IS NOT NULL
        ORDER BY ABS(COALESCE(m2.med_settlement_2 - m1.med_settlement_1, 0)) DESC
      `, [compareMonth, month]);
      compareRows = compRes.rows;
    }

    const monthLabel = rowsRes.rows[0]?.month_label || month;
    const buf = await buildMonthlySettlementWorkbook(rowsRes.rows, {
      monthLabel,
      compareMonthLabel: compareMonth,
      compareRows,
      summaryRows: summaryRes.rows,
      title: `Flipkart Monthly Median Settlement Report (${monthLabel})`,
    });

    const safeMonth = month.replace(/[^a-zA-Z0-9_-]/g, '_');
    const filename = `Flipkart_Monthly_Median_Settlement_${safeMonth}.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(buf);
  } catch (err) {
    logger.error({ err: err.message }, 'Failed to export monthly settlement XLSX');
    res.status(500).send('Export error: ' + err.message);
  }
});

router.post('/unique-listings/sync', requireScrapeAdmin, async (req, res) => {
  try {
    const n = await syncUniqueListingsFromOffers();
    res.json({ ok: true, unique: n });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/price-db/sync', requireScrapeAdmin, async (req, res) => {
  try {
    const { runPriceDbSyncCycle } = require('../scraper/sync-price-db');
    const result = await runPriceDbSyncCycle();
    res.json({ ok: true, result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/offer-db/sync', requireScrapeAdmin, async (req, res) => {
  try {
    const { runOfferDbSyncCycle } = require('../scraper/sync-offer-db');
    const result = await runOfferDbSyncCycle();
    res.json({ ok: true, result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/scrape/retry-failed', requireScrapeAdmin, async (req, res) => {
  try {
    const jobId = await jobManager.startRetryFailed({
      triggeredBy: req.body?.triggeredBy || 'ui:retry-failed',
    });
    res.status(202).json({ jobId, status: 'queued' });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

router.post('/price-scrape/retry-failed', requireScrapeAdmin, async (req, res) => {
  try {
    // Default price scrape only fills missing/error rows for today (not force)
    const jobId = await priceJobManager.startPriceScrape({
      triggeredBy: 'ui:price-retry-failed',
      force: false,
    });
    res.status(202).json({ jobId, status: 'queued' });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

router.get('/health', async (req, res) => {
  try {
    const { getHealthReport } = require('../utils/health');
    res.json(await getHealthReport());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/maintenance/cleanup-logs', requireScrapeAdmin, async (req, res) => {
  try {
    const { cleanupOldLogs } = require('../utils/retention');
    const summary = await cleanupOldLogs();
    res.json({ ok: true, summary });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/export/selling-prices.xlsx', requireDownloadAccess, async (req, res) => {
  try {
    await priceDb.ensureSchema();
    const from = (req.query.from || '').trim();
    const to = (req.query.to || '').trim();
    const single = (req.query.date || '').trim();

    let fromDate = from || single;
    let toDate = to || single;
    if (!fromDate || !toDate) {
      const { rows: d } = await priceDb.query(
        `SELECT MAX(price_date)::text AS d FROM listing_selling_prices`
      );
      fromDate = fromDate || d[0]?.d || new Date().toISOString().slice(0, 10);
      toDate = toDate || fromDate;
    }

    const { rows: dateRows } = await priceDb.query(
      `SELECT DISTINCT price_date::text AS d
       FROM listing_selling_prices
       WHERE price_date BETWEEN $1::date AND $2::date
       ORDER BY d ASC`,
      [fromDate, toDate]
    );
    const dates = dateRows.map((r) => r.d);

    const { rows: listings } = await priceDb.query(
      `SELECT listing_id, fsn, sku FROM unique_listings ORDER BY listing_id`
    );

    const { rows: prices } = await priceDb.query(
      `SELECT listing_id, price_date::text AS d, selling_price
       FROM listing_selling_prices
       WHERE price_date BETWEEN $1::date AND $2::date
         AND selling_price IS NOT NULL`,
      [fromDate, toDate]
    );

    const byListing = new Map();
    for (const l of listings) {
      byListing.set(l.listing_id, { ...l, prices: {} });
    }
    for (const p of prices) {
      const row = byListing.get(p.listing_id);
      if (!row) continue;
      row.prices[p.d] = p.selling_price;
    }

    // Only include listings that have at least one price in range (or all if empty range)
    let out = Array.from(byListing.values());
    if (dates.length) {
      out = out.filter((r) => dates.some((d) => r.prices[d] != null));
    }

    const buffer = await buildSellingPriceWorkbook({
      fromDate,
      toDate,
      dates,
      rows: out,
      title: `Selling prices ${fromDate} → ${toDate}`,
    });

    const name =
      fromDate === toDate
        ? `flipkart-selling-prices-${fromDate}.xlsx`
        : `flipkart-selling-prices-${fromDate}_to_${toDate}.xlsx`;

    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    res.send(Buffer.from(buffer));
  } catch (err) {
    logger.error({ err }, 'selling price xlsx failed');
    res.status(500).json({ error: err.message });
  }
});

/* ─── Amazon Top-50 ─── */

/* Myntra 10-page scrape */

router.post('/myntra/scrape', requireScrapeAdmin, requireMyntraScrapeAccess, async (req, res) => {
  try {
    const myntraJobManager = require('../jobs/myntraJobManager');
    const force = req.query.force === '1' || req.body?.force === true;
    const startUrl = String(req.body?.startUrl || '').trim() || null;
    const categoryIds = parseCsvList(req.body?.categoryIds || req.body?.categoryId || req.query.category);
    const maxPages = optionalNumber(req.body?.maxPages);
    const maxProducts = optionalNumber(req.body?.maxProducts);
    const delayMs = optionalNumber(req.body?.delayMs);
    const sendWeeklyReport = req.body?.sendWeeklyReport === true || req.body?.sendWeeklyReport === '1';
    const triggeredBy = req.body?.triggeredBy || req.user?.email || req.ip || 'api';

    if (await jobQueue.shouldQueueForDesktop(req)) {
      const myntraDb = require('../db/myntraDb');
      const { resolveCategories, DEFAULT_START_URL } = require('../scraper/myntra/runner');
      await myntraDb.ensureSchema();
      await jobQueue.checkOrSupersedeActive({
        db: myntraDb,
        table: 'myntra_scrape_jobs',
        force,
        label: 'Myntra scrape',
      });
      const resolvedCategories = await resolveCategories({
        categoryIds,
        startUrl,
        maxPages,
        maxProducts,
        delayMs,
      });
      const selectedIds = resolvedCategories.map((c) => c.id);
      const firstUrl = resolvedCategories[0]?.listingUrl || startUrl || DEFAULT_START_URL;
      const mode = resolvedCategories.length === 1 && selectedIds[0] === 'manual' ? 'manual' : 'category';
      const { rows } = await myntraDb.query(
        `INSERT INTO myntra_scrape_jobs
          (status, scrape_date, start_url, category_id, category_ids, mode, max_pages, max_products, delay_ms, triggered_by)
         VALUES ('queued', CURRENT_DATE, $1, $2, $3::jsonb, $4, $5, $6, $7, $8)
         RETURNING id`,
        [
          firstUrl,
          selectedIds.length === 1 ? selectedIds[0] : null,
          JSON.stringify(selectedIds),
          mode,
          Math.max(...resolvedCategories.map((c) => c.maxPages)),
          Math.max(...resolvedCategories.map((c) => c.maxProducts)),
          Math.max(...resolvedCategories.map((c) => c.delayMs)),
          triggeredBy,
        ]
      );
      const jobId = rows[0].id;
      await jobQueue.notifyQueueEvent(myntraDb, 'myntra_scrape_jobs', jobId, 'queued');
      return res.status(202).json({ ok: true, jobId, status: 'queued', executionMode: 'desktop', message: 'Myntra scrape queued for Desktop Worker!' });
    }

    const jobId = await myntraJobManager.startScrape({
      triggeredBy,
      startUrl,
      categoryIds,
      maxPages,
      maxProducts,
      delayMs,
      sendWeeklyReport,
      force,
    });
    res.status(202).json({ ok: true, jobId, status: 'queued', executionMode: 'vps', message: 'Myntra scrape started on server!' });
  } catch (err) {
    const status = err.status || (err.code === 'ALREADY_RUNNING' ? 409 : 500);
    res.status(status).json({ error: err.message, jobId: err.jobId || null });
  }
});

router.post('/myntra/stop', requireScrapeAdmin, requireMyntraScrapeAccess, async (req, res) => {
  try {
    const myntraDb = require('../db/myntraDb');
    await myntraDb.ensureSchema();
    const jobId = Number(req.body?.jobId) || null;
    const dbCancel = await jobQueue.cancelJobs({ db: myntraDb, table: 'myntra_scrape_jobs', jobId, reason: 'Stopped by user' });
    res.json({ ok: true, jobId: dbCancel.jobId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/myntra/categories', requireMyntraScrapeAccess, async (_req, res) => {
  try {
    const myntraDb = require('../db/myntraDb');
    const categories = await myntraDb.listCategories();
    res.json({ categories });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/myntra/jobs/:id', async (req, res) => {
  try {
    const myntraJobManager = require('../jobs/myntraJobManager');
    const job = await myntraJobManager.getJob(Number(req.params.id));
    if (!job) return res.status(404).json({ error: 'Job not found' });
    const logs = await myntraJobManager.getJobLogs(job.id, Number(req.query.after || 0));
    res.json({ ...job, logs });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/export/myntra-report.xlsx', requireDownloadAccess, async (req, res) => {
  try {
    const { buildMyntraAnalysis } = require('../scraper/myntra/analysis');
    const { buildMyntraReportWorkbook } = require('../utils/xlsx');
    const date =
      String(req.query.date || '').trim() ||
      new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    const categoryId = String(req.query.category || '').trim();
    const analysis = await buildMyntraAnalysis({ reportDate: date, categoryId });
    const buffer = await buildMyntraReportWorkbook(analysis);
    const safeCat = categoryId ? `-${categoryId.replace(/[^a-z0-9-]/gi, '-')}` : '';
    const name = `myntra-product-movement${safeCat}-${analysis.reportDate || date}.xlsx`;
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    res.send(Buffer.from(buffer));
  } catch (err) {
    logger.error({ err }, 'myntra report xlsx failed');
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// Amazon ASIN On-Demand Product Scraper APIs
// ==========================================
router.post('/amazon/asin-scraper/start', requireScrapeAdmin, async (req, res) => {
  try {
    const amazonAsinJobManager = require('../jobs/amazonAsinJobManager');
    const { parseAsinsInput } = require('../utils/asinParser');

    const { asins, rawText, fileBase64, filename, mode, workers, force } = req.body || {};
    const parsedAsins = parseAsinsInput({ asins, rawText, fileBase64, filename });

    if (!parsedAsins.length) {
      return res.status(400).json({
        error: 'No valid 10-character Amazon ASINs found. Please check your uploaded file or pasted text.',
      });
    }

    const cleanMode = mode === 'browser' ? 'browser' : 'fast';
    const cleanWorkers = Math.min(Math.max(Number(workers) || 3, 1), 6);
    const triggeredBy = req.body?.triggeredBy || req.user?.email || req.ip || 'ui';

    if (await jobQueue.shouldQueueForDesktop(req)) {
      const amazonAsinDb = require('../db/amazonAsinDb');
      await amazonAsinDb.ensureSchema();
      await jobQueue.checkOrSupersedeActive({
        db: amazonAsinDb,
        table: 'amazon_asin_scrape_jobs',
        force: Boolean(force),
        label: 'Amazon ASIN scrape',
      });
      const { rows } = await amazonAsinDb.query(
        `INSERT INTO amazon_asin_scrape_jobs
           (status, total, processed, ok_count, fail_count, asins, options, triggered_by, started_at)
         VALUES ('queued', $1, 0, 0, 0, $2::jsonb, $3::jsonb, $4, now())
         RETURNING id`,
        [
          parsedAsins.length,
          JSON.stringify(parsedAsins),
          JSON.stringify({ mode: cleanMode, workers: cleanWorkers }),
          triggeredBy,
        ]
      );
      const jobId = Number(rows[0].id);
      await jobQueue.notifyQueueEvent(amazonAsinDb, 'amazon_asin_scrape_jobs', jobId, 'queued');
      return res.status(202).json({
        ok: true,
        jobId,
        count: parsedAsins.length,
        status: 'queued',
        executionMode: 'desktop',
        message: 'Amazon ASIN scrape queued! Desktop Worker will execute this locally on your PC.',
      });
    }

    const jobId = await amazonAsinJobManager.startAsinScrape({
      asins: parsedAsins,
      mode: cleanMode,
      workers: cleanWorkers,
      triggeredBy,
      force: Boolean(force),
    });

    res.status(202).json({
      ok: true,
      jobId,
      count: parsedAsins.length,
      status: 'running',
      executionMode: 'vps',
      message: 'Amazon ASIN scrape started on server.',
    });
  } catch (err) {
    const status = err.status || (err.code === 'ALREADY_RUNNING' ? 409 : 500);
    res.status(status).json({ error: err.message, jobId: err.jobId || null });
  }
});

router.post('/amazon/asin-scraper/stop', requireScrapeAdmin, async (req, res) => {
  try {
    const amazonAsinDb = require('../db/amazonAsinDb');
    const amazonAsinJobManager = require('../jobs/amazonAsinJobManager');
    const jobId = Number(req.body?.jobId) || null;
    await amazonAsinDb.ensureSchema();
    const dbCancel = await jobQueue.cancelJobs({ db: amazonAsinDb, table: 'amazon_asin_scrape_jobs', jobId, reason: 'Cancelled by user' });
    if (jobId) {
      await amazonAsinJobManager.stopJob(jobId).catch(() => {});
    } else {
      amazonAsinJobManager.stopRequested = true;
    }
    res.json({ ok: true, jobId: dbCancel.jobId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/amazon/asin-scraper/jobs/:id', async (req, res) => {
  try {
    const amazonAsinJobManager = require('../jobs/amazonAsinJobManager');
    const jobId = Number(req.params.id);
    const job = await amazonAsinJobManager.getJob(jobId);
    if (!job) return res.status(404).json({ error: 'Job not found' });

    let items = null;
    let totalItems = null;
    if (req.query.includeItems === '1') {
      const itemRes = await amazonAsinJobManager.getJobItems(jobId, {
        limit: Number(req.query.limit) || 100,
        offset: Number(req.query.offset) || 0,
        search: req.query.search || '',
        status: req.query.status || null,
      });
      items = itemRes.items;
      totalItems = itemRes.totalCount;
    }

    const logs = await amazonAsinJobManager.getJobLogs(jobId, Number(req.query.afterLog || 0));

    res.json({
      ...job,
      items,
      totalItems,
      logs,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/amazon/asin-scraper/jobs/:id/export.xlsx', requireDownloadAccess, async (req, res) => {
  try {
    const amazonAsinJobManager = require('../jobs/amazonAsinJobManager');
    const { buildAmazonAsinScrapeWorkbook } = require('../utils/xlsx');
    const jobId = Number(req.params.id);
    const job = await amazonAsinJobManager.getJob(jobId);
    if (!job) return res.status(404).json({ error: 'Job not found' });

    const items = await amazonAsinJobManager.getAllJobItems(jobId);
    const buffer = await buildAmazonAsinScrapeWorkbook({
      job,
      items,
      title: `Amazon ASIN Scrape (Job #${job.id})`,
    });

    const dateStr = new Date().toISOString().slice(0, 10);
    const filename = `Amazon-ASIN-Scrape-Job-${job.id}-${dateStr}.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(Buffer.from(buffer));
  } catch (err) {
    logger.error({ err }, 'ASIN scrape export.xlsx failed');
    res.status(500).json({ error: err.message });
  }
});

router.get('/amazon/asin-scraper/jobs/:id/export.csv', requireDownloadAccess, async (req, res) => {
  try {
    const amazonAsinJobManager = require('../jobs/amazonAsinJobManager');
    const jobId = Number(req.params.id);
    const job = await amazonAsinJobManager.getJob(jobId);
    if (!job) return res.status(404).json({ error: 'Job not found' });

    const items = await amazonAsinJobManager.getAllJobItems(jobId);
    const headers = [
      'ASIN',
      'Title',
      'Brand',
      'Price (INR)',
      'MRP (INR)',
      'Discount (INR)',
      'Discount %',
      'Rating',
      'Reviews',
      'Availability',
      'In Stock',
      'BSR Rank',
      'BSR Category',
      'Color',
      'Material',
      'Product URL',
      'Status',
      'Scraped At',
    ];

    const escapeCsv = (val) => {
      if (val == null) return '';
      const s = String(val).replace(/"/g, '""');
      return `"${s}"`;
    };

    const lines = [headers.map(escapeCsv).join(',')];
    for (const it of items) {
      lines.push(
        [
          it.asin,
          it.title,
          it.brand,
          it.standard_price,
          it.maximum_retail_price,
          it.discount_amount,
          it.discount_percent,
          it.rating,
          it.review_count,
          it.availability,
          it.in_stock ? 'YES' : 'NO',
          it.bsr_rank,
          it.bsr_category,
          it.color,
          it.material,
          it.product_url,
          it.status,
          it.scraped_at,
        ]
          .map(escapeCsv)
          .join(',')
      );
    }

    const dateStr = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="Amazon-ASIN-Scrape-Job-${job.id}-${dateStr}.csv"`);
    res.send(lines.join('\r\n'));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/amazon/asin-scraper/template.xlsx', async (_req, res) => {
  try {
    const ExcelJS = require('exceljs');
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('ASINs');
    ws.columns = [
      { header: 'ASIN', key: 'asin', width: 16 },
      { header: 'Product Name / Notes (Optional)', key: 'notes', width: 35 },
    ];
    const header = ws.getRow(1);
    header.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF232F3E' } };
    header.alignment = { vertical: 'middle' };

    ws.addRow({ asin: 'B08N5WRWNW', notes: 'Apple MacBook Pro M1' });
    ws.addRow({ asin: 'B0CR6PQM8V', notes: 'OnePlus 12' });
    ws.addRow({ asin: 'B0C7Q48Y6H', notes: 'Samsung Galaxy M34' });
    ws.addRow({ asin: 'B0BDK62PDX', notes: 'Apple iPhone 14' });
    ws.addRow({ asin: 'B09G9BL5CP', notes: 'Apple iPad 9th Gen' });

    const buffer = await wb.xlsx.writeBuffer();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="Amazon-ASIN-Upload-Template.xlsx"');
    res.send(Buffer.from(buffer));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/amazon/asin-scraper/jobs/:id', requireScrapeAdmin, async (req, res) => {
  try {
    const amazonAsinJobManager = require('../jobs/amazonAsinJobManager');
    const jobId = Number(req.params.id);
    await amazonAsinJobManager.deleteJob(jobId);
    res.json({ ok: true, deleted: jobId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/amazon/dotd-scrape', requireScrapeAdmin, async (req, res) => {
  const target = req.body?.source === 'dotd' ? '/amazon/dotd' : '/amazon/reports';
  try {
    const { runDOTDScrape } = require('../scraper/amazon-dotd');
    runDOTDScrape().catch(e => console.error('DOTD Scrape Failed:', e));
    if (req.body?.ui) return res.redirect(`${target}?msg=dotd_started`);
    return res.json({ success: true });
  } catch(e) {
    if (req.body?.ui) return res.redirect(`${target}?err=` + encodeURIComponent(e.message));
    return res.status(500).json({ error: e.message });
  }
});

router.post('/amazon/top50-scrape', requireScrapeAdmin, async (req, res) => {
  try {
    const amazonJobManager = require('../jobs/amazonJobManager');
    const categoryId = req.body?.categoryId || req.query.categoryId || null;
    const force = req.query.force === '1' || req.body?.force === true;
    const jobId = await amazonJobManager.startTop50Scrape({
      triggeredBy: req.body?.triggeredBy || req.ip || 'api',
      categoryId: categoryId || null,
      force,
    });
    res.status(202).json({ jobId, status: 'queued' });
  } catch (err) {
    const status = err.code === 'ALREADY_RUNNING' ? 409 : 500;
    res.status(status).json({ error: err.message });
  }
});

router.get('/amazon/jobs/:id', async (req, res) => {
  try {
    const amazonJobManager = require('../jobs/amazonJobManager');
    const job = await amazonJobManager.getJob(Number(req.params.id));
    if (!job) return res.status(404).json({ error: 'Job not found' });
    const logs = await amazonJobManager.getJobLogs(job.id, Number(req.query.after || 0));
    res.json({ ...job, logs });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/amazon/categories', async (_req, res) => {
  try {
    const amazonDb = require('../db/amazonDb');
    if (!amazonDb.enabled) return res.status(503).json({ error: 'Amazon DB not configured' });
    await amazonDb.ensureSchema();
    const { rows } = await amazonDb.query(
      `SELECT id, label, bestsellers_url, browse_node, enabled, sort_order, updated_at
       FROM amazon_categories ORDER BY sort_order, id`
    );
    res.json({ categories: rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/export/amazon-top50.xlsx', requireDownloadAccess, async (req, res) => {
  try {
    const amazonDb = require('../db/amazonDb');
    const { buildAmazonTop50Workbook } = require('../utils/xlsx');
    if (!amazonDb.enabled) return res.status(503).json({ error: 'Amazon DB not configured' });
    await amazonDb.ensureSchema();

    const date =
      (req.query.date || '').trim() ||
      new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    const categoryId = (req.query.category || '').trim();

    const params = [date];
    let where = 'r.scrape_date = $1';
    if (categoryId) {
      params.push(categoryId);
      where += ` AND r.category_id = $${params.length}`;
    }

    const { rows } = await amazonDb.query(
      `SELECT
         r.scrape_date, r.category_id, r.rank, r.asin, r.title, r.product_url,
         c.label AS category_label, c.browse_node,
         p.feed_product_type, p.brand_name, p.item_name, p.product_description,
         p.bullet_points, p.part_number, p.manufacturer, p.color_name, p.material_type,
         p.fabric_type, p.pattern_type, p.style_name, p.department_name, p.care_instructions,
         COALESCE(d.standard_price, p.standard_price) AS standard_price,
         COALESCE(d.maximum_retail_price, p.maximum_retail_price) AS maximum_retail_price,
         COALESCE(d.attributes, p.attributes) AS attributes,
         p.image_urls, p.firebase_images, p.scrape_status
       FROM amazon_top50_ranks r
       JOIN amazon_categories c ON c.id = r.category_id
       LEFT JOIN amazon_products p ON p.asin = r.asin
       LEFT JOIN amazon_product_daily d
         ON d.asin = r.asin AND d.category_id = r.category_id AND d.scrape_date = r.scrape_date
       WHERE ${where}
       ORDER BY c.sort_order, r.rank`,
      params
    );

    const buffer = await buildAmazonTop50Workbook({
      scrapeDate: date,
      rows,
      title: categoryId
        ? `Amazon Top-50 ${categoryId} — ${date}`
        : `Amazon Top-50 RankReady — ${date}`,
    });

    const safeCat = categoryId ? `-${categoryId}` : '';
    const name = `amazon-top50-rankready${safeCat}-${date}.xlsx`;
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    res.send(Buffer.from(buffer));
  } catch (err) {
    logger.error({ err }, 'amazon top50 xlsx failed');
    res.status(500).json({ error: err.message });
  }
});

router.get('/export/amazon-bsr-momentum.xlsx', requireDownloadAccess, async (req, res) => {
  try {
    const amazonDb = require('../db/amazonDb');
    const { loadDayRows, prevDate } = require('../scraper/amazon/analysis');
    const { buildBsrMomentumRows } = require('../scraper/amazon/bsrReport');
    const { buildAmazonBsrMomentumWorkbook } = require('../utils/xlsx');
    if (!amazonDb.enabled) return res.status(503).json({ error: 'Amazon DB not configured' });
    await amazonDb.ensureSchema();

    const date =
      (req.query.date || '').trim() ||
      new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    const categoryId = (req.query.category || '').trim();
    const momentumFilter = (req.query.momentum || '').trim().toUpperCase();
    const prev = prevDate(date);

    let today = await loadDayRows(date);
    let yesterday = await loadDayRows(prev);
    if (categoryId) {
      today = today.filter((r) => r.category_id === categoryId);
      yesterday = yesterday.filter((r) => r.category_id === categoryId);
    }
    let rows = buildBsrMomentumRows(today, yesterday);
    if (momentumFilter) {
      rows = rows.filter((r) => {
        if (momentumFilter === 'RISING') return r.momentum === 'RISING' || r.momentum === 'RISING_FAST';
        if (momentumFilter === 'FALLING') return r.momentum === 'FALLING' || r.momentum === 'FALLING_FAST';
        return r.momentum === momentumFilter;
      });
    }

    const buffer = await buildAmazonBsrMomentumWorkbook({
      scrapeDate: date,
      prevDate: prev,
      rows,
      title: `Amazon BSR Momentum — ${date}`,
    });
    const name = `amazon-bsr-momentum-${date}.xlsx`;
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    res.send(Buffer.from(buffer));
  } catch (err) {
    logger.error({ err }, 'amazon bsr momentum xlsx failed');
    res.status(500).json({ error: err.message });
  }
});

// --- Reviews scraper API endpoints ---
const reviewsJobManager = require('../jobs/reviewsJobManager');
const reviewsDb = require('../db/reviewsDb');
const reviewsRunner = require('../scraper/reviews/runner');

function requireReviewScrapeAccess(req, res, next) {
  if (req.user?.role === 'admin') return next();
  if (!accessUtil.canAccessPath(req.user, '/reviews/start')) {
    return res.status(403).json({ error: 'Review scraping is not enabled for this account' });
  }
  return next();
}

router.post('/reviews/start', requireReviewScrapeAccess, async (req, res) => {
  try {
    const marketplace = String(req.body?.marketplace || '').toLowerCase();
    if (!['flipkart', 'amazon'].includes(marketplace)) {
      return res.status(400).json({ error: `Invalid marketplace: ${marketplace || 'missing'}` });
    }
    const lookbackDays = Number(req.body?.lookback_days ?? req.body?.lookbackDays ?? 20);
    const maxPages = Number(req.body?.max_pages ?? req.body?.maxPages ?? 10);
    const force = req.body?.force === true || req.query.force === '1';
    const purgePrevious = req.body?.purge_previous === true || req.body?.purgePrevious === true || req.query.purge_previous === '1';
    const triggeredBy = req.body?.triggeredBy || req.user?.email || req.ip || 'api';

    const identifiers = reviewsRunner.cleanIdentifiers(req.body?.identifiers, marketplace);

    if (await jobQueue.shouldQueueForDesktop(req)) {
      const reviewsDb = require('../db/reviewsDb');
      await reviewsDb.ensureSchema();
      await jobQueue.checkOrSupersedeActive({
        db: reviewsDb,
        table: 'review_scrape_jobs',
        force,
        label: 'Reviews scrape',
      });
      const { rows } = await reviewsDb.query(
        `INSERT INTO review_scrape_jobs
           (marketplace, status, identifiers, total, processed, ok_count, fail_count,
            lookback_days, max_pages, triggered_by, options)
         VALUES ($1, 'queued', $2::jsonb, 0, 0, 0, 0, $3, $4, $5, $6::jsonb)
         RETURNING id`,
        [
          marketplace,
          JSON.stringify(Array.isArray(identifiers) ? identifiers : []),
          lookbackDays,
          maxPages,
          triggeredBy,
          JSON.stringify({ purgePrevious }),
        ]
      );
      const jobId = rows[0].id;
      await jobQueue.notifyQueueEvent(reviewsDb, 'review_scrape_jobs', jobId, 'queued');
      return res.status(202).json({
        ok: true,
        jobId,
        status: 'queued',
        executionMode: 'desktop',
        identifiers,
        message: 'Reviews scrape queued for Desktop Worker!',
      });
    }

    const jobId = await reviewsJobManager.startScrape({
      marketplace,
      identifiers,
      lookbackDays,
      maxPages,
      triggeredBy,
      force,
      purgePrevious,
    });
    res.status(202).json({ ok: true, jobId, status: 'queued', executionMode: 'vps', identifiers, message: 'Reviews scrape started on server!' });
  } catch (err) {
    logger.warn({ err: err.message }, 'reviews start failed');
    res.status(err.status || (err.code === 'ALREADY_RUNNING' ? 409 : 500)).json({ error: err.message, jobId: err.jobId || null });
  }
});

router.post('/reviews/purge', requireReviewScrapeAccess, async (req, res) => {
  try {
    const { marketplace, identifier, identifiers, all } = req.body || {};
    const result = await reviewsDb.purgeReviewsData({ marketplace, identifier, identifiers, all });
    res.json({ ok: true, purged: result });
  } catch (err) {
    logger.error({ err }, 'reviews purge failed');
    res.status(500).json({ error: err.message });
  }
});

router.post('/reviews/stop', requireReviewScrapeAccess, async (req, res) => {
  try {
    const reviewsDb = require('../db/reviewsDb');
    await reviewsDb.ensureSchema();
    const jobId = Number(req.body?.jobId) || null;
    const dbCancel = await jobQueue.cancelJobs({ db: reviewsDb, table: 'review_scrape_jobs', jobId, reason: 'Stopped by user' });
    const result = await reviewsJobManager.stopJob(dbCancel.jobId || jobId || null).catch(() => ({ ok: true }));
    res.json({ ...result, ok: true, jobId: dbCancel.jobId || jobId || null });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/reviews/jobs/:id', async (req, res) => {
  try {
    const job = await reviewsJobManager.getJob(Number(req.params.id));
    if (!job) return res.status(404).json({ error: 'Job not found' });
    const logs = await reviewsJobManager.getJobLogs(job.id, Number(req.query.after || 0));
    res.json({ ...job, logs });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/reviews/jobs/:id/logs', async (req, res) => {
  try {
    const after = Number(req.query.after || 0);
    const logs = await reviewsJobManager.getJobLogs(Number(req.params.id), after);
    res.json({ logs });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/reviews/recent-jobs', async (req, res) => {
  try {
    const jobs = await reviewsJobManager.listRecentJobs({
      limit: Number(req.query.limit || 20),
      marketplace: req.query.marketplace || null,
    });
    res.json({ jobs });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/reviews/products', async (req, res) => {
  try {
    const products = await reviewsDb.listProducts({
      marketplace: req.query.marketplace || null,
      q: req.query.q || '',
      limit: Math.min(Number(req.query.limit || 100), 200),
      offset: Math.max(0, Number(req.query.offset || 0)),
    });
    res.json({ products });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/reviews/products/:marketplace/:identifier', async (req, res) => {
  try {
    const product = await reviewsDb.getProduct(req.params.marketplace, req.params.identifier);
    if (!product) return res.status(404).json({ error: 'Product not found' });
    const reviews = await reviewsDb.listReviews({
      marketplace: req.params.marketplace,
      identifier: req.params.identifier,
      page: Number(req.query.page || 1),
      limit: Math.min(Number(req.query.limit || 50), 200),
    });
    const daily = await reviewsDb.listDaily({
      marketplace: req.params.marketplace,
      identifier: req.params.identifier,
      days: 20,
    });
    res.json({ product, reviews: reviews.rows, reviews_total: reviews.total, daily });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/reviews/products/:marketplace/:identifier/reviews', async (req, res) => {
  try {
    const result = await reviewsDb.listReviews({
      marketplace: req.params.marketplace,
      identifier: req.params.identifier,
      rating: req.query.rating || null,
      page: Number(req.query.page || 1),
      limit: Math.min(Number(req.query.limit || 50), 200),
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/reviews/products/:marketplace/:identifier/daily', async (req, res) => {
  try {
    const daily = await reviewsDb.listDaily({
      marketplace: req.params.marketplace,
      identifier: req.params.identifier,
      days: Math.min(Number(req.query.days || 20), 60),
    });
    res.json({ daily });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/reviews/analytics', async (req, res) => {
  try {
    await reviewsDb.ensureSchema();
    const stats = await reviewsDb.getDashboardStats();
    res.json(stats);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/reviews/snapshots/:marketplace/:identifier', async (req, res) => {
  try {
    await reviewsDb.ensureSchema();
    const days = Math.min(Number(req.query.days || 30), 90);
    const snapshots = await reviewsDb.getProductSnapshots(
      req.params.marketplace,
      req.params.identifier,
      days
    );
    res.json({ snapshots });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/desktop-worker/status', async (req, res) => {
  try {
    const db = require('../db');
    const priceDb = require('../db/priceDb');
    const [offers, prices, recalls, activeListings, amazon, myntra, reviews] = await Promise.all([
      db.query('SELECT id, status, started_at, finished_at, triggered_by FROM scrape_jobs ORDER BY id DESC LIMIT 1').catch(() => ({ rows: [] })),
      priceDb.query('SELECT id, status, started_at, finished_at, triggered_by FROM price_scrape_jobs ORDER BY id DESC LIMIT 1').catch(() => ({ rows: [] })),
      db.query('SELECT id, status, started_at, finished_at, triggered_by FROM recall_scrape_jobs ORDER BY id DESC LIMIT 1').catch(() => ({ rows: [] })),
      db.query('SELECT id, status, started_at, finished_at, triggered_by FROM active_listing_jobs ORDER BY id DESC LIMIT 1').catch(() => ({ rows: [] })),
      db.query('SELECT id, status, started_at, finished_at, triggered_by FROM amazon_asin_scrape_jobs ORDER BY id DESC LIMIT 1').catch(() => ({ rows: [] })),
      db.query('SELECT id, status, started_at, finished_at, triggered_by FROM myntra_scrape_jobs ORDER BY id DESC LIMIT 1').catch(() => ({ rows: [] })),
      db.query('SELECT id, status, started_at, finished_at, triggered_by FROM review_scrape_jobs ORDER BY id DESC LIMIT 1').catch(() => ({ rows: [] }))
    ]);

    const anyRunning = [
      offers.rows[0], prices.rows[0], recalls.rows[0], activeListings.rows[0],
      amazon.rows[0], myntra.rows[0], reviews.rows[0]
    ].some((j) => j && j.status === 'running');

    // Lets browser pages decide whether a same-PC desktop app is plausible
    // before probing 127.0.0.1 directly (avoids guaranteed-refused console
    // errors for pure-VPS visitors). Missing table (pre-migration DB) → false.
    let agentSeenRecently = false;
    let lastAgentSeenAt = null;
    try {
      const seen = await db.query(
        `SELECT max(last_seen_at) AS last_seen_at FROM desktop_devices WHERE last_seen_at > now() - interval '15 minutes'`
      );
      lastAgentSeenAt = seen.rows[0]?.last_seen_at || null;
      agentSeenRecently = Boolean(lastAgentSeenAt);
    } catch (_) {}

    res.json({
      ok: true,
      queueActive: true,
      anyRunning,
      agentSeenRecently,
      lastAgentSeenAt,
      latestJobs: {
        offers: offers.rows[0] || null,
        prices: prices.rows[0] || null,
        recalls: recalls.rows[0] || null,
        activeListings: activeListings.rows[0] || null,
        amazon: amazon.rows[0] || null,
        myntra: myntra.rows[0] || null,
        reviews: reviews.rows[0] || null
      }
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

module.exports = router;
