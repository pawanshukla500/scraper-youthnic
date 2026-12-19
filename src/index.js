'use strict';

const path = require('path');
const express = require('express');
const cookieParser = require('cookie-parser');
const config = require('./config');
const logger = require('./utils/logger');

process.on('uncaughtException', (err) => {
  logger.error({ err: err?.message || err, stack: err?.stack }, 'Uncaught exception caught');
});

process.on('unhandledRejection', (reason) => {
  logger.error({ reason: reason?.message || reason }, 'Unhandled rejection caught');
});
const auth = require('./utils/auth');
const settings = require('./utils/settings');
const apiRoutes = require('./routes/api');
const uiRoutes = require('./routes/ui');
const desktopRoutes = require('./routes/desktop');
const desktopAdminRoutes = require('./routes/desktopAdmin');
const {
  PLATFORM,
  MARKETPLACES,
  GLOBAL_NAV,
  pathMatches,
  isNavActive,
  marketplaceOpenByDefault,
} = require('./config/marketplaces');

const app = express();
const localDevSafeMode =
  String(process.env.LOCAL_DEV_SAFE_MODE || 'false').toLowerCase() === 'true';

// Health must stay dependency-free so probes respond even when Postgres is offline.
app.get('/healthz', (_req, res) => {
  res.json({ ok: true });
});

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.set('trust proxy', 1);

app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ extended: false, limit: '15mb' }));
app.use(cookieParser());
app.use(express.static(path.join(__dirname, '..', 'public')));
app.use('/auth-app', express.static(path.join(__dirname, '..', 'auth-app', 'dist')));
app.get('/auth-app/*', (req, res, next) => {
  const indexHtml = path.join(__dirname, '..', 'auth-app', 'dist', 'index.html');
  res.sendFile(indexHtml, (err) => {
    if (err) next();
  });
});

app.use(async (req, res, next) => {
  const session = auth.readSession(req);
  req.user = null;
  req.isAuthenticated = false;
  if (session?.uid) {
    try {
      const user = await auth.findById(session.uid);
      if (user) {
        req.user = user;
        req.isAuthenticated = true;
      }
    } catch (_) {
      /* db may not be ready during migrate */
    }
  }
  if (
    !req.user &&
    localDevSafeMode &&
    config.isDev &&
    String(process.env.LOCAL_DEV_PREVIEW_AUTH || 'false').toLowerCase() === 'true' &&
    ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket?.remoteAddress)
  ) {
    try {
      const previewUser = await auth.findByEmail(process.env.ADMIN_EMAIL || '');
      if (previewUser?.role === 'admin') {
        req.user = previewUser;
        req.isAuthenticated = true;
      }
    } catch (_) {
      /* preview auth remains disabled when the admin record is unavailable */
    }
  }
  res.locals.isAuthenticated = req.isAuthenticated;
  res.locals.currentUser = req.user;
  res.locals.currentPath = req.path || '/';
  res.locals.hideSidebar = false;
  res.locals.platform = PLATFORM;
  res.locals.marketplaces = MARKETPLACES;
  res.locals.globalNav = GLOBAL_NAV;
  res.locals.pathMatches = pathMatches;
  res.locals.isNavActive = isNavActive;
  res.locals.marketplaceOpenByDefault = marketplaceOpenByDefault;
  try {
    const creds = await settings.getSellerCredentials();
    res.locals.flipkartEmail = creds.email || config.flipkartEmail;
  } catch (_) {
    res.locals.flipkartEmail = config.flipkartEmail;
  }
  next();
});

app.use('/api/desktop', desktopRoutes);
app.use('/api/desktop-admin', desktopAdminRoutes);
app.use('/api', apiRoutes);
app.use('/', uiRoutes);

app.use((err, _req, res, _next) => {
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    return res.status(400).json({ error: 'Invalid JSON body' });
  }
  logger.error({ err }, 'Unhandled error');
  if (res.headersSent) return;
  res.status(500).json({ error: 'Internal server error' });
});

async function boot() {
  try {
    const { bootCleanup, isSmallVps, isLargeVps, totalRamMb } = require('./utils/vps');
    await bootCleanup();
    if (isLargeVps()) {
      logger.info(
        { totalRamMb: totalRamMb(), cpus: require('os').cpus().length },
        'Running on Hostinger KVM 2-class profile (8 GB / 2+ vCPU)'
      );
    } else if (isSmallVps()) {
      logger.info({ totalRamMb: totalRamMb(), cpus: require('os').cpus().length }, 'Running on small VPS profile');
    }
  } catch (err) {
    logger.warn({ err: err.message }, 'Boot cleanup skipped');
  }

  if (localDevSafeMode) {
    logger.warn(
      'LOCAL_DEV_SAFE_MODE=true — boot migrations, seeds, schedulers, resume, and sync are disabled'
    );
  }

  if (!localDevSafeMode) {
    try {
      const db = require('./db');
      await db.ensureAppSchema();
    } catch (err) {
      logger.warn({ err: err.message }, 'Could not init app DB schema (users/settings)');
    }

    try {
      const offerDb = require('./db/offerDb');
      await offerDb.ensureSchema();
      logger.info(
        { offerDb: offerDb.isRemote ? 'neon' : 'local' },
        'Offer database ready'
      );
    } catch (err) {
      logger.warn({ err: err.message }, 'Could not init offer DB schema');
    }

    try {
      const priceDb = require('./db/priceDb');
      await priceDb.ensureSchema();
      logger.info(
        { priceDb: priceDb.isRemote ? 'neon' : 'local' },
        'Price database ready'
      );
    } catch (err) {
      logger.warn({ err: err.message }, 'Could not init price DB schema (check PRICE_DATABASE_URL)');
    }

    try {
      const amazonDb = require('./db/amazonDb');
      if (amazonDb.enabled) {
        await amazonDb.ensureSchema();
        logger.info({ target: 'db.prisma.io' }, 'Amazon Prisma DB ready');
      } else {
        logger.info('Amazon scrape disabled (AMAZON_DATABASE_URL not set)');
      }
    } catch (err) {
      logger.warn({ err: err.message }, 'Could not init Amazon Prisma DB schema');
    }

    try {
      const myntraDb = require('./db/myntraDb');
      await myntraDb.ensureSchema();
      logger.info({ target: 'hostinger-local' }, 'Myntra DB ready');
    } catch (err) {
      logger.warn({ err: err.message }, 'Could not init Myntra DB schema');
    }

    try {
      const reviewsDb = require('./db/reviewsDb');
      await reviewsDb.ensureSchema();
      logger.info({ target: 'hostinger-local' }, 'Reviews DB ready');
    } catch (err) {
      logger.warn({ err: err.message }, 'Could not init Reviews DB schema');
    }

    try {
      const amazonAsinDb = require('./db/amazonAsinDb');
      await amazonAsinDb.ensureSchema();
      logger.info({ target: 'hostinger-local' }, 'Amazon ASIN DB ready');
    } catch (err) {
      logger.warn({ err: err.message }, 'Could not init Amazon ASIN DB schema');
    }

    try {
      await auth.ensureSeedAdmin();
    } catch (err) {
      logger.warn({ err: err.message }, 'Could not seed admin (run migrations if needed)');
    }

    try {
      await settings.ensureSettingsSeeded();
      const creds = await settings.getSellerCredentials({ fresh: true });
      logger.info({ email: creds.email }, 'Seller credentials loaded from settings/DB');
    } catch (err) {
      logger.warn({ err: err.message }, 'Could not seed/load seller settings');
    }
  }
  const host = process.env.BIND_HOST || '0.0.0.0';
  app.listen(config.port, host, async () => {
    const os = require('os');
    const nets = os.networkInterfaces();
    const lanIps = [];
    for (const list of Object.values(nets)) {
      for (const net of list || []) {
        if (net.family === 'IPv4' && !net.internal) lanIps.push(net.address);
      }
    }

    let email = config.flipkartEmail;
    try {
      email = (await settings.getSellerCredentials()).email || email;
    } catch (_) {
      /* ignore */
    }

    logger.info(
      {
        port: config.port,
        host,
        env: config.nodeEnv,
        email,
        headless: config.scraperHeadless,
        lanUrls: lanIps.map((ip) => `http://${ip}:${config.port}`),
      },
      'Flipkart offer scraper listening (LAN-accessible)'
    );

    if (lanIps.length) {
      console.log('\n  Share with team on the same Wi‑Fi/LAN:');
      for (const ip of lanIps) {
        console.log(`    http://${ip}:${config.port}`);
      }
      console.log('');
    }

    if (!localDevSafeMode) {
      try {
        require('./utils/scheduler').startDailyScheduler();
      } catch (err) {
        logger.warn({ err: err.message }, 'Failed to start daily scheduler');
      }

      // After OOM/restart: continue incomplete offer/price scrapes until done
      setTimeout(() => {
        const { resumeIncompleteScrapesOnBoot } = require('./utils/resumeIncomplete');
        resumeIncompleteScrapesOnBoot()
          .then((r) => logger.info({ r }, 'Boot incomplete-scrape check done'))
          .catch((err) => logger.warn({ err: err.message }, 'Boot resume failed'));
      }, 5_000);

      // Non-blocking: office DB may be offline overnight
      setImmediate(() => {
        const { runPriceDbSyncCycle } = require('./scraper/sync-price-db');
        const { runOfferDbSyncCycle } = require('./scraper/sync-offer-db');
        Promise.all([runOfferDbSyncCycle(), runPriceDbSyncCycle()])
          .then(([offers, prices]) => logger.info({ offers, prices }, 'Startup Neon ↔ office sync'))
          .catch((err) => logger.warn({ err: err.message }, 'Startup sync skipped'));
      });
    }
  });
}

boot();
