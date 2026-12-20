'use strict';

/**
 * Remote web-dashboard job queue claimer (Protocol §8): the
 * FOR UPDATE SKIP LOCKED claim logic extracted from server.js into a
 * testable module. Claims stamp claimed_by_device/claimed_at so a crashed
 * device can re-queue its own orphaned 'running' rows on next boot.
 * Table/column identifiers below are fixed constants, never user input.
 */

const JOB_TABLES = [
  {
    key: 'offers',
    target: 'primary',
    table: 'scrape_jobs',
    label: 'Offer Scrape',
    columns: 'id, triggered_by, options',
    runArgs: (job) => ({
      skipToday: job.options?.skipToday !== undefined ? Boolean(job.options.skipToday) : false,
      maxOffers: Number(job.options?.maxOffers) || 0,
      existingJobId: job.id,
    }),
  },
  {
    key: 'prices',
    target: 'price',
    table: 'price_scrape_jobs',
    label: 'Price Scrape',
    columns: 'id, triggered_by, options',
    runArgs: (job) => ({
      forceAll: Boolean(job.options?.forceAll),
      targetListings: Array.isArray(job.options?.targetListings) ? job.options.targetListings : null,
      existingJobId: job.id,
    }),
  },
  {
    key: 'recall',
    target: 'primary',
    table: 'recall_scrape_jobs',
    label: 'FBF Recall',
    columns: 'id, triggered_by',
    runArgs: (job) => ({ existingJobId: job.id, triggeredBy: job.triggered_by || 'web-dashboard' }),
  },
  {
    key: 'activeListings',
    target: 'offer',
    table: 'active_listing_jobs',
    label: 'Active Listings',
    columns: 'id, triggered_by',
    runArgs: (job) => ({ existingJobId: job.id, triggeredBy: job.triggered_by || 'web-dashboard' }),
  },
  {
    key: 'amazon',
    target: 'primary',
    table: 'amazon_asin_scrape_jobs',
    label: 'Amazon ASIN',
    columns: 'id, asins, options, triggered_by',
    runArgs: (job) => ({ existingJobId: job.id, asins: job.asins, options: job.options, triggeredBy: job.triggered_by || 'web-dashboard' }),
  },
  {
    key: 'reviews',
    target: 'primary',
    table: 'review_scrape_jobs',
    label: 'Reviews',
    columns: 'id, marketplace, identifiers, lookback_days, max_pages, options, triggered_by',
    runArgs: (job) => ({
      existingJobId: job.id,
      marketplace: job.marketplace,
      identifiers: job.identifiers,
      lookbackDays: job.lookback_days,
      maxPages: job.max_pages,
      purgePrevious: Boolean(job.options?.purgePrevious),
      triggeredBy: job.triggered_by || 'web-dashboard',
    }),
  },
  {
    key: 'myntra',
    target: 'primary',
    table: 'myntra_scrape_jobs',
    label: 'Myntra',
    columns: 'id, start_url, category_id, category_ids, mode, max_pages, max_products, delay_ms, triggered_by',
    runArgs: (job) => ({
      existingJobId: job.id,
      startUrl: job.start_url,
      categoryIds: job.mode === 'manual' ? [] : job.category_ids,
      maxPages: job.max_pages,
      maxProducts: job.max_products,
      delayMs: job.delay_ms,
      triggeredBy: job.triggered_by || 'web-dashboard',
    }),
  },
];

/**
 * @param {object} deps { db, workers: {offers, prices, recall, activeListings, amazon, reviews, myntra}, log(level,msg), deviceId }
 */
function createQueueClaimer({ db, workers, log = () => {}, deviceId = null } = {}) {
  if (!db || typeof db.query !== 'function') throw new Error('createQueueClaimer requires a db with query()');
  if (!workers) throw new Error('createQueueClaimer requires workers');

  async function checkPendingJobs() {
    for (const spec of JOB_TABLES) {
      const worker = workers[spec.key];
      if (!worker || worker.isRunning) continue;
      const targetDb = typeof db.forTarget === 'function' ? db.forTarget(spec.target || 'primary') : db;
      let claim;
      try {
        claim = await targetDb.query(
          `UPDATE ${spec.table}
           SET status = 'running', started_at = now(), claimed_by_device = $1, claimed_at = now()
           WHERE id = (
             SELECT id FROM ${spec.table}
             WHERE status IN ('queued', 'pending')
             ORDER BY id ASC
             LIMIT 1
             FOR UPDATE SKIP LOCKED
           )
           RETURNING ${spec.columns}`,
          [deviceId]
        );
      } catch (err) {
        // Optional marketplace table might not be initialized yet in single/split DBs.
        if (err && err.code === '42P01') continue;
        throw err;
      }
      if (claim.rows.length > 0) {
        const job = claim.rows[0];
        log('info', `[INSTANT TRIGGER] Claimed queued ${spec.label} Job #${job.id}. Starting desktop scrape...`);
        Promise.resolve(worker.run(spec.runArgs(job))).catch((err) => {
          const msg = err && err.message ? err.message : (Array.isArray(err?.errors) ? err.errors.map((e) => e?.message || e?.code).filter(Boolean).join('; ') : String(err));
          log('error', `Remote ${spec.key} job failed: ${msg}`);
        });
      }
    }
  }

  /** Re-queue this device's orphaned running rows after a crash/restart. */
  async function requeueOrphans() {
    if (!deviceId) return 0;
    let total = 0;
    for (const spec of JOB_TABLES) {
      try {
        const targetDb = typeof db.forTarget === 'function' ? db.forTarget(spec.target || 'primary') : db;
        const res = await targetDb.query(
          `UPDATE ${spec.table}
           SET status = 'queued', claimed_by_device = NULL, claimed_at = NULL
           WHERE status = 'running' AND claimed_by_device = $1
           RETURNING id`,
          [deviceId]
        );
        total += res.rows.length;
        if (res.rows.length > 0) {
          log('warn', `Re-queued ${res.rows.length} orphaned ${spec.key} job(s) claimed by this device.`);
        }
      } catch (_) {
        // Table may not exist on a fresh database; the poller reports real errors.
      }
    }
    return total;
  }

  return { checkPendingJobs, requeueOrphans, JOB_TABLES };
}

module.exports = { createQueueClaimer, JOB_TABLES };
