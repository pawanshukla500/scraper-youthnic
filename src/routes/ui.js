'use strict';

const express = require('express');
const config = require('../config');
const officeDb = require('../db');
const offerDb = require('../db/offerDb');
const priceDb = require('../db/priceDb');
const auth = require('../utils/auth');
const accessUtil = require('../utils/access');
const neonAuth = require('../utils/neonAuth');
const priceJobManager = require('../jobs/priceJobManager');
const recallJobManager = require('../jobs/recallJobManager');
const myntraJobManager = require('../jobs/myntraJobManager');
const reviewsJobManager = require('../jobs/reviewsJobManager');
const amazonAsinJobManager = require('../jobs/amazonAsinJobManager');
const activeListingsJobManager = require('../jobs/activeListingsJobManager');
const settings = require('../utils/settings');
const logger = require('../utils/logger');
const { sanitizeUserError } = require('../utils/userError');
const emailActivity = require('../utils/emailActivity');
const googleSheets = require('../utils/googleSheets');
const { attachDaySellingPrices } = require('../utils/mapDayPrices');

/** Offer scrape data lives on Hostinger Postgres (offerDb) */
const db = offerDb;

const router = express.Router();

/** Automatically sanitize any error strings passed to res.render */
// CSRF Protection: Validate Origin / Referer on state-modifying requests
router.use((req, res, next) => {
  if (['POST', 'PUT', 'DELETE', 'PATCH'].includes(req.method)) {
    if (['/login', '/register', '/forgot-password', '/reset-password'].includes(req.path)) {
      return next();
    }
    const origin = req.headers.origin;
    const referer = req.headers.referer;
    const host = req.headers.host;
    const forwardedHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
    const matchesAllowedHost = (candidateHost) => candidateHost === host || (forwardedHost && candidateHost === forwardedHost);
    if (origin) {
      try {
        const originHost = new URL(origin).host;
        if (!matchesAllowedHost(originHost)) {
          logger.warn({ origin, host, forwardedHost, path: req.path }, 'CSRF check failed: Origin does not match Host');
          return res.status(403).send('Cross-site request forgery detected.');
        }
      } catch (_) {
        return res.status(403).send('Invalid Origin header.');
      }
    } else if (referer) {
      try {
        const refererHost = new URL(referer).host;
        if (!matchesAllowedHost(refererHost)) {
          logger.warn({ referer, host, forwardedHost, path: req.path }, 'CSRF check failed: Referer does not match Host');
          return res.status(403).send('Cross-site request forgery detected.');
        }
      } catch (_) {
        return res.status(403).send('Invalid Referer header.');
      }
    }
  }
  next();
});

router.use((req, res, next) => {
  const origRender = res.render.bind(res);
  res.render = function (view, locals, callback) {
    if (locals && typeof locals === 'object' && locals.error) {
      locals.error = sanitizeUserError(locals.error);
    }
    return origRender(view, locals, callback);
  };
  next();
});

function requireDownloadAccess(req, res, next) {
  if (req.user?.role === 'admin') return next();
  if (req.user?.access?.can_download === false) {
    return res.status(403).render('forbidden', {
      title: 'Download restricted',
      message: 'Data download is not permitted for your account.',
      hideSidebar: false,
    });
  }
  next();
}

function requirePageAuth(req, res, next) {
  if (!req.isAuthenticated) return res.redirect('/login');
  if (accessUtil.isPendingUser(req.user) && req.path !== '/pending') {
    return res.redirect('/pending');
  }
  if (!accessUtil.canAccessPath(req.user, req.path)) {
    return res.status(403).render('forbidden', {
      title: 'Access denied',
      message: 'Your account does not have access to this panel.',
      hideSidebar: false,
    });
  }
  return next();
}

function requireAdmin(req, res, next) {
  if (req.isAuthenticated && req.user?.role === 'admin') return next();
  return res.status(403).render('forbidden', {
    title: 'Admin required',
    message: 'Admin access is required for this page.',
    hideSidebar: false,
  });
}

function fmtDate(d) {
  if (!d) return '—';
  return new Date(d).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' });
}

function parseAccessFromBody(body, role) {
  const marketplaces = accessUtil.ALL_MARKETPLACES.filter((m) => body[`mp_${m}`] === '1');
  const panels = {};
  for (const p of Object.keys(accessUtil.ALL_PANELS)) {
    panels[p] = body[`panel_${p}`] === '1';
  }
  if (role === 'admin') return accessUtil.adminAccess();
  return accessUtil.normalizeAccess(
    {
      marketplaces: marketplaces.length ? marketplaces : ['flipkart'],
      panels,
      can_scrape: body.can_scrape === '1',
      can_download: body.can_download === '1',
      report_only: body.report_only === '1',
    },
    role
  );
}

router.get('/login', (req, res) => {
  if (req.isAuthenticated) {
    return res.redirect(accessUtil.isPendingUser(req.user) ? '/pending' : '/');
  }
  return res.render('login', {
    error: null,
    notice: req.query.registered
      ? 'Account created — sign in'
      : req.query.neon
        ? 'Neon Auth browser login needs a trusted origin. Use this form (server login works).'
        : null,
    title: 'Login',
    hideSidebar: true,
    email: '',
  });
});

router.post('/login', express.urlencoded({ extended: false }), async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  try {
    // Shared credential check (Neon first, then local hash) — see loginService.
    const { authenticate } = require('../utils/loginService');
    const authenticated = await authenticate(email, password);
    if (!authenticated) {
      return res.status(401).render('login', {
        error: 'Invalid email or password',
        email,
        title: 'Login',
        hideSidebar: true,
        notice: null,
      });
    }
    const user = authenticated.user;
    const via = authenticated.via === 'neon' ? 'neon' : 'hostinger';

    await auth.touchLogin(user.id);
    auth.setSessionCookie(res, user, req);
    logger.info({ email: user.email, role: user.role, via }, 'User signed in');
    res.redirect(accessUtil.isPendingUser(user) ? '/pending' : '/');
  } catch (err) {
    res.status(500).render('login', {
      error: sanitizeUserError(err, 'Sign in failed due to a server error. Please try again.'),
      email,
      title: 'Login',
      hideSidebar: true,
      notice: null,
    });
  }
});

router.get('/register', (req, res) => {
  if (req.isAuthenticated) {
    return res.redirect(accessUtil.isPendingUser(req.user) ? '/pending' : '/');
  }
  return res.render('register', {
    title: 'Create Account',
    hideSidebar: true,
    error: null,
    name: '',
    email: '',
  });
});

router.post('/register', express.urlencoded({ extended: false }), async (req, res) => {
  const name = String(req.body.name || '').trim();
  const email = String(req.body.email || '').trim().toLowerCase();
  try {
    const { signup } = require('../utils/signupService');
    await signup(
      { name, email, password: String(req.body.password || ''), honeypot: req.body.website },
      req.ip || req.socket?.remoteAddress
    );
    return res.redirect('/login?registered=1');
  } catch (err) {
    if (err.retryAfterSec) res.set('Retry-After', String(err.retryAfterSec));
    return res.status(err.status || 400).render('register', {
      title: 'Create Account',
      hideSidebar: true,
      error: sanitizeUserError(err, 'Could not create your account. Please try again.'),
      name,
      email,
    });
  }
});

router.get('/pending', (req, res) => {
  if (!req.isAuthenticated) return res.redirect('/login');
  if (!accessUtil.isPendingUser(req.user)) return res.redirect('/');
  return res.render('pending', {
    title: 'Waiting for approval',
    hideSidebar: true,
  });
});

router.post('/logout', (req, res) => {
  auth.clearSessionCookie(res, req);
  res.redirect('/login');
});

router.get('/forgot-password', (req, res) => {
  res.render('forgot-password', {
    title: 'Forgot password',
    hideSidebar: true,
    error: null,
    notice: null,
    email: '',
  });
});

router.post('/forgot-password', express.urlencoded({ extended: false }), async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  try {
    const { requestPasswordReset } = require('../utils/passwordReset');
    await requestPasswordReset(email, req);
  } catch (err) {
    logger.warn({ err: err.message }, 'forgot-password error');
  }
  res.render('forgot-password', {
    title: 'Forgot password',
    hideSidebar: true,
    error: null,
    notice: 'If that account exists, a reset link was sent.',
    email,
  });
});

router.get('/reset-password', (req, res) => {
  res.render('reset-password', {
    title: 'Reset password',
    hideSidebar: true,
    token: req.query.token || '',
    error: null,
    notice: null,
  });
});

router.post('/reset-password', express.urlencoded({ extended: false }), async (req, res) => {
  const { consumePasswordResetToken } = require('../utils/passwordReset');
  try {
    const user = await consumePasswordResetToken(req.body.token, req.body.password);
    auth.setSessionCookie(res, user, req);
    res.redirect('/');
  } catch (err) {
    res.status(400).render('reset-password', {
      title: 'Reset password',
      hideSidebar: true,
      token: req.query.token || '',
      error: sanitizeUserError(err, 'Password reset failed. The token may be invalid or expired.'),
      notice: null,
    });
  }
});

function adminUsersLocals(extra = {}) {
  return {
    title: 'User access',
    allMarketplaces: accessUtil.ALL_MARKETPLACES,
    marketplaceLabels: accessUtil.MARKETPLACE_LABELS,
    marketplaceDescriptions: accessUtil.MARKETPLACE_DESCRIPTIONS,
    allPanels: Object.keys(accessUtil.ALL_PANELS),
    panelLabels: accessUtil.PANEL_LABELS,
    panelGroups: accessUtil.PANEL_GROUPS,
    roleMeta: accessUtil.ROLE_META,
    roleDefaults: {
      admin: accessUtil.adminAccess(),
      member: accessUtil.memberAccess(),
      viewer: accessUtil.viewerAccess(),
    },
    fmtDate,
    ...extra,
  };
}

router.get('/admin/users', requirePageAuth, requireAdmin, async (req, res) => {
  const users = await auth.listUsers();
  let notice = null;
  if (req.query.created) notice = 'User account created.';
  if (req.query.saved) notice = 'User access updated.';
  if (req.query.deleted) notice = 'User account deleted.';
  res.render('admin-users', adminUsersLocals({
    users,
    notice,
    error: req.query.error ? sanitizeUserError(req.query.error) : null,
  }));
});

router.post('/admin/users', requirePageAuth, requireAdmin, express.urlencoded({ extended: false }), async (req, res) => {
  try {
    const name = String(req.body.name || '').trim();
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    const role = ['admin', 'member', 'viewer'].includes(req.body.role) ? req.body.role : 'member';
    if (!name || !email || password.length < 6) {
      throw new Error('Name, email, and password (6+ chars) are required');
    }
    if (await auth.findByEmail(email)) throw new Error('User already exists');
    try {
      await neonAuth.createNeonAuthUser({ name, email, password });
    } catch (err) {
      logger.warn({ err: err.message, email }, 'Neon Auth user create warning');
    }
    const access = parseAccessFromBody(req.body, role);
    await auth.createUser({ name, email, password, role, access });
    res.redirect('/admin/users?created=1');
  } catch (err) {
    const users = await auth.listUsers();
    res.status(400).render(
      'admin-users',
      adminUsersLocals({ users, notice: null, error: sanitizeUserError(err, 'Failed to create user account.') })
    );
  }
});

router.post('/admin/users/:id', requirePageAuth, requireAdmin, express.urlencoded({ extended: false }), async (req, res) => {
  try {
    const id = Number(req.params.id);
    const role = ['admin', 'member', 'viewer'].includes(req.body.role) ? req.body.role : 'member';
    const name = String(req.body.name || '').trim();
    if (!Number.isInteger(id) || id < 1 || !name) throw new Error('A valid user and name are required');
    if (id === req.user.id && role !== 'admin') {
      throw new Error('You cannot remove your own admin role while signed in');
    }
    const access = parseAccessFromBody(req.body, role);
    await auth.updateUserAccess(id, { role, access, name });
    if (req.body.password && String(req.body.password).length >= 6) {
      await auth.setPassword(id, req.body.password);
    }
    res.redirect('/admin/users?saved=1');
  } catch (err) {
    const users = await auth.listUsers();
    res.status(400).render(
      'admin-users',
      adminUsersLocals({ users, notice: null, error: sanitizeUserError(err, 'Failed to update user account.') })
    );
  }
});

router.post('/admin/users/:id/delete', requirePageAuth, requireAdmin, express.urlencoded({ extended: false }), async (req, res) => {
  const id = Number(req.params.id);
  if (req.user.id !== id) await auth.deleteUser(id);
  res.redirect('/admin/users?saved=1');
});

router.post('/admin/users/:id/approve', requirePageAuth, requireAdmin, express.urlencoded({ extended: false }), async (req, res) => {
  const id = Number(req.params.id);
  if (Number.isInteger(id) && id >= 1) {
    const target = await auth.findById(id).catch(() => null);
    if (target && accessUtil.isPendingUser(target)) {
      await auth.updateUserAccess(id, { role: 'member', access: accessUtil.memberAccess() });
    }
  }
  res.redirect('/admin/users?saved=1');
});

router.get('/desktop', requirePageAuth, requireAdmin, (_req, res) => {
  res.render('desktop', {
    title: 'Desktop Agent',
    hideSidebar: false,
  });
});

router.get('/admin/email-activity', requirePageAuth, async (req, res) => {
  const filters = {
    provider: ['resend', 'mailersend', 'mailgun'].includes(req.query.provider) ? req.query.provider : '',
    status: String(req.query.status || '').trim().slice(0, 40),
    search: String(req.query.search || '').trim().slice(0, 120),
    page: Math.max(1, Number(req.query.page) || 1),
  };
  const report = await emailActivity.getEmailActivityReport(filters);
  res.render('email-activity', {
    title: 'Email activity',
    report,
    filters,
    provider: emailActivity.providerConfiguration(),
    fmtDate,
    notice: req.query.synced
      ? `${Number(req.query.synced) || 0} MailerSend message${Number(req.query.synced) === 1 ? '' : 's'} refreshed.`
      : null,
    error: req.query.error ? String(req.query.error).slice(0, 500) : report.error || null,
  });
});

router.post(
  '/admin/email-activity/sync',
  requirePageAuth,
  express.urlencoded({ extended: false }),
  async (_req, res) => {
    try {
      const result = await emailActivity.syncRecentMailerSendMessages(10);
      const warning = result.failures.length
        ? `; ${result.failures.length} message detail${result.failures.length === 1 ? '' : 's'} could not be refreshed`
        : '';
      return res.redirect(
        `/admin/email-activity?synced=${result.synced}${warning ? `&error=${encodeURIComponent(warning.slice(2))}` : ''}`
      );
    } catch (err) {
      logger.warn({ err: err.message }, 'MailerSend activity sync failed');
      return res.redirect(`/admin/email-activity?error=${encodeURIComponent(err.message)}`);
    }
  }
);

/* —— Redirects (old bookmarks & downloads) —— */
router.get('/selling-prices', requirePageAuth, (_req, res) => res.redirect(302, '/prices/live'));
router.get('/download/desktop-worker', (_req, res) =>
  res.redirect(302, 'https://github.com/pawanshukla500/scraper-youthnic/releases/latest')
);
router.get('/download/desktop-worker/setup', (_req, res) =>
  res.redirect(
    302,
    'https://github.com/pawanshukla500/scraper-youthnic/releases/latest/download/Flipkart-Scraper-Worker-Setup.exe'
  )
);
router.get('/download/desktop-worker/zip', (_req, res) =>
  res.redirect(
    302,
    'https://github.com/pawanshukla500/scraper-youthnic/releases/latest/download/Flipkart-Scraper-Worker-Windows.zip'
  )
);

/* —— Overview —— */
router.get('/', requirePageAuth, async (req, res) => {
  await priceDb.ensureSchema();
  const [{ rows: offerJobs }, { rows: priceJobs }, { rows: offerStats }, { rows: priceStats }] =
    await Promise.all([
      db.query(
        `SELECT id, status, processed, total_offers, started_at, finished_at, error_message
         FROM scrape_jobs ORDER BY id DESC LIMIT 1`
      ),
      priceDb.query(
        `SELECT id, status, processed, total, ok_count, fail_count, started_at, finished_at, error_message
         FROM price_scrape_jobs WHERE scrape_date = CURRENT_DATE
         ORDER BY id DESC LIMIT 1`
      ),
      db.query(`
      SELECT
        (SELECT COUNT(*)::int FROM offers) AS offer_count,
        (SELECT COUNT(*)::int FROM offers WHERE status ILIKE 'ongoing') AS ongoing_count,
        (SELECT COUNT(*)::int FROM offer_listings WHERE scrape_date = CURRENT_DATE) AS listings_today
    `),
      priceDb.query(`
      SELECT
        (SELECT COUNT(*)::int FROM listing_selling_prices
          WHERE price_date = CURRENT_DATE AND selling_price IS NOT NULL) AS priced_today,
        (SELECT COUNT(*)::int FROM unique_listings) AS unique_listings
    `),
    ]);

  const stats = [{ ...offerStats[0], ...priceStats[0] }];
  const unique = stats[0].unique_listings || 0;
  const priced = stats[0].priced_today || 0;

  // Query offer status breakdown for Donut Chart
  let offerStatus = [];
  try {
    const { rows: statusRows } = await db.query(`
      SELECT LOWER(COALESCE(status, 'other')) AS status, COUNT(*)::int AS count
      FROM offers
      GROUP BY 1
      ORDER BY count DESC
    `);
    offerStatus = statusRows;
  } catch (err) {
    logger.warn({ err: err.message }, 'Failed to query offer status breakdown');
  }

  // Query 7-day velocity history for Area Line Chart
  let sevenDayHistory = [];
  try {
    const { rows: daysRows } = await db.query(`
      SELECT TO_CHAR(d::date, 'DD Mon') AS label, TO_CHAR(d::date, 'YYYY-MM-DD') AS day_str
      FROM generate_series(CURRENT_DATE - INTERVAL '6 days', CURRENT_DATE, '1 day') d
      ORDER BY d::date ASC
    `);

    const { rows: listingsRows } = await db.query(`
      SELECT TO_CHAR(scrape_date, 'YYYY-MM-DD') AS day_str, COUNT(*)::int AS count
      FROM offer_listings
      WHERE scrape_date >= CURRENT_DATE - INTERVAL '6 days'
      GROUP BY 1
    `);
    const listingsMap = new Map(listingsRows.map((r) => [r.day_str, r.count]));

    let pricesMap = new Map();
    try {
      const { rows: priceRows } = await priceDb.query(`
        SELECT TO_CHAR(price_date, 'YYYY-MM-DD') AS day_str, COUNT(*)::int AS count
        FROM listing_selling_prices
        WHERE price_date >= CURRENT_DATE - INTERVAL '6 days' AND selling_price IS NOT NULL
        GROUP BY 1
      `);
      pricesMap = new Map(priceRows.map((r) => [r.day_str, r.count]));
    } catch (pe) {
      logger.warn({ err: pe.message }, 'priceDb 7-day velocity query error');
    }

    sevenDayHistory = daysRows.map((d) => ({
      label: d.label,
      date: d.day_str,
      listings: listingsMap.get(d.day_str) || 0,
      prices: pricesMap.get(d.day_str) || 0,
    }));
  } catch (err) {
    logger.warn({ err: err.message }, 'Failed to query 7-day velocity');
  }

  // Worker status strip: latest job per family (each source optional).
  const workerStatus = [];
  const toState = (status) => {
    const v = String(status || '').toLowerCase();
    if (v === 'running') return 'running';
    if (v === 'queued' || v === 'pending') return 'scheduled';
    if (v === 'awaiting_otp' || v === 'cancelling') return 'paused';
    if (v === 'failed' || v === 'cancelled') return 'failed';
    if (v === 'success' || v === 'partial') return 'idle';
    return 'offline';
  };
  const fmtTs = (d) => {
    try {
      return d ? new Date(d).toISOString().slice(0, 16).replace('T', ' ') : null;
    } catch (_) {
      return null;
    }
  };
  const fmtDur = (a, b) => {
    try {
      if (!a || !b) return null;
      const sec = Math.max(0, Math.round((new Date(b) - new Date(a)) / 1000));
      if (sec < 60) return `${sec}s`;
      const m = Math.floor(sec / 60);
      return m < 60 ? `${m}m ${sec % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
    } catch (_) {
      return null;
    }
  };
  const pushWorker = (name, job) => {
    const state = job ? toState(job.status) : 'offline';
    workerStatus.push({
      name,
      state,
      detail: job
        ? `#${job.id} ${job.status}${job.error_message ? ' - ' + String(job.error_message).slice(0, 90) : ''}`
        : 'No jobs recorded',
      lastRun: job ? fmtTs(job.started_at) : null,
      duration: job ? fmtDur(job.started_at, job.finished_at) : null,
    });
  };
  pushWorker('Offers', offerJobs[0]);
  pushWorker('Prices', priceJobs[0]);
  try {
    const rows = await recallJobManager.recentJobs(1);
    pushWorker('FBF Recall', rows[0]);
  } catch (err) {
    logger.warn({ err: err.message }, 'recall latest job lookup failed');
    pushWorker('FBF Recall', null);
  }
  try {
    const { rows } = await db.query(
      'SELECT id, status, started_at, finished_at, error_message FROM active_listing_jobs ORDER BY id DESC LIMIT 1'
    );
    pushWorker('Active Listings', rows[0]);
  } catch (err) {
    logger.warn({ err: err.message }, 'active listings latest job lookup failed');
    pushWorker('Active Listings', null);
  }
  try {
    const rows = await myntraJobManager.recentJobs(1);
    pushWorker('Myntra', rows[0]);
  } catch (err) {
    logger.warn({ err: err.message }, 'myntra latest job lookup failed');
    pushWorker('Myntra', null);
  }
  try {
    const rows = await reviewsJobManager.listRecentJobs({ limit: 1 });
    pushWorker('Reviews', rows[0]);
  } catch (err) {
    logger.warn({ err: err.message }, 'reviews latest job lookup failed');
    pushWorker('Reviews', null);
  }
  try {
    const rows = await amazonAsinJobManager.listRecentJobs({ limit: 1 });
    pushWorker('Amazon', rows[0]);
  } catch (err) {
    logger.warn({ err: err.message }, 'amazon latest job lookup failed');
    pushWorker('Amazon', null);
  }

  res.render('overview', {
    title: 'Dashboard',
    workerStatus,
    stats: {
      ...stats[0],
      price_pending: Math.max(0, unique - priced),
    },
    offerJob: offerJobs[0] || null,
    priceJob: priceJobs[0] || null,
    chartData: {
      offerStatus,
      sevenDayHistory,
    },
  });
});

/* —— Offers: live scrape (former dashboard) —— */
router.get('/offers/live', requirePageAuth, async (req, res) => {
  const { rows: jobs } = await db.query(
    `SELECT id, status, started_at, finished_at, scrape_date, total_offers, processed, error_message, triggered_by
     FROM scrape_jobs ORDER BY id DESC LIMIT 25`
  );

  const active = jobs.find((j) =>
    ['queued', 'running', 'awaiting_otp', 'awaiting_captcha', 'cancelling'].includes(j.status)
  );

  const { rows: stats } = await db.query(`
    SELECT
      (SELECT COUNT(*)::int FROM offers) AS offer_count,
      (SELECT COUNT(*)::int FROM offers WHERE status ILIKE 'ongoing') AS ongoing_count,
      (SELECT COUNT(*)::int FROM offer_listings WHERE scrape_date = CURRENT_DATE) AS listings_today,
      (SELECT COUNT(DISTINCT sku)::int FROM sku_eligibility_daily WHERE scrape_date = CURRENT_DATE) AS skus_today,
      (SELECT COUNT(*)::int FROM listing_first_seen WHERE first_seen_on = CURRENT_DATE) AS new_listings_today,
      (SELECT COALESCE(SUM(discount_pct),0)::numeric FROM offers WHERE status ILIKE 'ongoing') AS sum_discount_pct
  `);

  const { rows: byDiscount } = await db.query(`
    SELECT COALESCE(discount_text, '(none)') AS discount_text,
           COUNT(*)::int AS offers,
           COUNT(*) FILTER (WHERE status ILIKE 'ongoing')::int AS ongoing
    FROM offers
    GROUP BY 1
    ORDER BY offers DESC
    LIMIT 15
  `);

  const { getSessionStatus } = require('../utils/sellerSession');
  const sellerSession = await getSessionStatus().catch(() => null);

  res.render('dashboard', {
    title: 'Offer Scraping',
    jobs,
    activeJob: active || null,
    stats: stats[0],
    byDiscount,
    headless: config.scraperHeadless,
    isAdmin: req.user?.role === 'admin',
    sellerSession,
  });
});

router.get('/offers', requirePageAuth, async (req, res) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = 40;
  const offset = (page - 1) * limit;
  const q = (req.query.q || '').trim();
  const status = (req.query.status || '').trim();
  const type = (req.query.type || '').trim();

  const where = [];
  const params = [];
  if (q) {
    params.push(`%${q}%`);
    where.push(`(offer_id ILIKE $${params.length} OR title ILIKE $${params.length} OR discount_text ILIKE $${params.length})`);
  }
  if (status) {
    params.push(status);
    where.push(`status ILIKE $${params.length}`);
  }
  if (type) {
    params.push(`%${type}%`);
    where.push(`offer_type ILIKE $${params.length}`);
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const countRes = await db.query(`SELECT COUNT(*)::int AS n FROM offers ${whereSql}`, params);
  const total = countRes.rows[0].n;
  const pages = Math.max(1, Math.ceil(total / limit));

  params.push(limit, offset);
  const { rows: offers } = await db.query(
    `SELECT o.*,
            (SELECT COUNT(*)::int FROM offer_listings ol
             WHERE ol.offer_id = o.offer_id AND ol.scrape_date = CURRENT_DATE) AS listings_today
     FROM offers o ${whereSql}
     ORDER BY o.last_scraped_at DESC NULLS LAST
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );

  const { rows: statusOpts } = await db.query(
    `SELECT DISTINCT status FROM offers WHERE status IS NOT NULL ORDER BY 1`
  );
  const { rows: typeOpts } = await db.query(
    `SELECT DISTINCT offer_type FROM offers WHERE offer_type IS NOT NULL ORDER BY 1`
  );

  res.render('offers', {
    title: 'Offer Reports',
    offers,
    page,
    pages,
    total,
    q,
    status,
    type,
    statusOpts: statusOpts.map((r) => r.status),
    typeOpts: typeOpts.map((r) => r.offer_type),
    fmtDate,
  });
});

router.get('/offers/:id', requirePageAuth, async (req, res) => {
  const offerId = req.params.id;
  const scrapeDate = (req.query.date || '').trim() || null;
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = 100;
  const offset = (page - 1) * limit;

  const { rows } = await db.query(`SELECT * FROM offers WHERE offer_id = $1`, [offerId]);
  if (!rows[0]) {
    return res.status(404).send('Offer not found');
  }

  const dateParams = [offerId];
  let dateFilter = '';
  if (scrapeDate) {
    dateParams.push(scrapeDate);
    dateFilter = `AND scrape_date = $2`;
  } else {
    dateFilter = `AND scrape_date = (SELECT MAX(scrape_date) FROM offer_listings WHERE offer_id = $1)`;
  }

  const countRes = await db.query(
    `SELECT COUNT(*)::int AS n FROM offer_listings WHERE offer_id = $1 ${dateFilter}`,
    dateParams
  );
  const total = countRes.rows[0].n;
  const pages = Math.max(1, Math.ceil(total / limit));

  const listParams = [...dateParams, limit, offset];
  const { rows: listingRows } = await db.query(
    `SELECT * FROM offer_listings
     WHERE offer_id = $1 ${dateFilter}
     ORDER BY sku NULLS LAST, id
     LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
    listParams
  );
  const listings = await attachDaySellingPrices(listingRows);

  const { rows: dates } = await db.query(
    `SELECT DISTINCT scrape_date FROM offer_listings WHERE offer_id = $1 ORDER BY 1 DESC`,
    [offerId]
  );

  res.render('offer-detail', {
    title: rows[0].title || offerId,
    offer: rows[0],
    listings,
    page,
    pages,
    total,
    scrapeDate: scrapeDate || (dates[0] && dates[0].scrape_date) || null,
    dates: dates.map((d) => d.scrape_date),
    fmtDate,
  });
});

router.get('/analysis', requirePageAuth, async (req, res) => {
  const sku = (req.query.sku || '').trim();
  const date = (req.query.date || '').trim();
  const offerId = (req.query.offer_id || '').trim();

  const { rows: summary } = await db.query(`
    SELECT
      (SELECT COUNT(*)::int FROM offers WHERE status ILIKE 'ongoing') AS ongoing_offers,
      (SELECT COUNT(DISTINCT sku)::int FROM sku_eligibility_daily WHERE scrape_date = CURRENT_DATE) AS skus_today,
      (SELECT COUNT(*)::int FROM sku_eligibility_daily WHERE scrape_date = CURRENT_DATE) AS eligibility_rows_today,
      (SELECT COUNT(*)::int FROM offers WHERE end_date IS NOT NULL AND end_date <= now() + interval '14 days' AND end_date >= now()) AS ending_soon,
      (SELECT COUNT(*)::int FROM listing_first_seen WHERE first_seen_on = CURRENT_DATE) AS new_listings_today
  `);

  const { rows: endingSoon } = await db.query(`
    SELECT offer_id, title, status, discount_text, end_date,
           (end_date::date - CURRENT_DATE) AS days_left
    FROM offers
    WHERE end_date IS NOT NULL AND end_date >= now() AND end_date <= now() + interval '14 days'
    ORDER BY end_date ASC
    LIMIT 20
  `);

  const { rows: dailyTrend } = await db.query(`
    SELECT scrape_date,
           COUNT(DISTINCT offer_id)::int AS offers,
           COUNT(DISTINCT sku)::int AS skus,
           COUNT(*)::int AS rows
    FROM sku_eligibility_daily
    GROUP BY scrape_date
    ORDER BY scrape_date DESC
    LIMIT 30
  `);

  const { rows: newToday } = await db.query(`
    SELECT fs.offer_id, fs.listing_id, fs.fsn, fs.sku, fs.first_seen_on,
           o.title AS offer_title, o.discount_text
    FROM listing_first_seen fs
    LEFT JOIN offers o ON o.offer_id = fs.offer_id
    WHERE fs.first_seen_on = CURRENT_DATE
    ORDER BY fs.offer_id, fs.sku
    LIMIT 200
  `);

  let skuHistory = [];
  if (sku) {
    const { rows } = await db.query(
      `SELECT scrape_date, offer_id, offer_title, offer_status, discount_text,
              offer_start, offer_end, selling_price, mrp, listing_id, fsn
       FROM sku_eligibility_daily
       WHERE sku ILIKE $1
       ORDER BY scrape_date DESC, offer_id
       LIMIT 500`,
      [`%${sku}%`]
    );
    skuHistory = await attachDaySellingPrices(rows);
  }

  let dayReport = [];
  if (date) {
    const params = [date];
    let extra = '';
    if (offerId) {
      params.push(offerId);
      extra = `AND offer_id = $2`;
    }
    const { rows } = await db.query(
      `SELECT sku, fsn, listing_id, offer_id, offer_title, offer_status, discount_text,
              selling_price, mrp, benchmark_price, downloaded_at, scrape_date
       FROM sku_eligibility_daily
       WHERE scrape_date = $1 ${extra}
       ORDER BY offer_id, sku
       LIMIT 2000`,
      params
    );
    dayReport = await attachDaySellingPrices(rows);
  }

  res.render('analysis', {
    title: 'Analysis',
    summary: summary[0],
    endingSoon,
    dailyTrend,
    newToday,
    sku,
    date,
    offerId,
    skuHistory,
    dayReport,
    fmtDate,
  });
});

router.get('/listings', requirePageAuth, async (req, res) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = 50;
  const offset = (page - 1) * limit;
  const q = (req.query.q || '').trim();
  const date = (req.query.date || '').trim() || null;
  const offerId = (req.query.offer_id || '').trim();
  const newOnly = req.query.new_only === '1';

  const where = [];
  const params = [];
  if (date) {
    params.push(date);
    where.push(`ol.scrape_date = $${params.length}`);
  } else {
    where.push(`ol.scrape_date = CURRENT_DATE`);
  }
  if (q) {
    params.push(`%${q}%`);
    where.push(`(ol.sku ILIKE $${params.length} OR ol.fsn ILIKE $${params.length} OR ol.listing_id ILIKE $${params.length})`);
  }
  if (offerId) {
    params.push(offerId);
    where.push(`ol.offer_id = $${params.length}`);
  }
  if (newOnly) {
    where.push(`fs.first_seen_on = ol.scrape_date`);
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const countRes = await db.query(
    `SELECT COUNT(*)::int AS n
     FROM offer_listings ol
     LEFT JOIN listing_first_seen fs
       ON fs.offer_id = ol.offer_id AND fs.listing_id = ol.listing_id
     ${whereSql}`,
    params
  );
  const total = countRes.rows[0].n;
  const pages = Math.max(1, Math.ceil(total / limit));

  params.push(limit, offset);
  const { rows: listingRows } = await db.query(
    `SELECT ol.*, o.title AS offer_title, o.status AS offer_status, o.discount_text,
            CASE WHEN fs.first_seen_on = ol.scrape_date THEN TRUE ELSE FALSE END AS is_new
     FROM offer_listings ol
     LEFT JOIN offers o ON o.offer_id = ol.offer_id
     LEFT JOIN listing_first_seen fs
       ON fs.offer_id = ol.offer_id AND fs.listing_id = ol.listing_id
     ${whereSql}
     ORDER BY ol.downloaded_at DESC NULLS LAST, ol.id DESC
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  const listings = await attachDaySellingPrices(listingRows);

  res.render('listings', {
    title: 'Listings report',
    listings,
    page,
    pages,
    total,
    q,
    date: date || '',
    offerId,
    newOnly,
    fmtDate,
  });
});

router.get('/prices/live', requirePageAuth, async (req, res) => {
  await priceDb.ensureSchema();
  const today = new Date().toISOString().slice(0, 10);
  const [unique, priced, days, jobs, active] = await Promise.all([
    priceDb.query('SELECT COUNT(*)::int AS n FROM unique_listings'),
    priceDb.query(
      `SELECT COUNT(*)::int AS n FROM listing_selling_prices
       WHERE price_date = CURRENT_DATE AND selling_price IS NOT NULL`
    ),
    priceDb.query('SELECT COUNT(DISTINCT price_date)::int AS n FROM listing_selling_prices'),
    priceJobManager.recentJobs(12),
    priceJobManager.hasActiveJob(),
  ]);

  let activePriceJob = null;
  if (active) {
    activePriceJob = await priceJobManager.getJob(active.id);
  }

  const pending = Math.max(0, (unique.rows[0].n || 0) - (priced.rows[0].n || 0));

  const sampleHeader = new Date()
    .toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })
    .replace(/ /g, '-');

  res.render('selling-prices', {
    title: 'Price Scraping',
    stats: {
      unique: unique.rows[0].n,
      priced_today: priced.rows[0].n,
      pending_today: pending,
      price_days: days.rows[0].n,
    },
    jobs,
    activePriceJob,
    fromDefault: today,
    toDefault: today,
    sampleHeader,
    fmtDate,
    priceLoginPhone: await settings.getPriceLoginPhone().catch(() => ''),
  });
});

router.get('/recalls/live', requirePageAuth, async (req, res) => {
  await db.ensureSchema();
  const [jobs, active, statsRes, candidatesRes, detailsRes] = await Promise.all([
    recallJobManager.recentJobs(12),
    recallJobManager.hasActiveJob(),
    db.query(`
      SELECT
        (SELECT COUNT(*)::int FROM flipkart_recall_candidates) AS total_candidates,
        (SELECT COUNT(*)::int FROM flipkart_recall_candidates WHERE sheet_appended_at IS NOT NULL) AS appended_recalls,
        (SELECT COUNT(*)::int FROM flipkart_recall_detail_rows) AS detail_rows,
        (SELECT COUNT(*)::int FROM flipkart_recall_candidates WHERE updated_at::date = CURRENT_DATE) AS seen_today
    `),
    db.query(
      `SELECT recall_id, recall_search_id, warehouse_id, current_status, action_date,
              detail_rows, appended_rows, sheet_appended_at, skip_reason, error_message, updated_at
       FROM flipkart_recall_candidates
       ORDER BY updated_at DESC
       LIMIT 30`
    ),
    db.query(
      `SELECT recall_id, warehouse_id, product_name, fsn, listing_id, sku_id,
              requested_quantity, dispatched_quantity, delivered_quantity, order_id, return_id, appended_at, updated_at
       FROM flipkart_recall_detail_rows
       ORDER BY updated_at DESC
       LIMIT 30`
    ),
  ]);

  let activeRecallJob = null;
  if (active) activeRecallJob = await recallJobManager.getJob(active.id);

  const { getSessionStatus } = require('../utils/sellerSession');
  const sellerSession = await getSessionStatus().catch(() => null);

  const sheetsConfig = googleSheets.getConfig();
  res.render('recalls-live', {
    title: 'Recall Files',
    jobs,
    activeRecallJob,
    sellerSession,
    stats: statsRes.rows[0] || {},
    candidates: candidatesRes.rows,
    details: detailsRes.rows,
    fmtDate,
    isAdmin: req.user?.role === 'admin',
    sheet: {
      enabled: googleSheets.enabled(),
      spreadsheetId: sheetsConfig.spreadsheetId,
      sheetName: sheetsConfig.sheetName,
      clientEmail: sheetsConfig.clientEmail || '',
      credentialIssue: sheetsConfig.credentialIssue || '',
      cronExpr: process.env.RECALL_CRON_EXPR || '0 23 * * *',
      tz: process.env.DAILY_CRON_TZ || 'Asia/Kolkata',
      statuses: config.recallStatusFilter,
    },
  });
});

router.get('/recalls', requirePageAuth, (_req, res) => res.redirect(302, '/recalls/live'));

router.get('/listings/active', requirePageAuth, async (req, res) => {
  await db.ensureSchema();
  const tab = (req.query.tab || 'daily').trim().toLowerCase();
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = 50;
  const offset = (page - 1) * limit;
  const q = (req.query.q || '').trim();

  const [active, recentJobsRes, monthsRes] = await Promise.all([
    activeListingsJobManager.hasActiveJob(),
    db.query('SELECT * FROM active_listing_jobs ORDER BY id DESC LIMIT 6'),
    db.query(`
      SELECT DISTINCT to_char(metric_date, 'YYYY-MM') AS ym, to_char(metric_date, 'Mon-YYYY') AS label
      FROM active_listing_daily_metrics
      ORDER BY ym DESC
    `),
  ]);

  let activeJob = null;
  if (active) {
    const jobRes = await db.query('SELECT * FROM active_listing_jobs WHERE id = $1', [active.id]);
    activeJob = jobRes.rows[0] || active;
  }

  const availableMonths = monthsRes.rows || [];

  if (tab === 'monthly') {
    const selectedMonth = (req.query.month || availableMonths[0]?.ym || new Date().toISOString().slice(0, 7)).trim();
    const compareMonth = (req.query.compare_month || '').trim();

    const [statsRes, monthlyStatsRes] = await Promise.all([
      db.query(`
        SELECT
          (SELECT COUNT(*)::int FROM active_listing_catalog) AS total_catalog,
          (SELECT COUNT(DISTINCT metric_date)::int FROM active_listing_daily_metrics) AS days_tracked
      `),
      db.query(`
        SELECT 
          COUNT(DISTINCT c.sku)::int AS total_skus,
          (SELECT COUNT(*)::int FROM active_listing_catalog WHERE to_char(first_seen_on, 'YYYY-MM') = $1) AS new_skus,
          ROUND(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY m.bank_settlement)::numeric, 2) AS catalog_median_settlement,
          ROUND(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY m.selling_price)::numeric, 2) AS catalog_median_price,
          COUNT(DISTINCT m.metric_date)::int AS days_tracked
        FROM active_listing_daily_metrics m
        JOIN active_listing_catalog c ON c.listing_id = m.listing_id
        WHERE to_char(m.metric_date, 'YYYY-MM') = $1
      `, [selectedMonth]),
    ]);

    const statsRow = statsRes.rows[0] || {};
    const mStats = monthlyStatsRes.rows[0] || {};

    let total = 0;
    let pages = 1;
    let listings = [];

    if (compareMonth) {
      const compParams = [selectedMonth, compareMonth];
      let qWhereComp = '';
      if (q) {
        compParams.push(`%${q}%`);
        qWhereComp = `WHERE (c.listing_id ILIKE $3 OR c.fsn ILIKE $3 OR c.sku ILIKE $3 OR c.product_title ILIKE $3)`;
      }

      const countRes = await db.query(`
        WITH m1 AS (
          SELECT listing_id FROM active_listing_daily_metrics WHERE to_char(metric_date, 'YYYY-MM') = $1 GROUP BY listing_id
        )
        SELECT COUNT(*)::int AS n FROM active_listing_catalog c
        JOIN m1 ON c.listing_id = m1.listing_id
        ${qWhereComp}
      `, q ? [selectedMonth, compareMonth, `%${q}%`] : [selectedMonth, compareMonth]);
      total = countRes.rows[0]?.n || 0;
      pages = Math.max(1, Math.ceil(total / limit));

      const listRes = await db.query(`
        WITH m1 AS (
          SELECT listing_id,
                 COUNT(DISTINCT metric_date)::int AS days_tracked_1,
                 ROUND(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY bank_settlement)::numeric, 2) AS med_settlement_1,
                 ROUND(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY selling_price)::numeric, 2) AS med_price_1,
                 MIN(bank_settlement) AS min_settlement_1,
                 MAX(bank_settlement) AS max_settlement_1,
                 MIN(selling_price) AS min_price_1,
                 MAX(selling_price) AS max_price_1
          FROM active_listing_daily_metrics
          WHERE to_char(metric_date, 'YYYY-MM') = $1
          GROUP BY listing_id
        ),
        m2 AS (
          SELECT listing_id,
                 COUNT(DISTINCT metric_date)::int AS days_tracked_2,
                 ROUND(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY bank_settlement)::numeric, 2) AS med_settlement_2,
                 ROUND(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY selling_price)::numeric, 2) AS med_price_2,
                 MIN(bank_settlement) AS min_settlement_2,
                 MAX(bank_settlement) AS max_settlement_2,
                 MIN(selling_price) AS min_price_2,
                 MAX(selling_price) AS max_price_2
          FROM active_listing_daily_metrics
          WHERE to_char(metric_date, 'YYYY-MM') = $2
          GROUP BY listing_id
        )
        SELECT c.sku, c.fsn, c.listing_id, c.product_title, c.sub_category, c.mrp, c.first_seen_on,
               to_char(c.first_seen_on, 'YYYY-MM') = $1 AS is_new_this_month,
               m1.days_tracked_1 AS days_tracked,
               m1.med_settlement_1 AS median_settlement,
               m1.min_settlement_1 AS min_settlement,
               m1.max_settlement_1 AS max_settlement,
               m1.med_price_1 AS median_selling_price,
               m1.min_price_1 AS min_selling_price,
               m1.max_price_1 AS max_selling_price,
               m2.med_settlement_2 AS comp_median_settlement,
               m2.med_price_2 AS comp_median_price,
               (m1.med_settlement_1 - m2.med_settlement_2) AS settlement_diff,
               (m1.med_price_1 - m2.med_price_2) AS price_diff
        FROM active_listing_catalog c
        JOIN m1 ON c.listing_id = m1.listing_id
        LEFT JOIN m2 ON c.listing_id = m2.listing_id
        ${qWhereComp}
        ORDER BY c.sku ASC
        LIMIT $${compParams.length + 1} OFFSET $${compParams.length + 2}
      `, [...compParams, limit, offset]);
      listings = listRes.rows;
    } else {
      const where = ["to_char(m.metric_date, 'YYYY-MM') = $1"];
      const params = [selectedMonth];
      if (q) {
        params.push(`%${q}%`);
        where.push(`(c.listing_id ILIKE $${params.length} OR c.fsn ILIKE $${params.length} OR c.sku ILIKE $${params.length} OR c.product_title ILIKE $${params.length})`);
      }

      const countRes = await db.query(
        `SELECT COUNT(DISTINCT c.sku)::int AS n
         FROM active_listing_daily_metrics m
         JOIN active_listing_catalog c ON c.listing_id = m.listing_id
         WHERE ${where.join(' AND ')}`,
        params
      );
      total = countRes.rows[0]?.n || 0;
      pages = Math.max(1, Math.ceil(total / limit));

      const listParams = [...params, limit, offset];
      const listRes = await db.query(`
        SELECT 
          c.sku,
          c.fsn,
          c.listing_id,
          c.product_title,
          c.sub_category,
          c.mrp,
          c.first_seen_on,
          to_char(c.first_seen_on, 'YYYY-MM') = $1 AS is_new_this_month,
          COUNT(DISTINCT m.metric_date)::int AS days_tracked,
          ROUND(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY m.bank_settlement)::numeric, 2) AS median_settlement,
          MIN(m.bank_settlement) AS min_settlement,
          MAX(m.bank_settlement) AS max_settlement,
          ROUND(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY m.selling_price)::numeric, 2) AS median_selling_price,
          MIN(m.selling_price) AS min_selling_price,
          MAX(m.selling_price) AS max_selling_price
        FROM active_listing_daily_metrics m
        JOIN active_listing_catalog c ON c.listing_id = m.listing_id
        WHERE ${where.join(' AND ')}
        GROUP BY c.sku, c.fsn, c.listing_id, c.product_title, c.sub_category, c.mrp, c.first_seen_on
        ORDER BY c.sku ASC
        LIMIT $${listParams.length - 1} OFFSET $${listParams.length}
      `, listParams);
      listings = listRes.rows;
    }

    return res.render('active-listings', {
      title: 'Active Listings - Monthly Median Analysis',
      tab: 'monthly',
      activeJob,
      recentJobs: recentJobsRes.rows || [],
      availableMonths,
      selectedMonth,
      compareMonth,
      monthlyStats: {
        totalSkus: mStats.total_skus || 0,
        newSkus: mStats.new_skus || 0,
        catalogMedianSettlement: mStats.catalog_median_settlement != null ? Number(mStats.catalog_median_settlement).toFixed(2) : '—',
        catalogMedianPrice: mStats.catalog_median_price != null ? Number(mStats.catalog_median_price).toFixed(2) : '—',
        daysTracked: mStats.days_tracked || 0,
      },
      stats: {
        totalCatalog: statsRow.total_catalog || 0,
        daysTracked: statsRow.days_tracked || 0,
        trackedInRange: 0,
        newDiscovered: mStats.new_skus || 0,
        inStock: 0,
        outOfStock: 0,
      },
      listings,
      total,
      page,
      pages,
      q,
      fromDate: '',
      toDate: '',
      date: '',
      stockStatus: '',
      newOnly: false,
    });
  }

  // DEFAULT: Daily Tab
  let fromDate = (req.query.from || req.query.from_date || '').trim();
  let toDate = (req.query.to || req.query.to_date || '').trim();
  const singleDate = (req.query.date || '').trim();

  if (!fromDate && !toDate && singleDate) {
    fromDate = singleDate;
    toDate = singleDate;
  }

  if (!fromDate || !toDate) {
    const latestDateRes = await db.query(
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

  const stockStatus = (req.query.stock_status || '').trim();
  const newOnly = req.query.new_only === '1' || req.query.new_only === 'true';

  const statsRes = await db.query(`
    SELECT
      (SELECT COUNT(*)::int FROM active_listing_catalog) AS total_catalog,
      (SELECT COUNT(*)::int FROM active_listing_daily_metrics WHERE metric_date BETWEEN $1::date AND $2::date) AS tracked_in_range,
      (SELECT COUNT(*)::int FROM active_listing_catalog WHERE first_seen_on BETWEEN $1::date AND $2::date) AS new_discovered,
      (SELECT COUNT(*)::int FROM active_listing_daily_metrics WHERE metric_date BETWEEN $1::date AND $2::date AND COALESCE(system_stock, 0) > 0) AS in_stock_in_range,
      (SELECT COUNT(*)::int FROM active_listing_daily_metrics WHERE metric_date BETWEEN $1::date AND $2::date AND COALESCE(system_stock, 0) <= 0) AS out_of_stock_in_range,
      (SELECT COUNT(DISTINCT metric_date)::int FROM active_listing_daily_metrics) AS days_tracked
  `, [fromDate, toDate]);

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

  const whereSql = `WHERE ${where.join(' AND ')}`;

  const view = (req.query.view || 'matrix').trim().toLowerCase();

  const datesRes = await db.query(
    `SELECT DISTINCT metric_date::text AS d
     FROM active_listing_daily_metrics
     WHERE metric_date BETWEEN $1::date AND $2::date
     ORDER BY d ASC`,
    [fromDate, toDate]
  );
  const dates = datesRes.rows.map((r) => r.d);

  let total = 0;
  let pages = 1;
  let listings = [];

  if (view === 'flat') {
    const countRes = await db.query(
      `SELECT COUNT(*)::int AS n
       FROM active_listing_catalog c
       JOIN active_listing_daily_metrics m ON c.listing_id = m.listing_id
       ${whereSql}`,
      params
    );
    total = countRes.rows[0]?.n || 0;
    pages = Math.max(1, Math.ceil(total / limit));

    const listParams = [...params, limit, offset];
    const listRes = await db.query(
      `SELECT c.listing_id, c.fsn, c.sku, c.product_title, c.sub_category, c.first_seen_on,
              m.metric_date::text AS metric_date, m.system_stock, m.your_stock, m.selling_price, m.bank_settlement,
              m.listing_status, m.mrp, m.benchmark_price,
              CASE WHEN c.first_seen_on = m.metric_date THEN TRUE ELSE FALSE END AS is_new
       FROM active_listing_catalog c
       JOIN active_listing_daily_metrics m ON c.listing_id = m.listing_id
       ${whereSql}
       ORDER BY m.metric_date DESC, m.system_stock DESC NULLS LAST, c.listing_id ASC
       LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
      listParams
    );
    listings = listRes.rows;
  } else {
    // Default: matrix date comparison view
    const countRes = await db.query(
      `SELECT COUNT(DISTINCT c.listing_id)::int AS n
       FROM active_listing_catalog c
       JOIN active_listing_daily_metrics m ON c.listing_id = m.listing_id
       ${whereSql}`,
      params
    );
    total = countRes.rows[0]?.n || 0;
    pages = Math.max(1, Math.ceil(total / limit));

    const listParams = [...params, limit, offset];
    const listRes = await db.query(
      `WITH paginated_listings AS (
         SELECT DISTINCT c.listing_id, c.sku, c.fsn, c.product_title, c.sub_category, c.mrp, c.first_seen_on
         FROM active_listing_catalog c
         JOIN active_listing_daily_metrics m ON c.listing_id = m.listing_id
         ${whereSql}
         ORDER BY c.sku ASC
         LIMIT $${listParams.length - 1} OFFSET $${listParams.length}
       )
       SELECT p.*,
              m.metric_date::text AS metric_date,
              m.selling_price,
              m.bank_settlement,
              m.system_stock,
              m.listing_status
       FROM paginated_listings p
       JOIN active_listing_daily_metrics m ON p.listing_id = m.listing_id AND m.metric_date BETWEEN $1::date AND $2::date
       ORDER BY p.sku ASC, m.metric_date ASC`,
      listParams
    );

    const listingsMap = new Map();
    for (const r of listRes.rows) {
      let item = listingsMap.get(r.listing_id);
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
        listingsMap.set(r.listing_id, item);
      }
      item.dates[r.metric_date] = {
        selling_price: r.selling_price != null ? Number(r.selling_price) : null,
        bank_settlement: r.bank_settlement != null ? Number(r.bank_settlement) : null,
        system_stock: r.system_stock != null ? Number(r.system_stock) : null,
        listing_status: r.listing_status || 'ACTIVE',
      };
    }
    listings = Array.from(listingsMap.values());
  }

  const statsRow = statsRes.rows[0] || {};
  res.render('active-listings', {
    title: 'Active Listings',
    tab: 'daily',
    view,
    activeJob,
    recentJobs: recentJobsRes.rows || [],
    availableMonths,
    selectedMonth: '',
    compareMonth: '',
    monthlyStats: {},
    stats: {
      totalCatalog: statsRow.total_catalog || 0,
      trackedInRange: statsRow.tracked_in_range || 0,
      newDiscovered: statsRow.new_discovered || 0,
      inStock: statsRow.in_stock_in_range || 0,
      outOfStock: statsRow.out_of_stock_in_range || 0,
      daysTracked: statsRow.days_tracked || 0,
    },
    dates: dates.length ? dates : [fromDate],
    listings,
    total,
    page,
    pages,
    fromDate,
    toDate,
    date: fromDate === toDate ? fromDate : '',
    q,
    stockStatus,
    newOnly,
  });
});

router.get('/prices', requirePageAuth, async (req, res) => {
  await priceDb.ensureSchema();
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = 50;
  const offset = (page - 1) * limit;
  const date = (req.query.date || '').trim() || new Date().toISOString().slice(0, 10);
  const status = (req.query.status || '').trim();
  const q = (req.query.q || '').trim();

  const where = ['p.price_date = $1'];
  const params = [date];
  if (status) {
    params.push(status);
    where.push(`p.status = $${params.length}`);
  }
  if (q) {
    params.push(`%${q}%`);
    where.push(
      `(p.listing_id ILIKE $${params.length} OR u.fsn ILIKE $${params.length} OR u.sku ILIKE $${params.length})`
    );
  }
  const whereSql = `WHERE ${where.join(' AND ')}`;

  const countRes = await priceDb.query(
    `SELECT COUNT(*)::int AS n
     FROM listing_selling_prices p
     JOIN unique_listings u ON u.listing_id = p.listing_id
     ${whereSql}`,
    params
  );
  const total = countRes.rows[0].n;
  const pages = Math.max(1, Math.ceil(total / limit));

  params.push(limit, offset);
  const { rows } = await priceDb.query(
    `SELECT p.listing_id, u.fsn, u.sku, p.price_date::text AS price_date,
            p.selling_price, p.status, p.error_message, p.scraped_at
     FROM listing_selling_prices p
     JOIN unique_listings u ON u.listing_id = p.listing_id
     ${whereSql}
     ORDER BY p.scraped_at DESC NULLS LAST, p.listing_id
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );

  res.render('prices', {
    title: 'Price Reports',
    rows,
    page,
    pages,
    total,
    date,
    status,
    q,
    fmtDate,
  });
});

router.get('/prices/changes', requirePageAuth, async (req, res) => {
  await priceDb.ensureSchema();
  const date = (req.query.date || '').trim() || new Date().toISOString().slice(0, 10);
  const minRs = Math.max(0.01, Number(req.query.min_rs || 2));

  const { rows } = await priceDb.query(
    `SELECT t.listing_id, u.fsn, u.sku,
            y.selling_price::float AS yesterday,
            t.selling_price::float AS today,
            ABS(t.selling_price - y.selling_price)::float AS delta,
            (t.selling_price - y.selling_price)::float AS signed_delta
     FROM listing_selling_prices t
     JOIN listing_selling_prices y
       ON y.listing_id = t.listing_id
      AND y.price_date = ($1::date - 1)
     JOIN unique_listings u ON u.listing_id = t.listing_id
     WHERE t.price_date = $1::date
       AND t.selling_price IS NOT NULL
       AND y.selling_price IS NOT NULL
       AND ABS(t.selling_price - y.selling_price) > $2
     ORDER BY ABS(t.selling_price - y.selling_price) DESC
     LIMIT 500`,
    [date, minRs]
  );

  const drops = rows
    .filter((r) => r.signed_delta < 0)
    .map((r) => ({ ...r, delta: Math.abs(r.signed_delta) }));
  const increases = rows
    .filter((r) => r.signed_delta > 0)
    .map((r) => ({ ...r, delta: Math.abs(r.signed_delta) }));

  res.render('price-changes', {
    title: 'Price changes',
    date,
    minRs,
    drops,
    increases,
  });
});

/**
 * Monitor pages — reuse scrape_jobs / price_scrape_jobs / alert_log / listing_selling_prices.
 * Entity map: offers↔scrape_jobs+logs; prices↔price_scrape_jobs+listing_selling_prices; alerts↔alert_log.
 */
router.get('/monitor/activity', requirePageAuth, async (req, res) => {
  const [{ rows: offerJobs }, priceJobs, recallJobs, myntraJobs] = await Promise.all([
    db.query(
      `SELECT id, status, started_at, finished_at, total_offers, processed, triggered_by
       FROM scrape_jobs ORDER BY id DESC LIMIT 25`
    ),
    priceJobManager.recentJobs(25),
    recallJobManager.recentJobs(25),
    myntraJobManager.recentJobs(25),
  ]);
  res.render('monitor-activity', {
    title: 'Activity',
    offerJobs,
    priceJobs,
    recallJobs,
    myntraJobs,
    fmtDate,
  });
});

router.get('/monitor/failures', requirePageAuth, async (req, res) => {
  const date = (req.query.date || '').trim() || new Date().toISOString().slice(0, 10);

  const { rows: recentJobs } = await db.query(
    `SELECT id, failed_offers FROM scrape_jobs
     WHERE failed_offers IS NOT NULL AND failed_offers::text <> '[]'
     ORDER BY id DESC LIMIT 10`
  );
  const offerFails = [];
  for (const j of recentJobs) {
    const list = Array.isArray(j.failed_offers) ? j.failed_offers : [];
    for (const f of list.slice(0, 50)) {
      offerFails.push({
        job_id: j.id,
        offer_id: f.offerId || f.offer_id || '—',
        error: f.error || f.message || '',
      });
    }
  }

  await priceDb.ensureSchema();
  const { rows: priceFails } = await priceDb.query(
    `SELECT p.listing_id, u.fsn, u.sku, p.status, p.error_message, p.scraped_at
     FROM listing_selling_prices p
     JOIN unique_listings u ON u.listing_id = p.listing_id
     WHERE p.price_date = $1::date
       AND p.status IN ('error','unavailable')
     ORDER BY p.scraped_at DESC NULLS LAST
     LIMIT 200`,
    [date]
  );

  res.render('monitor-failures', {
    title: 'Failures',
    date,
    offerFails: offerFails.slice(0, 100),
    priceFails,
    fmtDate,
  });
});

router.get('/monitor/exports', requirePageAuth, async (req, res) => {
  const today = new Date().toISOString().slice(0, 10);
  res.render('monitor-exports', {
    title: 'Exports',
    fromDefault: today,
    toDefault: today,
  });
});

router.get('/monitor/logs', requirePageAuth, async (req, res) => {
  const kind = (req.query.kind || 'offers').trim();
  let jobId = req.query.job_id ? Number(req.query.job_id) : null;
  let jobs = [];
  let selectedJob = null;
  let logs = [];
  let alerts = [];

  if (kind === 'alerts') {
    const { rows } = await db.query(
      `SELECT id, kind, message, created_at FROM alert_log ORDER BY id DESC LIMIT 100`
    );
    alerts = rows;
  } else if (kind === 'prices') {
    jobs = await priceJobManager.recentJobs(20);
    if (!jobId && jobs[0]) jobId = jobs[0].id;
    if (jobId) {
      selectedJob = await priceJobManager.getJob(jobId);
      logs = await priceJobManager.getLogs(jobId, 0);
    }
  } else if (kind === 'recalls') {
    jobs = await recallJobManager.recentJobs(20);
    if (!jobId && jobs[0]) jobId = jobs[0].id;
    if (jobId) {
      selectedJob = await recallJobManager.getJob(jobId);
      logs = await recallJobManager.getLogs(jobId, 0);
    }
  } else if (kind === 'myntra') {
    jobs = await myntraJobManager.recentJobs(20);
    if (!jobId && jobs[0]) jobId = jobs[0].id;
    if (jobId) {
      selectedJob = await myntraJobManager.getJob(jobId);
      logs = await myntraJobManager.getJobLogs(jobId, 0);
    }
  } else {
    const { rows } = await db.query(
      `SELECT id, status, started_at FROM scrape_jobs ORDER BY id DESC LIMIT 20`
    );
    jobs = rows;
    if (!jobId && jobs[0]) jobId = jobs[0].id;
    if (jobId) {
      const { rows: jobRows } = await db.query(`SELECT * FROM scrape_jobs WHERE id = $1`, [jobId]);
      selectedJob = jobRows[0] || null;
      const { rows: logRows } = await db.query(
        `SELECT id, level, message, created_at FROM scrape_job_logs
         WHERE job_id = $1 ORDER BY id ASC LIMIT 500`,
        [jobId]
      );
      logs = logRows;
    }
  }

  res.render('monitor-logs', {
    title: 'Logs',
    kind,
    jobId,
    jobs,
    selectedJob,
    logs,
    alerts,
    fmtDate,
  });
});

async function getSettingsViewData(extra = {}) {
  const meta = await settings.getSellerCredentialsMeta().catch(() => ({ email: '', updatedAt: null }));
  const updatedAtLabel = meta.updatedAt
    ? new Date(meta.updatedAt).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })
    : 'never';
  const pricePhone = await settings.getPriceLoginPhone().catch(() => '');

  const [
    alertsEnabled,
    alertEmailTo,
    alertEmailCc,
    alertEmailBcc,
    flipkartOtpAlertsEnabled,
    flipkartOtpEmailTo,
    flipkartRecallAlertsEnabled,
    flipkartRecallEmailTo,
    priceChangeAlerts,
    priceChangeEmailTo,
    priceChangeMinRs,
    amazonAnalysisAlertsEnabled,
    amazonAnalysisEmailTo,
    amazonBrandAlertsEnabled,
    amazonBrandEmailTo,
    myntraWeeklyAlertsEnabled,
    myntraWeeklyEmailTo,
    myntraWeeklyEmailCc,
    reviewsAlertEnabled,
    reviewsAlertEmailTo,
    sellerProxyUrl,
    capsolverApiKey,
    twocaptchaApiKey,
  ] = await Promise.all([
    settings.getSetting('alerts_enabled'),
    settings.getSetting('alert_email_to'),
    settings.getSetting('alert_email_cc'),
    settings.getSetting('alert_email_bcc'),
    settings.getSetting('flipkart_otp_alerts_enabled'),
    settings.getSetting('flipkart_otp_email_to'),
    settings.getSetting('flipkart_recall_alerts_enabled'),
    settings.getSetting('flipkart_recall_email_to'),
    settings.getSetting('price_change_alerts'),
    settings.getSetting('price_change_email_to'),
    settings.getSetting('price_change_min_rs'),
    settings.getSetting('amazon_analysis_alerts_enabled'),
    settings.getSetting('amazon_analysis_email_to'),
    settings.getSetting('amazon_brand_alerts_enabled'),
    settings.getSetting('amazon_brand_email_to'),
    settings.getSetting('myntra_weekly_alerts_enabled'),
    settings.getSetting('myntra_weekly_email_to'),
    settings.getSetting('myntra_weekly_email_cc'),
    settings.getSetting('reviews_alert_enabled'),
    settings.getSetting('reviews_alert_email_to'),
    settings.getSetting('seller_proxy_url'),
    settings.getSetting('capsolver_api_key'),
    settings.getSetting('twocaptcha_api_key'),
  ]);

  const { getSessionStatus } = require('../utils/sellerSession');
  const sellerSession = await getSessionStatus().catch(() => ({
    exists: false,
    email: '',
    status: 'NONE',
    isLoggedIn: false,
    lastLoginAt: null,
    lastValidatedAt: null,
    cookieCount: 0,
    connectSidExpiry: null,
    isExpired: false,
  }));

  return {
    title: 'Settings',
    email: meta.email,
    updatedAtLabel,
    pricePhone,
    notice: null,
    error: null,
    alertsEnabled: String(alertsEnabled || 'true') !== 'false',
    alertEmailTo: alertEmailTo || '',
    alertEmailCc: alertEmailCc || '',
    alertEmailBcc: alertEmailBcc || '',
    flipkartOtpAlertsEnabled: String(flipkartOtpAlertsEnabled || 'true') !== 'false',
    flipkartOtpEmailTo: flipkartOtpEmailTo || '',
    flipkartRecallAlertsEnabled: String(flipkartRecallAlertsEnabled || 'true') !== 'false',
    flipkartRecallEmailTo: flipkartRecallEmailTo || '',
    priceChangeAlerts: String(priceChangeAlerts || 'true') !== 'false',
    priceChangeEmailTo: priceChangeEmailTo || '',
    priceChangeMinRs: priceChangeMinRs || '2',
    amazonAnalysisAlertsEnabled: String(amazonAnalysisAlertsEnabled || 'true') !== 'false',
    amazonAnalysisEmailTo: amazonAnalysisEmailTo || '',
    amazonBrandAlertsEnabled: String(amazonBrandAlertsEnabled || 'true') !== 'false',
    amazonBrandEmailTo: amazonBrandEmailTo || '',
    myntraWeeklyAlertsEnabled: String(myntraWeeklyAlertsEnabled || 'true') !== 'false',
    myntraWeeklyEmailTo: myntraWeeklyEmailTo || '',
    myntraWeeklyEmailCc: myntraWeeklyEmailCc || '',
    reviewsAlertEnabled: String(reviewsAlertEnabled || 'true') !== 'false',
    reviewsAlertEmailTo: reviewsAlertEmailTo || '',
    sellerProxyUrl: sellerProxyUrl || process.env.SELLER_PROXY_URL || '',
    capsolverApiKey: capsolverApiKey || process.env.CAPSOLVER_API_KEY || '',
    twocaptchaApiKey: twocaptchaApiKey || process.env.TWOCAPTCHA_API_KEY || '',
    sellerSession,
    ...extra,
  };
}

router.get('/settings', requirePageAuth, requireAdmin, async (req, res) => {
  const data = await getSettingsViewData({
    notice: req.query.saved ? (req.query.saved === 'session' ? 'Seller Hub session cookies imported successfully!' : 'Saved successfully') : null,
  });
  res.render('settings', data);
});

router.post('/settings/anti-bot', requirePageAuth, requireAdmin, express.urlencoded({ extended: false }), async (req, res) => {
  try {
    if (req.body.seller_proxy_url !== undefined) {
      await settings.setSetting('seller_proxy_url', req.body.seller_proxy_url.trim(), req.user.id);
    }
    if (req.body.capsolver_api_key !== undefined) {
      await settings.setSetting('capsolver_api_key', req.body.capsolver_api_key.trim(), req.user.id);
    }
    if (req.body.twocaptcha_api_key !== undefined) {
      await settings.setSetting('twocaptcha_api_key', req.body.twocaptcha_api_key.trim(), req.user.id);
    }
    res.redirect('/settings?saved=1#tab-seller');
  } catch (err) {
    const data = await getSettingsViewData({
      error: sanitizeUserError(err, 'Failed to save anti-bot settings.'),
    });
    res.status(400).render('settings', data);
  }
});

router.post('/settings/seller-session/import', requirePageAuth, requireAdmin, express.urlencoded({ extended: false, limit: '2mb' }), async (req, res) => {
  try {
    const { importSellerCookies } = require('../utils/sellerSession');
    await importSellerCookies({
      cookies: req.body.cookies,
      email: req.body.email,
    });
    res.redirect('/settings?saved=session#tab-seller');
  } catch (err) {
    const data = await getSettingsViewData({
      error: sanitizeUserError(err, 'Failed to import session cookies.'),
    });
    res.status(400).render('settings', data);
  }
});

router.post('/settings/seller', requirePageAuth, requireAdmin, express.urlencoded({ extended: false }), async (req, res) => {
  try {
    await settings.setSellerCredentials({
      email: req.body.email,
      password: req.body.password,
      userId: req.user.id,
    });
    res.redirect('/settings?saved=1#tab-seller');
  } catch (err) {
    const data = await getSettingsViewData({
      email: req.body.email || '',
      error: sanitizeUserError(err, 'Failed to save seller credentials.'),
    });
    res.status(400).render('settings', data);
  }
});

router.post(
  '/settings/price-phone',
  requirePageAuth,
  requireAdmin,
  express.urlencoded({ extended: false }),
  async (req, res) => {
    try {
      await settings.setPriceLoginPhone(req.body.price_phone, req.user.id);
      res.redirect('/settings?saved=1#tab-phone');
    } catch (err) {
      const data = await getSettingsViewData({
        pricePhone: req.body.price_phone || '',
        error: sanitizeUserError(err, 'Failed to save price scrape mobile.'),
      });
      res.status(400).render('settings', data);
    }
  }
);

router.post('/settings/alerts', requirePageAuth, requireAdmin, express.urlencoded({ extended: false }), async (req, res) => {
  const uid = req.user.id;
  // Global Alert Controls
  await settings.setSetting('alerts_enabled', req.body.alerts_enabled ? 'true' : 'false', uid);
  await settings.setSetting('alert_email_to', (req.body.alert_email_to || '').trim(), uid);
  await settings.setSetting('alert_email_cc', (req.body.alert_email_cc || '').trim(), uid);
  await settings.setSetting('alert_email_bcc', (req.body.alert_email_bcc || '').trim(), uid);

  // Flipkart Alerts
  await settings.setSetting('flipkart_otp_alerts_enabled', req.body.flipkart_otp_alerts_enabled ? 'true' : 'false', uid);
  await settings.setSetting('flipkart_otp_email_to', (req.body.flipkart_otp_email_to || '').trim(), uid);
  await settings.setSetting('flipkart_recall_alerts_enabled', req.body.flipkart_recall_alerts_enabled ? 'true' : 'false', uid);
  await settings.setSetting('flipkart_recall_email_to', (req.body.flipkart_recall_email_to || '').trim(), uid);
  await settings.setSetting('price_change_alerts', req.body.price_change_alerts ? 'true' : 'false', uid);
  await settings.setSetting('price_change_email_to', (req.body.price_change_email_to || '').trim(), uid);
  await settings.setSetting('price_change_min_rs', String(req.body.price_change_min_rs || '2').trim(), uid);

  // Amazon Alerts
  await settings.setSetting('amazon_analysis_alerts_enabled', req.body.amazon_analysis_alerts_enabled ? 'true' : 'false', uid);
  await settings.setSetting('amazon_analysis_email_to', (req.body.amazon_analysis_email_to || '').trim(), uid);
  await settings.setSetting('amazon_brand_alerts_enabled', req.body.amazon_brand_alerts_enabled ? 'true' : 'false', uid);
  await settings.setSetting('amazon_brand_email_to', (req.body.amazon_brand_email_to || '').trim(), uid);

  // Myntra Alerts
  await settings.setSetting('myntra_weekly_alerts_enabled', req.body.myntra_weekly_alerts_enabled ? 'true' : 'false', uid);
  await settings.setSetting('myntra_weekly_email_to', (req.body.myntra_weekly_email_to || '').trim(), uid);
  await settings.setSetting('myntra_weekly_email_cc', (req.body.myntra_weekly_email_cc || '').trim(), uid);

  // Reviews & Ratings Alerts
  await settings.setSetting('reviews_alert_enabled', req.body.reviews_alert_enabled ? 'true' : 'false', uid);
  await settings.setSetting('reviews_alert_email_to', (req.body.reviews_alert_email_to || '').trim(), uid);

  settings.invalidateSettingsCache();
  res.redirect('/settings?saved=1#tab-alerts');
});

router.get('/health', requirePageAuth, async (req, res) => {
  const { getHealthReport } = require('../utils/health');
  const health = await getHealthReport();
  res.render('health', { title: 'Health', health, fmtDate });
});

router.get('/help', requirePageAuth, async (req, res) => {
  res.render('help', { title: 'Help' });
});

/* ─── Amazon Top-50 (Prisma DB) ─── */

router.get('/myntra/scrape', requirePageAuth, async (req, res) => {
  const myntraDb = require('../db/myntraDb');
  const myntraJobManager = require('../jobs/myntraJobManager');
  await myntraDb.ensureSchema();
  const [categories, jobsResult, active, productsResult] = await Promise.all([
    myntraDb.listCategories(),
    myntraDb.query(`SELECT * FROM myntra_scrape_jobs ORDER BY id DESC LIMIT 12`),
    myntraJobManager.hasActiveJob(),
    myntraDb.query(
      `SELECT DISTINCT ON (p.product_id)
              p.product_id, p.brand, p.product_name, p.price, p.mrp, p.rating, p.rating_count,
              p.seller_name, p.product_url, p.last_scraped_at, p.scrape_status,
              d.category_id, COALESCE(c.label, d.category_id) AS category_label, d.rank
       FROM myntra_products p
       LEFT JOIN myntra_product_daily d ON d.product_id = p.product_id
       LEFT JOIN myntra_categories c ON c.id = d.category_id
       ORDER BY p.product_id, d.scraped_at DESC NULLS LAST, p.last_scraped_at DESC NULLS LAST
       LIMIT 20`
    ),
  ]);
  let activeJob = null;
  if (active) activeJob = await myntraJobManager.getJob(active.id);
  res.render('myntra-scrape', {
    title: 'Myntra Scrape',
    categories,
    activeJob,
    jobs: jobsResult.rows,
    products: productsResult.rows,
    weeklyTo: process.env.MYNTRA_WEEKLY_REPORT_TO || 'Nidhi@vbexports.co.in, vaibhav@vbexports.co.in',
    weeklyCc: process.env.MYNTRA_WEEKLY_REPORT_CC || 'returnorders@vbexports.co.in, listings@vbexports.co.in',
    cronExpr: process.env.MYNTRA_CRON_EXPR || '30 7 * * *',
    retentionDays: Number(process.env.MYNTRA_RETENTION_DAYS || 90),
    fmtDate,
  });
});

router.get('/myntra/reports', requirePageAuth, async (req, res) => {
  const myntraDb = require('../db/myntraDb');
  const { buildMyntraAnalysis } = require('../scraper/myntra/analysis');
  await myntraDb.ensureSchema();
  const search = String(req.query.search || '').trim();
  const date =
    String(req.query.date || '').trim() ||
    new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const categoryId = String(req.query.category || '').trim();
  const [categories, analysis, historyResult] = await Promise.all([
    myntraDb.listCategories(),
    buildMyntraAnalysis({ reportDate: date, categoryId }),
    myntraDb.query(
      `SELECT id, report_type, report_date, period_start, period_end, subject,
              email_status, sent_at, created_at
       FROM myntra_analysis_reports
       ORDER BY created_at DESC
       LIMIT 10`
    ),
  ]);
  let rows = analysis.currentRows || [];
  if (search) {
    const needle = search.toLowerCase();
    rows = rows.filter((row) =>
      [
        row.product_name,
        row.brand,
        row.product_code,
        row.seller_name,
        row.category_label,
        row.article_type,
      ]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase().includes(needle))
    );
  }
  res.render('myntra-reports', {
    title: 'Myntra Reports',
    rows: rows.slice(0, 250),
    summary: analysis.summary || {},
    analysis,
    categories,
    date: analysis.reportDate || date,
    categoryId,
    reportHistory: historyResult.rows,
    search,
    fmtDate,
  });
});

router.get('/myntra/settings', requirePageAuth, requireAdmin, async (req, res) => {
  const myntraDb = require('../db/myntraDb');
  const { DEFAULT_WEEKLY_TO, DEFAULT_WEEKLY_CC } = require('../scraper/myntra/analysis');
  const categories = await myntraDb.listCategories();
  res.render('myntra-settings', {
    title: 'Myntra Category URLs',
    categories,
    notice: req.query.saved ? 'Myntra category settings saved.' : null,
    error: req.query.error ? String(req.query.error).slice(0, 240) : null,
    weeklyTo: process.env.MYNTRA_WEEKLY_REPORT_TO || DEFAULT_WEEKLY_TO.join(', '),
    weeklyCc: process.env.MYNTRA_WEEKLY_REPORT_CC || DEFAULT_WEEKLY_CC.join(', '),
    cronExpr: process.env.MYNTRA_CRON_EXPR || '30 7 * * *',
    retentionDays: Number(process.env.MYNTRA_RETENTION_DAYS || 90),
    fmtDate,
  });
});

router.post(
  '/myntra/settings',
  requirePageAuth,
  requireAdmin,
  express.urlencoded({ extended: false }),
  async (req, res) => {
    const myntraDb = require('../db/myntraDb');
    try {
      const categories = await myntraDb.listCategories();
      for (const c of categories) {
        const label = String(req.body[`label_${c.id}`] || '').trim();
        const listingUrl = String(req.body[`url_${c.id}`] || '').trim();
        if (!label || !listingUrl) continue;
        await myntraDb.upsertCategory({
          id: c.id,
          label,
          listingUrl,
          enabled: req.body[`enabled_${c.id}`] === '1' || req.body[`enabled_${c.id}`] === 'on',
          maxPages: req.body[`max_pages_${c.id}`],
          maxProducts: req.body[`max_products_${c.id}`],
          delayMs: req.body[`delay_ms_${c.id}`],
          sortOrder: req.body[`sort_order_${c.id}`],
        });
      }
      res.redirect('/myntra/settings?saved=1');
    } catch (err) {
      res.redirect(`/myntra/settings?error=${encodeURIComponent(err.message)}`);
    }
  }
);

router.post(
  '/myntra/settings/add',
  requirePageAuth,
  requireAdmin,
  express.urlencoded({ extended: false }),
  async (req, res) => {
    const myntraDb = require('../db/myntraDb');
    try {
      await myntraDb.upsertCategory({
        id: req.body.id,
        label: req.body.label,
        listingUrl: req.body.listing_url,
        enabled: true,
        maxPages: req.body.max_pages || 10,
        maxProducts: req.body.max_products || 500,
        delayMs: req.body.delay_ms || 1000,
      });
      res.redirect('/myntra/settings?saved=1');
    } catch (err) {
      res.redirect(`/myntra/settings?error=${encodeURIComponent(err.message)}`);
    }
  }
);

/* ─── Reviews (Flipkart FSN + Amazon ASIN) ─── */

router.get('/reviews', requirePageAuth, async (req, res) => {
  const reviewsDb = require('../db/reviewsDb');
  const reviewsJobManager = require('../jobs/reviewsJobManager');
  await reviewsDb.ensureSchema();
  const marketplace = String(req.query.marketplace || '').trim() || null;
  const q = String(req.query.q || '').trim();
  const [products, active, stats, { rows: jobs }] = await Promise.all([
    reviewsDb.listProducts({ marketplace, q, limit: 200, offset: 0 }),
    reviewsJobManager.hasActiveJob(),
    reviewsDb.getDashboardStats(),
    reviewsDb.query(
      `SELECT id, marketplace, status, total, processed, ok_count, fail_count,
              lookback_days, max_pages, triggered_by, error_message,
              started_at, finished_at
         FROM review_scrape_jobs
        ORDER BY id DESC LIMIT 10`
    ),
  ]);
  let activeJob = null;
  if (active) activeJob = await reviewsJobManager.getJob(active.id);
  res.render('reviews', {
    title: 'Reviews & Ratings Dashboard',
    products,
    activeJob,
    jobs,
    stats,
    marketplace,
    q,
    fmtDate,
  });
});

router.get('/reviews/export.csv', requirePageAuth, requireDownloadAccess, async (req, res) => {
  const reviewsDb = require('../db/reviewsDb');
  const { stringify } = require('csv-stringify/sync');
  await reviewsDb.ensureSchema();
  const marketplace = req.query.marketplace || null;
  const products = await reviewsDb.listProducts({ marketplace, limit: 1000 });
  const rows = [
    [
      'Marketplace',
      'Identifier',
      'Title',
      'Brand',
      'Average Rating',
      '5 Star Count',
      '4 Star Count',
      '3 Star Count',
      '2 Star Count',
      '1 Star Count',
      'Total Ratings',
      'Total Reviews',
      'Status',
      'Last Scraped',
    ],
  ];
  for (const p of products) {
    rows.push([
      p.marketplace,
      p.identifier,
      p.title || '',
      p.brand || '',
      p.average_rating || '',
      p.star_5_count || 0,
      p.star_4_count || 0,
      p.star_3_count || 0,
      p.star_2_count || 0,
      p.star_1_count || 0,
      p.total_ratings != null ? p.total_ratings : '',
      p.total_reviews != null ? p.total_reviews : '',
      p.scrape_status || '',
      p.last_scraped_at ? new Date(p.last_scraped_at).toISOString() : '',
    ]);
  }
  const csv = stringify(rows);
  const stamp = new Date().toISOString().slice(0, 10);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="product-reviews-ratings-${stamp}.csv"`);
  res.send(csv);
});

router.get('/reviews/export.xlsx', requirePageAuth, requireDownloadAccess, async (req, res) => {
  try {
    const reviewsDb = require('../db/reviewsDb');
    const { buildReviewsExportWorkbook } = require('../utils/xlsx');
    await reviewsDb.ensureSchema();
    const marketplace = req.query.marketplace ? String(req.query.marketplace).toLowerCase() : null;

    const products = await reviewsDb.listProducts({ marketplace, limit: 1000 });
    
    // Fetch daily velocity for export
    let dailyQuery = `SELECT * FROM review_product_daily ORDER BY day DESC LIMIT 2000`;
    let dailyParams = [];
    if (marketplace) {
      dailyQuery = `SELECT * FROM review_product_daily WHERE marketplace = $1 ORDER BY day DESC LIMIT 2000`;
      dailyParams = [marketplace];
    }
    const { rows: daily } = await reviewsDb.query(dailyQuery, dailyParams);

    // Fetch latest customer reviews
    let reviewsQuery = `SELECT * FROM reviews ORDER BY id DESC LIMIT 5000`;
    let reviewsParams = [];
    if (marketplace) {
      reviewsQuery = `SELECT * FROM reviews WHERE marketplace = $1 ORDER BY id DESC LIMIT 5000`;
      reviewsParams = [marketplace];
    }
    const { rows: reviews } = await reviewsDb.query(reviewsQuery, reviewsParams);

    const buffer = await buildReviewsExportWorkbook({
      products,
      daily,
      reviews,
      marketplace: marketplace || 'all',
      title: `Product Reviews & Star-Rating Intelligence (${marketplace ? marketplace.toUpperCase() : 'All'})`,
    });

    const stamp = new Date().toISOString().slice(0, 10);
    const filename = `reviews-ratings-${marketplace || 'catalog'}-${stamp}.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(Buffer.from(buffer));
  } catch (err) {
    logger.error({ err }, 'reviews xlsx export failed');
    res.status(500).send('Failed to generate Excel export: ' + err.message);
  }
});

router.get('/reviews/export-reviews.xlsx', requirePageAuth, requireDownloadAccess, async (req, res) => {
  try {
    const reviewsDb = require('../db/reviewsDb');
    const { buildWrittenReviewsWorkbook } = require('../utils/xlsx');
    await reviewsDb.ensureSchema();
    const marketplace = req.query.marketplace ? String(req.query.marketplace).toLowerCase() : null;
    const rating = req.query.rating ? Number(req.query.rating) : null;
    const size = req.query.size ? String(req.query.size).trim() : null;

    const products = await reviewsDb.listProducts({ marketplace, limit: 2000 });

    let sql = `
      SELECT r.*, p.title AS product_title, p.brand AS product_brand
      FROM reviews r
      LEFT JOIN review_products p ON p.marketplace = r.marketplace AND p.identifier = r.identifier
      WHERE 1=1
    `;
    const params = [];
    if (marketplace) {
      params.push(marketplace);
      sql += ` AND r.marketplace = $${params.length}`;
    }
    if (rating && rating >= 1 && rating <= 5) {
      params.push(rating);
      sql += ` AND r.rating = $${params.length}`;
    }
    if (size) {
      params.push(size);
      sql += ` AND r.size = $${params.length}`;
    }
    sql += ` ORDER BY r.id DESC LIMIT 10000`;

    const { rows: reviews } = await reviewsDb.query(sql, params);

    const titleDesc = marketplace ? marketplace.toUpperCase() : 'All Marketplaces';
    const starDesc = rating ? ` (${rating}★ Reviews)` : '';
    const sizeDesc = size ? ` (Size: ${size})` : '';
    const buffer = await buildWrittenReviewsWorkbook({
      products,
      reviews,
      marketplace: marketplace || 'all',
      title: `Written Customer Reviews Report - ${titleDesc}${starDesc}${sizeDesc}`,
    });

    const stamp = new Date().toISOString().slice(0, 10);
    const sizeSlug = size ? `-${size.toLowerCase().replace(/[^a-z0-9]+/g, '-')}` : '';
    const filename = `written-reviews-${marketplace || 'catalog'}${rating ? ('-' + rating + 'star') : ''}${sizeSlug}-${stamp}.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(Buffer.from(buffer));
  } catch (err) {
    logger.error({ err }, 'catalog written reviews xlsx export failed');
    res.status(500).send('Failed to generate Written Reviews Excel export: ' + err.message);
  }
});

router.get('/reviews/export-reviews.csv', requirePageAuth, requireDownloadAccess, async (req, res) => {
  try {
    const reviewsDb = require('../db/reviewsDb');
    const { stringify } = require('csv-stringify/sync');
    await reviewsDb.ensureSchema();
    const marketplace = req.query.marketplace ? String(req.query.marketplace).toLowerCase() : null;
    const rating = req.query.rating ? Number(req.query.rating) : null;
    const size = req.query.size ? String(req.query.size).trim() : null;

    let sql = `
      SELECT r.*, p.title AS product_title, p.brand AS product_brand
      FROM reviews r
      LEFT JOIN review_products p ON p.marketplace = r.marketplace AND p.identifier = r.identifier
      WHERE 1=1
    `;
    const params = [];
    if (marketplace) {
      params.push(marketplace);
      sql += ` AND r.marketplace = $${params.length}`;
    }
    if (rating && rating >= 1 && rating <= 5) {
      params.push(rating);
      sql += ` AND r.rating = $${params.length}`;
    }
    if (size) {
      params.push(size);
      sql += ` AND r.size = $${params.length}`;
    }
    sql += ` ORDER BY r.id DESC LIMIT 10000`;

    const { rows: reviews } = await reviewsDb.query(sql, params);

    const data = [
      [
        'Marketplace',
        'Identifier',
        'Product Title',
        'Brand',
        'Review Date',
        'Rating',
        'Sentiment',
        'Size',
        'Colour / Color',
        'Purchased Variant',
        'Review Title',
        'Review Body',
        'Author',
        'Location',
        'Verified Purchase',
        'Helpful Count',
        'Photos Count',
        'Photo URLs',
        'Review URL',
      ],
    ];

    for (const r of reviews) {
      const rRating = Number(r.rating || 0);
      const sentiment = rRating >= 4 ? 'Positive' : (rRating === 3 ? 'Neutral' : (rRating > 0 ? 'Negative' : 'Unknown'));
      let imgs = [];
      if (Array.isArray(r.images)) imgs = r.images;
      else if (typeof r.images === 'string') {
        try { imgs = JSON.parse(r.images); } catch (_) { imgs = [r.images]; }
      }
      data.push([
        (r.marketplace || '').toUpperCase(),
        r.identifier || '',
        r.product_title || '',
        r.product_brand || '',
        r.review_date ? new Date(r.review_date).toISOString().slice(0, 10) : (r.review_date_raw || ''),
        r.rating != null ? r.rating : '',
        sentiment,
        r.size || '',
        r.color || '',
        r.variant || '',
        r.review_title || '',
        r.review_body || '',
        r.author || '',
        r.author_location || '',
        r.verified_purchase ? 'Yes' : 'No',
        r.helpful_count != null ? r.helpful_count : 0,
        imgs.length,
        imgs.join('; '),
        r.review_url || '',
      ]);
    }

    const csv = stringify(data);
    const stamp = new Date().toISOString().slice(0, 10);
    const sizeSlug = size ? `-${size.toLowerCase().replace(/[^a-z0-9]+/g, '-')}` : '';
    const filename = `written-reviews-${marketplace || 'catalog'}${rating ? ('-' + rating + 'star') : ''}${sizeSlug}-${stamp}.csv`;
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(csv);
  } catch (err) {
    logger.error({ err }, 'catalog written reviews csv export failed');
    res.status(500).send('Failed to generate Written Reviews CSV export: ' + err.message);
  }
});

router.get('/reviews/products', requirePageAuth, async (req, res) => {
  const qs = req.query.marketplace ? `?marketplace=${encodeURIComponent(req.query.marketplace)}` : '';
  return res.redirect('/reviews' + qs);
});

router.get('/reviews/:marketplace/:identifier/export-reviews.xlsx', requirePageAuth, requireDownloadAccess, async (req, res) => {
  try {
    const reviewsDb = require('../db/reviewsDb');
    const { buildWrittenReviewsWorkbook } = require('../utils/xlsx');
    await reviewsDb.ensureSchema();
    const { marketplace, identifier } = req.params;
    const rating = req.query.rating ? Number(req.query.rating) : null;
    const size = req.query.size ? String(req.query.size).trim() : null;

    const product = await reviewsDb.getProduct(marketplace, identifier);
    if (!product) return res.status(404).send('Product not found');

    const reviewsRes = await reviewsDb.listReviews({
      marketplace,
      identifier,
      rating: rating && rating >= 1 && rating <= 5 ? rating : null,
      size: size || null,
      limit: 10000,
    });

    const starDesc = rating ? ` (${rating}★ Filtered)` : '';
    const sizeDesc = size ? ` (Size: ${size})` : '';
    const buffer = await buildWrittenReviewsWorkbook({
      product,
      reviews: reviewsRes.rows,
      marketplace,
      title: `${marketplace.toUpperCase()} ${identifier} - Written Reviews${starDesc}${sizeDesc}`,
    });

    const stamp = new Date().toISOString().slice(0, 10);
    const sizeSlug = size ? `-${size.toLowerCase().replace(/[^a-z0-9]+/g, '-')}` : '';
    const filename = `${marketplace}-${identifier}-written-reviews${rating ? ('-' + rating + 'star') : ''}${sizeSlug}-${stamp}.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(Buffer.from(buffer));
  } catch (err) {
    logger.error({ err }, 'product written reviews xlsx export failed');
    res.status(500).send('Failed to generate Written Reviews Excel export: ' + err.message);
  }
});

router.get('/reviews/:marketplace/:identifier/export.xlsx', requirePageAuth, requireDownloadAccess, async (req, res) => {
  try {
    const reviewsDb = require('../db/reviewsDb');
    const { buildReviewsExportWorkbook } = require('../utils/xlsx');
    await reviewsDb.ensureSchema();
    const { marketplace, identifier } = req.params;

    const product = await reviewsDb.getProduct(marketplace, identifier);
    if (!product) return res.status(404).send('Product not found');

    const [reviewsRes, daily] = await Promise.all([
      reviewsDb.listReviews({ marketplace, identifier, limit: 5000 }),
      reviewsDb.listDaily({ marketplace, identifier, days: 60 }),
    ]);

    const buffer = await buildReviewsExportWorkbook({
      products: [product],
      daily,
      reviews: reviewsRes.rows,
      marketplace,
      title: `${marketplace.toUpperCase()} ${identifier} - ${product.title || 'Product'} Reviews Report`,
    });

    const stamp = new Date().toISOString().slice(0, 10);
    const filename = `${marketplace}-${identifier}-reviews-${stamp}.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(Buffer.from(buffer));
  } catch (err) {
    logger.error({ err }, 'product reviews xlsx export failed');
    res.status(500).send('Failed to generate Excel export: ' + err.message);
  }
});

router.get('/reviews/:marketplace/:identifier/export.csv', requirePageAuth, requireDownloadAccess, async (req, res) => {
  const reviewsDb = require('../db/reviewsDb');
  const { stringify } = require('csv-stringify/sync');
  await reviewsDb.ensureSchema();
  const { marketplace, identifier } = req.params;
  const rating = req.query.rating ? Number(req.query.rating) : null;
  const size = req.query.size ? String(req.query.size).trim() : null;
  const product = await reviewsDb.getProduct(marketplace, identifier);
  const { rows: reviews } = await reviewsDb.listReviews({
    marketplace,
    identifier,
    rating: rating && rating >= 1 && rating <= 5 ? rating : null,
    size: size || null,
    page: 1,
    limit: 10000,
  });
  const data = [
    [
      'Marketplace',
      'Identifier',
      'Product Title',
      'Brand',
      'Review Date',
      'Rating',
      'Sentiment',
      'Size',
      'Colour / Color',
      'Purchased Variant',
      'Review Title',
      'Review Body',
      'Author',
      'Location',
      'Verified Purchase',
      'Helpful Count',
      'Photos Count',
      'Photo URLs',
      'Review URL',
    ],
  ];
  for (const r of reviews) {
    const rRating = Number(r.rating || 0);
    const sentiment = rRating >= 4 ? 'Positive' : (rRating === 3 ? 'Neutral' : (rRating > 0 ? 'Negative' : 'Unknown'));
    let imgs = [];
    if (Array.isArray(r.images)) imgs = r.images;
    else if (typeof r.images === 'string') {
      try { imgs = JSON.parse(r.images); } catch (_) { imgs = [r.images]; }
    }
    data.push([
      marketplace.toUpperCase(),
      identifier,
      product ? product.title || '' : '',
      product ? product.brand || '' : '',
      r.review_date ? new Date(r.review_date).toISOString().slice(0, 10) : (r.review_date_raw || ''),
      r.rating != null ? r.rating : '',
      sentiment,
      r.size || '',
      r.color || '',
      r.variant || '',
      r.review_title || '',
      r.review_body || '',
      r.author || '',
      r.author_location || '',
      r.verified_purchase ? 'Yes' : 'No',
      r.helpful_count != null ? r.helpful_count : '',
      imgs.length,
      imgs.join('; '),
      r.review_url || '',
    ]);
  }
  const csv = stringify(data);
  const stamp = new Date().toISOString().slice(0, 10);
  const sizeSlug = size ? `-${size.toLowerCase().replace(/[^a-z0-9]+/g, '-')}` : '';
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="${marketplace}-${identifier}-reviews${rating ? ('-' + rating + 'star') : ''}${sizeSlug}-${stamp}.csv"`
  );
  res.send(csv);
});

router.get('/reviews/:marketplace/:identifier', requirePageAuth, async (req, res) => {
  const reviewsDb = require('../db/reviewsDb');
  await reviewsDb.ensureSchema();
  const { marketplace, identifier } = req.params;
  if (!['flipkart', 'amazon'].includes(marketplace)) {
    return res.status(404).render('forbidden', {
      title: 'Not found',
      message: 'Unknown marketplace',
      hideSidebar: false,
    });
  }
  const product = await reviewsDb.getProduct(marketplace, identifier);
  if (!product) {
    return res.status(404).render('forbidden', {
      title: 'Not found',
      message: `No reviews tracked yet for ${marketplace}/${identifier}. Run a scrape from /reviews.`,
      hideSidebar: false,
    });
  }
  const rating = req.query.rating ? Number(req.query.rating) : null;
  const size = req.query.size ? String(req.query.size).trim() : null;
  const page = Number(req.query.page || 1);
  const limit = 50;
  const [reviewsRes, daily, snapshots, sentimentAnalytics, sizes, sizeBreakdown] = await Promise.all([
    reviewsDb.listReviews({ marketplace, identifier, rating, size, page, limit }),
    reviewsDb.listDaily({ marketplace, identifier, days: 20 }),
    reviewsDb.getProductSnapshots(marketplace, identifier, 30),
    reviewsDb.getProductSentimentAnalytics(marketplace, identifier),
    reviewsDb.listDistinctSizes(marketplace, identifier),
    reviewsDb.getSizeBreakdown(marketplace, identifier),
  ]);
  res.render('reviews-detail', {
    title: `${product.title || identifier} · Reviews`,
    product,
    reviews: reviewsRes.rows,
    reviewsTotal: reviewsRes.total,
    page,
    limit,
    rating,
    size,
    sizes,
    sizeBreakdown,
    daily,
    snapshots,
    sentimentAnalytics,
    fmtDate,
  });
});

router.get('/amazon/top50', requirePageAuth, async (req, res) => {
  const amazonDb = require('../db/amazonDb');
  const amazonJobManager = require('../jobs/amazonJobManager');
  if (!amazonDb.enabled) {
    return res.render('amazon-top50', {
      title: 'Amazon Top 50',
      disabled: true,
      categories: [],
      jobs: [],
      activeJob: null,
      todayRanks: [],
      fmtDate,
    });
  }
  await amazonDb.ensureSchema();
  const [{ rows: categories }, { rows: jobs }, active] = await Promise.all([
    amazonDb.query(`SELECT * FROM amazon_categories ORDER BY sort_order, id`),
    amazonDb.query(`SELECT * FROM amazon_scrape_jobs ORDER BY id DESC LIMIT 12`),
    amazonJobManager.hasActiveJob(),
  ]);
  let activeJob = null;
  if (active) activeJob = await amazonJobManager.getJob(active.id);

  const { rows: todayRanks } = await amazonDb.query(
    `SELECT r.*, c.label AS category_label, p.item_name, p.brand_name, p.standard_price,
            p.firebase_images, p.scrape_status
     FROM amazon_top50_ranks r
     JOIN amazon_categories c ON c.id = r.category_id
     LEFT JOIN amazon_products p ON p.asin = r.asin
     WHERE r.scrape_date = CURRENT_DATE
     ORDER BY c.sort_order, r.rank
     LIMIT 120`
  );

  res.render('amazon-top50', {
    title: 'Amazon Top 50',
    disabled: false,
    categories,
    jobs,
    activeJob,
    todayRanks,
    fmtDate,
  });
});

router.get('/amazon/bsr-report', requirePageAuth, async (req, res) => {
  const amazonDb = require('../db/amazonDb');
  const { loadDayRows, prevDate } = require('../scraper/amazon/analysis');
  const { buildBsrMomentumRows, summarizeMomentum } = require('../scraper/amazon/bsrReport');

  if (!amazonDb.enabled) {
    return res.render('amazon-bsr-report', {
      title: 'BSR Momentum Report',
      disabled: true,
      categories: [],
      rows: [],
      summary: {},
      date: '',
      prevDate: '',
      categoryId: '',
      momentum: '',
      fmtDate,
    });
  }

  await amazonDb.ensureSchema();
  const date =
    (req.query.date || '').trim() ||
    new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const categoryId = (req.query.category || '').trim();
  const momentumFilter = (req.query.momentum || '').trim().toUpperCase();
  const prev = prevDate(date);

  const { rows: categories } = await amazonDb.query(
    `SELECT * FROM amazon_categories ORDER BY sort_order, id`
  );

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

  res.render('amazon-bsr-report', {
    title: 'BSR Momentum Report',
    disabled: false,
    categories,
    rows,
    summary: summarizeMomentum(rows),
    date,
    prevDate: prev,
    categoryId,
    momentum: momentumFilter,
    fmtDate,
  });
});

router.get('/amazon/asin-scraper', requirePageAuth, async (req, res) => {
  const amazonAsinJobManager = require('../jobs/amazonAsinJobManager');
  try {
    const activeJob = await amazonAsinJobManager.hasActiveJob();
    const recentJobs = await amazonAsinJobManager.listRecentJobs({ limit: 15 });
    let latestJob = null;
    let initialItems = [];
    let initialTotalCount = 0;

    const displayJobId = req.query.jobId ? Number(req.query.jobId) : (activeJob ? activeJob.id : (recentJobs[0]?.id || null));
    if (displayJobId) {
      latestJob = await amazonAsinJobManager.getJob(displayJobId);
      if (latestJob) {
        const itemRes = await amazonAsinJobManager.getJobItems(displayJobId, { limit: 50 });
        initialItems = itemRes.items;
        initialTotalCount = itemRes.totalCount;
      }
    }

    res.render('amazon-asin-scraper', {
      req,
      title: 'Amazon ASIN Product Scraper',
      activeTab: 'asin-scraper',
      activeJob,
      latestJob,
      initialItems,
      initialTotalCount,
      recentJobs,
    });
  } catch (err) {
    logger.error({ err: err.message }, 'Failed to render amazon-asin-scraper');
    res.status(500).render('amazon-asin-scraper', {
      req,
      title: 'Amazon ASIN Product Scraper',
      activeTab: 'asin-scraper',
      activeJob: null,
      latestJob: null,
      initialItems: [],
      initialTotalCount: 0,
      recentJobs: [],
      error: 'Failed to load ASIN scraper: ' + err.message,
    });
  }
});

router.get('/amazon/dotd', requirePageAuth, (req, res) => {
  res.render('amazon-dotd', {
    req,
    title: 'Amazon DOTD Price Scraping',
  });
});

router.get('/amazon/reports', requirePageAuth, async (req, res) => {
  const amazonDb = require('../db/amazonDb');
  if (!amazonDb.enabled) {
    return res.render('amazon-reports', {
      title: 'Amazon Reports',
      disabled: true,
      categories: [],
      rows: [],
      date: '',
      categoryId: '',
      fmtDate,
    });
  }
  await amazonDb.ensureSchema();
  const date =
    (req.query.date || '').trim() ||
    new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const categoryId = (req.query.category || '').trim();
  const { rows: categories } = await amazonDb.query(
    `SELECT * FROM amazon_categories ORDER BY sort_order, id`
  );

  const params = [date];
  let where = 'd.scrape_date = $1';
  if (categoryId) {
    params.push(categoryId);
    where += ` AND d.category_id = $${params.length}`;
  }
  const { rows } = await amazonDb.query(
    `SELECT d.*, c.label AS category_label, p.firebase_images, p.color_name, p.material_type,
            p.fabric_type, p.pattern_type, p.image_urls
     FROM amazon_product_daily d
     JOIN amazon_categories c ON c.id = d.category_id
     LEFT JOIN amazon_products p ON p.asin = d.asin
     WHERE ${where}
     ORDER BY c.sort_order, d.rank NULLS LAST, d.asin
     LIMIT 200`,
    params
  );

  res.render('amazon-reports', {
    req,
    title: 'Amazon Reports',
    disabled: false,
    categories,
    rows,
    date,
    categoryId,
    fmtDate,
  });
});

router.get('/amazon/settings', requirePageAuth, requireAdmin, async (req, res) => {
  const amazonDb = require('../db/amazonDb');
  if (!amazonDb.enabled) {
    return res.render('amazon-settings', {
      title: 'Amazon Category URLs',
      disabled: true,
      categories: [],
      notice: null,
      error: 'AMAZON_DATABASE_URL is not configured on the server.',
    });
  }
  await amazonDb.ensureSchema();
  const { rows: categories } = await amazonDb.query(
    `SELECT * FROM amazon_categories ORDER BY sort_order, id`
  );
  res.render('amazon-settings', {
    title: 'Amazon Category URLs',
    disabled: false,
    categories,
    notice: req.query.saved ? 'Category URLs saved.' : null,
    error: req.query.error ? 'Missing id / label / URL — fill all required fields.' : null,
  });
});

router.post(
  '/amazon/settings',
  requirePageAuth,
  requireAdmin,
  express.urlencoded({ extended: false }),
  async (req, res) => {
    const amazonDb = require('../db/amazonDb');
    await amazonDb.ensureSchema();
    const { rows: categories } = await amazonDb.query(`SELECT id FROM amazon_categories`);
    for (const c of categories) {
      const url = String(req.body[`url_${c.id}`] || '').trim();
      const label = String(req.body[`label_${c.id}`] || '').trim();
      const feed = String(req.body[`feed_${c.id}`] || '').trim();
      const enabled = req.body[`enabled_${c.id}`] === '1' || req.body[`enabled_${c.id}`] === 'on';
      if (url) {
        await amazonDb.query(
          `UPDATE amazon_categories
           SET bestsellers_url = $1,
               label = COALESCE(NULLIF($2,''), label),
               feed_product_type = COALESCE(NULLIF($3,''), feed_product_type),
               enabled = $4,
               updated_at = now()
           WHERE id = $5`,
          [url, label, feed, enabled, c.id]
        );
      }
    }
    res.redirect('/amazon/settings?saved=1');
  }
);

router.post(
  '/amazon/settings/add',
  requirePageAuth,
  requireAdmin,
  express.urlencoded({ extended: false }),
  async (req, res) => {
    const amazonDb = require('../db/amazonDb');
    await amazonDb.ensureSchema();
    const id = String(req.body.id || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '');
    const label = String(req.body.label || '').trim();
    const url = String(req.body.bestsellers_url || '').trim();
    const feed = String(req.body.feed_product_type || '').trim() || null;
    let browse = String(req.body.browse_node || '').trim() || null;
    if (!browse && url) {
      const m = url.match(/\/bestsellers\/[^/]+\/(\d+)/i) || url.match(/\/(\d{6,})(?:[/?]|$)/);
      if (m) browse = m[1];
    }
    if (!id || !label || !url) {
      return res.redirect('/amazon/settings?error=missing');
    }
    const { rows: maxOrd } = await amazonDb.query(
      `SELECT COALESCE(MAX(sort_order), 0)::int AS n FROM amazon_categories`
    );
    await amazonDb.query(
      `INSERT INTO amazon_categories (id, label, bestsellers_url, browse_node, feed_product_type, enabled, sort_order)
       VALUES ($1,$2,$3,$4,$5,true,$6)
       ON CONFLICT (id) DO UPDATE SET
         label = EXCLUDED.label,
         bestsellers_url = EXCLUDED.bestsellers_url,
         browse_node = COALESCE(EXCLUDED.browse_node, amazon_categories.browse_node),
         feed_product_type = COALESCE(EXCLUDED.feed_product_type, amazon_categories.feed_product_type),
         updated_at = now()`,
      [id, label, url, browse, feed, (maxOrd[0]?.n || 0) + 1]
    );
    res.redirect('/amazon/settings?saved=1');
  }
);

module.exports = router;
