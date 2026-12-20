'use strict';

/**
 * After process restart / OOM: mark orphaned jobs failed and resume incomplete
 * offer + price scrapes for today so they continue until complete.
 */

const logger = require('./logger');

const PROCESS_START_TIME = new Date();

async function markOrphanedOfferJobs() {
  const offerDb = require('../db/offerDb');
  const { rowCount } = await offerDb.query(
    `UPDATE scrape_jobs
     SET status = 'failed',
         error_message = COALESCE(error_message, 'Interrupted — process restarted'),
         finished_at = COALESCE(finished_at, now())
     WHERE status IN ('running', 'awaiting_otp', 'cancelling')
       AND claimed_by_device IS NULL
       AND (started_at IS NULL OR started_at < $1)`,
    [PROCESS_START_TIME]
  );
  return rowCount || 0;
}

async function markOrphanedPriceJobs() {
  const priceDb = require('../db/priceDb');
  await priceDb.ensureSchema();
  const { rowCount } = await priceDb.query(
    `UPDATE price_scrape_jobs
     SET status = 'failed',
         error_message = COALESCE(error_message, 'Interrupted — process restarted'),
         finished_at = COALESCE(finished_at, now())
     WHERE status IN ('running', 'awaiting_otp')
       AND claimed_by_device IS NULL
       AND (started_at IS NULL OR started_at < $1)`,
    [PROCESS_START_TIME]
  );
  return rowCount || 0;
}

async function markOrphanedActiveListingJobs() {
  const offerDb = require('../db/offerDb');
  await offerDb.ensureSchema();
  const { rowCount } = await offerDb.query(
    `UPDATE active_listing_jobs
     SET status = 'failed',
         error_message = COALESCE(error_message, 'Interrupted — process restarted'),
         finished_at = COALESCE(finished_at, now())
     WHERE status IN ('running', 'awaiting_otp')
       AND claimed_by_device IS NULL
       AND (started_at IS NULL OR started_at < $1)`,
    [PROCESS_START_TIME]
  );
  return rowCount || 0;
}

async function activeListingsIncompleteToday() {
  const activeListingsJobManager = require('../jobs/activeListingsJobManager');
  return await activeListingsJobManager.checkRetryEligibility();
}

async function offersIncompleteToday() {
  const offerDb = require('../db/offerDb');
  const { rows } = await offerDb.query(
    `SELECT
       (SELECT COUNT(DISTINCT offer_id)::int
          FROM offer_listings WHERE scrape_date = CURRENT_DATE) AS done,
       (SELECT COALESCE(MAX(total_offers), 0)::int
          FROM scrape_jobs
         WHERE scrape_date = CURRENT_DATE
           AND COALESCE(total_offers, 0) > 0) AS queued,
       (SELECT id FROM scrape_jobs
         WHERE status IN ('queued','running','awaiting_otp','cancelling')
         ORDER BY id DESC LIMIT 1) AS active_id`
  );
  const done = rows[0]?.done || 0;
  const queued = rows[0]?.queued || 0;
  const activeId = rows[0]?.active_id || null;
  const incomplete = !activeId && queued > 0 && done < queued;
  return { done, queued, activeId, incomplete };
}

async function pricesIncompleteToday() {
  const priceDb = require('../db/priceDb');
  await priceDb.ensureSchema();
  const maxAttempts = priceDb.maxListingAttempts();
  const { rows } = await priceDb.query(
    `SELECT COUNT(*)::int AS pending
     FROM unique_listings u
     LEFT JOIN listing_selling_prices p
       ON p.listing_id = u.listing_id AND p.price_date = CURRENT_DATE
     WHERE p.id IS NULL
        OR (
          p.selling_price IS NULL
          AND p.status IN ('error','unavailable')
          AND COALESCE(p.attempt_count, 0) < $1
        )`,
    [maxAttempts]
  );
  const pending = rows[0]?.pending || 0;
  const { rows: jobRows } = await priceDb.query(
    `SELECT id, status, total, processed, ok_count, fail_count
     FROM price_scrape_jobs
     WHERE scrape_date = CURRENT_DATE
     ORDER BY id DESC LIMIT 1`
  );
  const lastJob = jobRows[0] || null;
  const { rows: activeRows } = await priceDb.query(
    `SELECT id FROM price_scrape_jobs
     WHERE status IN ('queued','running','awaiting_otp')
     ORDER BY id DESC LIMIT 1`
  );
  const activeId = activeRows[0]?.id || null;

  // Resume whenever today's catalog still has gaps (under attempt cap) and nothing is running.
  // Exhausted failures (attempt_count >= max) are ignored so cron won't loop forever.
  const incomplete =
    pending > 0 &&
    !activeId &&
    lastJob != null &&
    !['queued', 'running', 'awaiting_otp'].includes(lastJob.status);

  return { pending, lastJob, activeId, incomplete: Boolean(incomplete), maxAttempts };
}

/**
 * Call once after server listen. Safe to no-op when nothing pending.
 */
async function resumeIncompleteScrapesOnBoot() {
  if (process.env.RENDER || process.env.IS_RENDER || String(process.env.AUTO_RESUME_ON_BOOT || 'true').toLowerCase() === 'false') {
    logger.info('AUTO_RESUME_ON_BOOT=false — skip resume');
    return;
  }

  const desktopSchedule = require('./desktopSchedule');
  const execMode = await desktopSchedule.resolveExecutionMode().catch(() => ({ mode: 'vps' }));
  if (execMode && execMode.mode === 'desktop') {
    logger.info('Execution mode desktop — skipping VPS boot resume scrapes (desktop agent handles them)');
    return { skipped: true, reason: 'execution-mode-desktop' };
  }

  const orphanOffers = await markOrphanedOfferJobs().catch((e) => {
    logger.warn({ err: e.message }, 'Could not mark orphaned offer jobs');
    return 0;
  });
  const orphanPrices = await markOrphanedPriceJobs().catch((e) => {
    logger.warn({ err: e.message }, 'Could not mark orphaned price jobs');
    return 0;
  });
  const orphanActive = await markOrphanedActiveListingJobs().catch((e) => {
    logger.warn({ err: e.message }, 'Could not mark orphaned active listing jobs');
    return 0;
  });
  if (orphanOffers || orphanPrices || orphanActive) {
    logger.warn({ orphanOffers, orphanPrices, orphanActive }, 'Marked interrupted scrape jobs as failed');
  }

  await new Promise((r) => setTimeout(r, Number(process.env.AUTO_RESUME_DELAY_MS || 15000)));

  const jobManager = require('../jobs/jobManager');
  const priceJobManager = require('../jobs/priceJobManager');
  const activeListingsJobManager = require('../jobs/activeListingsJobManager');

  const offerState = await offersIncompleteToday().catch((e) => {
    logger.warn({ err: e.message }, 'offersIncompleteToday failed');
    return { incomplete: false };
  });

  if (offerState.incomplete) {
    logger.info(
      { done: offerState.done, queued: offerState.queued },
      'Boot resume: offer scrape incomplete — continuing remaining offers'
    );
    try {
      const jobId = await jobManager.startScrape({
        triggeredBy: 'boot:resume',
        force: true,
      });
      logger.info({ jobId }, 'Boot-resumed offer scrape');
      return { offers: jobId, prices: null };
    } catch (err) {
      logger.warn({ err: err.message }, 'Boot offer resume failed to start');
    }
  }

  if (await priceJobManager.hasActiveJob()) {
    return { offers: null, prices: null };
  }

  const priceState = await pricesIncompleteToday().catch((e) => {
    logger.warn({ err: e.message }, 'pricesIncompleteToday failed');
    return { incomplete: false };
  });

  if (priceState.incomplete) {
    logger.info(
      { pending: priceState.pending, lastJob: priceState.lastJob?.id },
      'Boot resume: price scrape incomplete — continuing missing/error rows'
    );
    try {
      const jobId = await priceJobManager.startPriceScrape({
        triggeredBy: 'boot:resume',
        force: false,
      });
      logger.info({ jobId }, 'Boot-resumed price scrape');
      return { offers: null, prices: jobId };
    } catch (err) {
      logger.warn({ err: err.message }, 'Boot price resume failed to start');
    }
  }

  const activeState = await activeListingsIncompleteToday().catch((e) => {
    logger.warn({ err: e.message }, 'activeListingsIncompleteToday failed');
    return { shouldRetry: false };
  });

  if (activeState.shouldRetry) {
    logger.info(
      activeState,
      'Boot resume: active listings missed or failed today — triggering scrape'
    );
    try {
      const jobId = await activeListingsJobManager.startJob({
        triggeredBy: 'boot:resume',
        force: true,
      });
      logger.info({ jobId }, 'Boot-resumed active listings scrape');
    } catch (err) {
      logger.warn({ err: err.message }, 'Boot active listings resume failed to start');
    }
  }

  return { offers: null, prices: null };
}

/**
 * Periodic check (cron): if today's scrapes unfinished and nothing running, kick resume.
 */
async function maybeResumeIncompleteDay() {
  if (String(process.env.AUTO_RESUME_INCOMPLETE || 'true').toLowerCase() === 'false') {
    return;
  }

  const desktopSchedule = require('./desktopSchedule');
  const execMode = await desktopSchedule.resolveExecutionMode().catch(() => ({ mode: 'vps' }));
  if (execMode && execMode.mode === 'desktop') {
    return;
  }

  const jobManager = require('../jobs/jobManager');
  const priceJobManager = require('../jobs/priceJobManager');
  const activeListingsJobManager = require('../jobs/activeListingsJobManager');

  if (await jobManager.hasActiveJob()) return;
  if (await priceJobManager.hasActiveJob()) return;

  const offerState = await offersIncompleteToday();
  if (offerState.incomplete) {
    logger.info(offerState, 'Periodic resume: offers incomplete');
    await jobManager.startScrape({ triggeredBy: 'cron:resume-incomplete', force: true });
    return;
  }

  const priceState = await pricesIncompleteToday();
  if (priceState.incomplete) {
    logger.info(
      { pending: priceState.pending, lastStatus: priceState.lastJob?.status },
      'Periodic resume: prices incomplete — continuing from last checkpoint'
    );
    await priceJobManager.startPriceScrape({
      triggeredBy: 'cron:resume-incomplete',
      force: false,
    });
    return;
  }

  // Active listings check: retry every 1 hour if missed or failed today
  const activeState = await activeListingsIncompleteToday().catch((e) => {
    logger.warn({ err: e.message }, 'Periodic activeListingsIncompleteToday failed');
    return { shouldRetry: false };
  });

  if (activeState.shouldRetry) {
    logger.info(
      activeState,
      'Periodic resume: Active listings missed/failed earlier (1-hour retry elapsed) — triggering retry'
    );
    try {
      const triggerTag = activeState.reason === 'scheduled_time_missed'
        ? 'cron:missed-day-recovery'
        : `cron:retry-1hr-attempt-${activeState.attemptNumber || 1}`;
      const jobId = await activeListingsJobManager.startJob({
        triggeredBy: triggerTag,
        force: true,
      });
      logger.info({ jobId, triggerTag }, 'Triggered active listings retry job');
    } catch (err) {
      logger.error({ err: err.message }, 'Periodic active listings retry failed to start');
    }
  }
}

module.exports = {
  resumeIncompleteScrapesOnBoot,
  maybeResumeIncompleteDay,
  offersIncompleteToday,
  pricesIncompleteToday,
  activeListingsIncompleteToday,
  markOrphanedOfferJobs,
  markOrphanedPriceJobs,
  markOrphanedActiveListingJobs,
};
