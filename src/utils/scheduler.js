'use strict';

const cron = require('node-cron');
const logger = require('./logger');
const jobManager = require('../jobs/jobManager');
const priceJobManager = require('../jobs/priceJobManager');
const recallJobManager = require('../jobs/recallJobManager');
const myntraJobManager = require('../jobs/myntraJobManager');
const activeListingsJobManager = require('../jobs/activeListingsJobManager');
const { isLargeVps } = require('./vps');
const desktopSchedule = require('./desktopSchedule');

/**
 * Daily scrapes (09:00 offers, 11:00 prices, 23:00 recall, 06:00 active
 * listings, 01:00 myntra, Asia/Kolkata).
 *
 * Execution mode (Desktop Agent Protocol §5): when the effective mode is
 * `desktop` (the default), the Chromium-launching cron jobs below are NOT
 * registered here — the desktop agent runs them from the shared schedule.
 * Non-browser jobs (DB sync, retention) always stay. EXECUTION_MODE=vps
 * (env, wins over the setting) restores the legacy behavior exactly; when
 * the mode cannot be resolved at boot (no DB yet) registration fails open
 * to the legacy behavior.
 */
function browserCronExprs() {
  return {
    offerExpr: process.env.DAILY_CRON_EXPR || '0 9 * * *',
    priceExpr: process.env.PRICE_CRON_EXPR || '0 11 * * *',
    recallExpr: process.env.RECALL_CRON_EXPR || '0 23 * * *',
    myntraExpr: process.env.MYNTRA_CRON_EXPR || '0 1 * * *',
  };
}

function registerBrowserJobs(tz) {
  const { offerExpr, priceExpr, recallExpr, myntraExpr } = browserCronExprs();
  const large = isLargeVps();

  // Offer Scraping Cron (Disabled on VPS by default; performed via Desktop Tool)
  const enableOfferCron = String(process.env.ENABLE_OFFER_CRON || 'false').toLowerCase() === 'true';
  if (enableOfferCron) {
    cron.schedule(
      offerExpr,
      async () => {
        logger.info({ expr: offerExpr, tz }, 'Daily offer scrape triggered');
        try {
          const priceActive = await priceJobManager.hasActiveJob();
          if (priceActive && !large) {
            logger.warn(
              { priceJobId: priceActive.id },
              'Skipping offer cron — price scrape still running (small VPS)'
            );
            return;
          }
          if (priceActive && large) {
            logger.warn(
              { priceJobId: priceActive.id },
              'Offer cron starting while price job active — KVM 2 (8 GB) can handle overlap'
            );
          }
          const jobId = await jobManager.startScrape({
            triggeredBy: 'cron:daily-9am',
            force: true,
          });
          logger.info({ jobId }, 'Daily offer scrape job started');
        } catch (err) {
          logger.error({ err: err.message }, 'Daily offer scrape failed to start');
        }
      },
      { timezone: tz }
    );
    logger.info({ expr: offerExpr, tz }, 'Daily offer scrape scheduler registered (9 AM IST)');
  } else {
    logger.info('Daily offer scrape cron disabled (managed via Desktop Sync Tool)');
  }

  // Price Scraping Cron (Runs on VPS)
  if (String(process.env.ENABLE_PRICE_CRON || 'true').toLowerCase() !== 'false') {
    cron.schedule(
      priceExpr,
      async () => {
        logger.info({ expr: priceExpr, tz }, 'Daily selling-price scrape triggered');
        try {
          const offerActive = await jobManager.hasActiveJob();
          if (offerActive && !large) {
            logger.warn(
              { offerJobId: offerActive.id },
              'Skipping price cron — offer scrape still running (small VPS)'
            );
            return;
          }
          if (offerActive && large) {
            logger.warn(
              { offerJobId: offerActive.id },
              'Price cron starting while offer job active — KVM 2 (8 GB) can handle overlap'
            );
          }
          const jobId = await priceJobManager.startPriceScrape({
            triggeredBy: 'cron:daily-11am',
            force: true,
          });
          logger.info({ jobId }, 'Daily price scrape job started');
        } catch (err) {
          logger.error({ err: err.message }, 'Daily selling-price scrape failed to start');
        }
      },
      { timezone: tz }
    );
    logger.info({ expr: priceExpr, tz }, 'Daily selling-price scheduler registered (11 AM IST)');
  }

  if (String(process.env.ENABLE_RECALL_CRON || 'true').toLowerCase() !== 'false') {
    cron.schedule(
      recallExpr,
      async () => {
        logger.info({ expr: recallExpr, tz }, 'Daily recall scrape triggered');
        try {
          const [offerActive, priceActive] = await Promise.all([
            jobManager.hasActiveJob().catch(() => null),
            priceJobManager.hasActiveJob().catch(() => null),
          ]);
          if ((offerActive || priceActive) && !large) {
            logger.warn(
              {
                offerJobId: offerActive?.id || null,
                priceJobId: priceActive?.id || null,
              },
              'Skipping recall cron - another browser scrape is running on small VPS'
            );
            return;
          }
          const jobId = await recallJobManager.startRecallScrape({
            triggeredBy: 'cron:daily-11pm',
            force: false,
          });
          logger.info({ jobId }, 'Daily recall scrape job started');
        } catch (err) {
          logger.error({ err: err.message }, 'Daily recall scrape failed to start');
        }
      },
      { timezone: tz }
    );
    logger.info({ expr: recallExpr, tz }, 'Daily recall scrape scheduler registered (11 PM IST)');
  }

  const activeListingsExpr = process.env.ACTIVE_LISTINGS_CRON_EXPR || '0 6 * * *';
  if (String(process.env.ENABLE_ACTIVE_LISTINGS_CRON || 'true').toLowerCase() !== 'false') {
    cron.schedule(
      activeListingsExpr,
      async () => {
        logger.info({ expr: activeListingsExpr, tz }, 'Daily active listings scrape triggered');
        try {
          const jobId = await activeListingsJobManager.startJob({
            triggeredBy: 'cron:active-listings-6am',
            force: true,
          });
          logger.info({ jobId }, 'Daily active listings scrape job started');
        } catch (err) {
          logger.error({ err: err.message }, 'Daily active listings scrape failed to start');
        }
      },
      { timezone: tz }
    );
    logger.info({ expr: activeListingsExpr, tz }, 'Daily active listings scheduler registered (6 AM IST)');
  }

  if (String(process.env.ENABLE_MYNTRA_CRON || 'true').toLowerCase() !== 'false') {
    cron.schedule(
      myntraExpr,
      async () => {
        logger.info({ expr: myntraExpr, tz }, 'Daily Myntra selected-category scrape triggered');
        try {
          const jobId = await myntraJobManager.startScrape({
            triggeredBy: 'cron:myntra-daily',
            sendWeeklyReport: true,
            force: false,
          });
          logger.info({ jobId }, 'Daily Myntra scrape job started');
        } catch (err) {
          logger.error({ err: err.message }, 'Daily Myntra scrape failed to start');
        }
      },
      { timezone: tz }
    );
    logger.info({ expr: myntraExpr, tz }, 'Daily Myntra selected-category scheduler registered (1 AM IST)');
  }

  const resumeExpr = process.env.RESUME_INCOMPLETE_CRON_EXPR || '*/10 * * * *';
  if (
    enableOfferCron &&
    String(process.env.AUTO_RESUME_INCOMPLETE || 'false').toLowerCase() === 'true'
  ) {
    cron.schedule(
      resumeExpr,
      async () => {
        try {
          const { maybeResumeIncompleteDay } = require('./resumeIncomplete');
          await maybeResumeIncompleteDay();
        } catch (err) {
          logger.warn({ err: err.message }, 'Incomplete scrape auto-resume check failed');
        }
      },
      { timezone: tz }
    );
    logger.info({ expr: resumeExpr, tz }, 'Incomplete scrape auto-resume scheduler registered');
  }

  // Amazon Top-50 vertical scrape (Prisma DB) — default 10:00 IST
  if (
    String(process.env.ENABLE_AMAZON_CRON || 'true').toLowerCase() !== 'false' &&
    process.env.AMAZON_DATABASE_URL
  ) {
    const amazonExpr = process.env.AMAZON_CRON_EXPR || '0 6 * * *';
    cron.schedule(
      amazonExpr,
      async () => {
        logger.info({ expr: amazonExpr, tz }, 'Daily Amazon Top-50 scrape triggered');
        try {
          const amazonJobManager = require('../jobs/amazonJobManager');
          const jobId = await amazonJobManager.startTop50Scrape({
            triggeredBy: 'cron:amazon-top50',
            force: false,
          });
          logger.info({ jobId }, 'Amazon Top-50 scrape job started');
        } catch (err) {
          logger.error({ err: err.message }, 'Amazon Top-50 scrape failed to start');
        }
      },
      { timezone: tz }
    );
    logger.info({ expr: amazonExpr, tz }, 'Amazon Top-50 cron scheduled');
  }
  if (String(process.env.ENABLE_AMAZON_DOTD_CRON || 'true').toLowerCase() !== 'false') {
    const dotdExpr = process.env.AMAZON_DOTD_CRON_EXPR || '0 3 * * *';
    cron.schedule(
      dotdExpr,
      async () => {
        logger.info({ expr: dotdExpr, tz }, 'Daily Amazon DOTD scrape triggered');
        try {
          const { runDOTDScrape } = require('../scraper/amazon-dotd');
          await runDOTDScrape();
          logger.info('Amazon DOTD scrape job completed from cron');
        } catch (err) {
          logger.error({ err: err.message }, 'Amazon DOTD scrape failed');
        }
      },
      { timezone: tz }
    );
    logger.info({ expr: dotdExpr, tz }, 'Amazon DOTD cron scheduled (3 AM IST)');
  }

  // Flipkart & Amazon Reviews & Ratings Scraper — default 08:00 AM IST
  if (String(process.env.ENABLE_REVIEWS_CRON || 'true').toLowerCase() !== 'false') {
    const reviewsExpr = process.env.REVIEWS_CRON_EXPR || '0 8 * * *';
    cron.schedule(
      reviewsExpr,
      async () => {
        logger.info({ expr: reviewsExpr, tz }, 'Daily Reviews & Ratings scrape triggered');
        try {
          const reviewsJobManager = require('../jobs/reviewsJobManager');
          const reviewsDb = require('../db/reviewsDb');
          await reviewsDb.ensureSchema();

          // Collect all tracked products to refresh
          const tracked = await reviewsDb.listProducts({ limit: 500 });
          const amazonIds = tracked.filter((p) => p.marketplace === 'amazon').map((p) => p.identifier);
          const flipkartIds = tracked.filter((p) => p.marketplace === 'flipkart').map((p) => p.identifier);

          if (amazonIds.length) {
            await reviewsJobManager.startScrape({
              marketplace: 'amazon',
              identifiers: amazonIds,
              lookbackDays: 20,
              maxPages: 10,
              triggeredBy: 'cron:daily-reviews',
              force: false,
            });
            logger.info({ count: amazonIds.length }, 'Scheduled Amazon reviews scrape started');
          }

          if (flipkartIds.length) {
            await reviewsJobManager.startScrape({
              marketplace: 'flipkart',
              identifiers: flipkartIds,
              lookbackDays: 20,
              maxPages: 10,
              triggeredBy: 'cron:daily-reviews',
              force: false,
            });
            logger.info({ count: flipkartIds.length }, 'Scheduled Flipkart reviews scrape started');
          }
        } catch (err) {
          logger.error({ err: err.message }, 'Reviews daily cron failed to run');
        }
      },
      { timezone: tz }
    );
    logger.info({ expr: reviewsExpr, tz }, 'Reviews daily cron registered');
  }

  // BBD Day Wise Pricing Google Sheet Scraper — 11:45 PM night & 7:00 AM morning IST
  if (String(process.env.ENABLE_BBD_SHEET_CRON || 'true').toLowerCase() !== 'false') {
    const rawExpr = process.env.BBD_SHEET_CRON_EXPR || '45 23 * * *; 0 7 * * *';
    const expressions = rawExpr.split(/[;,|]/).map((s) => s.trim()).filter(Boolean);
    for (const bbdExpr of expressions) {
      cron.schedule(
        bbdExpr,
        async () => {
          logger.info({ expr: bbdExpr, tz }, 'Daily BBD Day Wise Pricing sheet scrape triggered');
          try {
            const bbdSheetJobManager = require('../jobs/bbdSheetJobManager');
            const active = await bbdSheetJobManager.hasActiveJob();
            if (active) {
              logger.warn({ activeJobId: active.id }, 'BBD Sheet job already active, skipping cron start');
              return;
            }
            const jobId = await bbdSheetJobManager.startJob({
              triggeredBy: `cron:bbd-sheet-${bbdExpr.replace(/\s+/g, '_')}`,
              force: false,
            });
            logger.info({ jobId, expr: bbdExpr }, 'Daily BBD Sheet price scrape job started');
          } catch (err) {
            logger.error({ err: err.message, expr: bbdExpr }, 'Daily BBD Sheet scrape failed to start');
          }
        },
        { timezone: tz }
      );
      logger.info({ expr: bbdExpr, tz }, 'BBD Day Wise Pricing sheet cron registered');
    }
  }
}

/** Non-browser jobs (DB sync, retention) — registered in every execution mode. */
function registerNonBrowserJobs(tz) {
  const syncExpr = process.env.PRICE_SYNC_CRON_EXPR || '*/15 * * * *';
  if (String(process.env.ENABLE_PRICE_SYNC_CRON || 'true').toLowerCase() !== 'false') {
    cron.schedule(
      syncExpr,
      async () => {
        try {
          const { runPriceDbSyncCycle } = require('../scraper/sync-price-db');
          const { runOfferDbSyncCycle } = require('../scraper/sync-offer-db');
          const prices = await runPriceDbSyncCycle();
          const offers = await runOfferDbSyncCycle();
          logger.info({ prices, offers }, 'Hostinger ↔ office sync cycle complete');
        } catch (err) {
          logger.warn({ err: err.message }, 'Hostinger ↔ office sync cycle failed');
        }
      },
      { timezone: tz }
    );
    logger.info({ expr: syncExpr, tz }, 'Hostinger ↔ office price+offer sync scheduler registered');
  }

  cron.schedule(
    process.env.RETENTION_CRON_EXPR || '15 3 * * *',
    async () => {
      try {
        const { cleanupOldLogs } = require('./retention');
        const myntraDb = require('../db/myntraDb');
        await cleanupOldLogs();
        await myntraDb.cleanupMyntraRetention(Number(process.env.MYNTRA_RETENTION_DAYS || 90));
      } catch (err) {
        logger.warn({ err: err.message }, 'Log retention failed');
      }
    },
    { timezone: tz }
  );
}

function startDailyScheduler() {
  if (String(process.env.ENABLE_DAILY_CRON || 'true').toLowerCase() === 'false') {
    logger.info('Daily cron disabled (ENABLE_DAILY_CRON=false)');
    return;
  }

  const tz = process.env.DAILY_CRON_TZ || 'Asia/Kolkata';
  registerNonBrowserJobs(tz);

  const envMode = desktopSchedule.resolveEnvExecutionMode();
  if (envMode === 'vps') {
    registerBrowserJobs(tz);
    return;
  }
  if (envMode === 'desktop') {
    logger.info('Execution mode desktop (env) — VPS browser cron jobs not registered; desktop agent runs them');
    return;
  }
  desktopSchedule
    .resolveExecutionMode()
    .then(({ mode }) => {
      if (mode === 'vps') {
        registerBrowserJobs(tz);
      } else {
        logger.info('Execution mode desktop — VPS browser cron jobs not registered; desktop agent runs them');
      }
    })
    .catch((err) => {
      logger.warn(
        { err: err.message },
        'Execution mode check failed — registering browser cron jobs (legacy behavior)'
      );
      registerBrowserJobs(tz);
    });
}

module.exports = { startDailyScheduler, registerBrowserJobs, registerNonBrowserJobs };
