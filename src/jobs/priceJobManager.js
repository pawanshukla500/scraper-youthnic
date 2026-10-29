'use strict';

const priceDb = require('../db/priceDb');
const logger = require('../utils/logger');
const { runPriceScrape } = require('../scraper/price-runner');
const { upsertTargetListings } = require('../utils/urgent-listing-parser');

class PriceJobManager {
  constructor() {
    this.activePromise = null;
    this.activeJobId = null;
    this.preview = null;
    this.previewAt = null;
    this.previewJobId = null;
  }

  setPreview(jobId, imageBase64) {
    if (!imageBase64) return;
    this.preview = imageBase64;
    this.previewAt = new Date().toISOString();
    this.previewJobId = Number(jobId);
  }

  getPreview(jobId) {
    const id = Number(jobId);
    if (!this.preview || this.previewJobId !== id) return null;
    return { image: this.preview, at: this.previewAt, status: 'ok' };
  }

  clearPreview() {
    this.preview = null;
    this.previewAt = null;
    this.previewJobId = null;
  }

  async hasActiveJob() {
    await priceDb.ensureSchema();
    const { rows } = await priceDb.query(
      `SELECT id FROM price_scrape_jobs
       WHERE status IN ('queued','running','awaiting_otp')
       ORDER BY id DESC LIMIT 1`
    );
    return rows[0] || null;
  }

  async hasJobToday() {
    await priceDb.ensureSchema();
    const { rows } = await priceDb.query(
      `SELECT id, status FROM price_scrape_jobs
       WHERE scrape_date = CURRENT_DATE
       ORDER BY id DESC LIMIT 1`
    );
    return rows[0] || null;
  }

  /**
   * Start price scrape (writes to PRICE_DATABASE_URL / local Hostinger Postgres).
   * - force=true: overwrite ALL prices for today (explicit Force / daily cron)
   * - force=false: only missing + error rows (default Start / Retry)
   * - targetListings: array of { listing_id, fsn, sku } for urgent / custom priority scraping
   */
  async startPriceScrape({ triggeredBy = 'ui', force = false, targetListings = null } = {}) {
    await priceDb.ensureSchema();
    const jobManager = require('./jobManager');
    const { assertCanStartScrape } = require('../utils/resources');
    let offerRunning = false;
    try {
      const offerActive = await jobManager.hasActiveJob();
      offerRunning = Boolean(offerActive);
    } catch (_) {
      /* office DB may be offline — price scrape can still run on Neon */
    }
    assertCanStartScrape('price', { offerRunning });

    let readyTargetListings = null;
    if (Array.isArray(targetListings) && targetListings.length > 0) {
      readyTargetListings = await upsertTargetListings(targetListings);
      if (!readyTargetListings.length) {
        throw new Error('No valid listings found in urgent list');
      }
      logger.info(
        { count: readyTargetListings.length, triggeredBy },
        'Urgent price scrape prepared with target listings'
      );
    }

    const active = await this.hasActiveJob();
    const todayJob = await this.hasJobToday();
    const rescrapeAll = force === true || Boolean(readyTargetListings);

    if (active) {
      logger.warn(
        { jobId: active.id, triggeredBy, force: rescrapeAll },
        'Override — cancelling previous price scrape'
      );
      await priceDb.query(
        `UPDATE price_scrape_jobs
         SET status = 'cancelled',
             error_message = 'Superseded by same-day override',
             finished_at = now()
         WHERE id = $1 AND status IN ('queued','running','awaiting_otp')`,
        [active.id]
      );
      // Wait for previous Chromium session to close before launching another
      const previous = this.activePromise;
      this.activeJobId = null;
      this.activePromise = null;
      if (previous) {
        try {
          await Promise.race([
            previous.catch(() => null),
            new Promise((r) => setTimeout(r, 45_000)),
          ]);
        } catch (_) {
          /* ignore */
        }
      } else {
        await new Promise((r) => setTimeout(r, 1500));
      }
    } else if (rescrapeAll && todayJob) {
      logger.info(
        { previousJobId: todayJob.id, triggeredBy },
        'Force price re-run — overwriting today prices'
      );
    } else if (todayJob) {
      logger.info(
        { previousJobId: todayJob.id, triggeredBy },
        'Resume price scrape — missing/error rows only'
      );
    }

    // Manual Retry failed / Force: reset attempt caps so those listings can be tried again
    if (rescrapeAll || /retry/i.test(String(triggeredBy || ''))) {
      try {
        if (rescrapeAll) {
          await priceDb.query(
            `UPDATE listing_selling_prices SET attempt_count = 0 WHERE price_date = CURRENT_DATE`
          );
        } else {
          await priceDb.query(
            `UPDATE listing_selling_prices
             SET attempt_count = 0
             WHERE price_date = CURRENT_DATE
               AND selling_price IS NULL
               AND status IN ('error','unavailable')`
          );
        }
        logger.info({ triggeredBy, force: rescrapeAll }, 'Reset price attempt_count for retry');
      } catch (err) {
        logger.warn({ err: err.message }, 'Could not reset price attempt_count');
      }
    }

    const { rows } = await priceDb.query(
      `INSERT INTO price_scrape_jobs (status, triggered_by)
       VALUES ('queued', $1)
       RETURNING id`,
      [triggeredBy]
    );
    const jobId = rows[0].id;
    this.activeJobId = jobId;
    this.clearPreview();

    this.activePromise = runPriceScrape(jobId, { force: rescrapeAll, targetListings: readyTargetListings })
      .catch(async (err) => {
        logger.error({ err: err.message, jobId }, 'Price scrape crashed');
        await priceDb.query(
          `UPDATE price_scrape_jobs
           SET status = 'failed', error_message = $1, finished_at = now()
           WHERE id = $2 AND status IN ('queued','running','awaiting_otp')`,
          [err.message, jobId]
        );
      })
      .finally(() => {
        if (this.activeJobId === jobId) {
          this.activeJobId = null;
          this.activePromise = null;
        }
        // Keep last preview briefly for debugging after finish
      });

    return jobId;
  }

  async stopPriceScrape() {
    const active = await this.hasActiveJob();
    if (!active) return null;
    await priceDb.query(
      `UPDATE price_scrape_jobs SET status = 'cancelled', finished_at = now()
       WHERE id = $1 AND status IN ('queued','running','awaiting_otp')`,
      [active.id]
    );
    return active.id;
  }

  async getJob(jobId) {
    await priceDb.ensureSchema();
    const { rows } = await priceDb.query(`SELECT * FROM price_scrape_jobs WHERE id = $1`, [jobId]);
    return rows[0] || null;
  }

  async recentJobs(limit = 10) {
    await priceDb.ensureSchema();
    const { rows } = await priceDb.query(
      `SELECT * FROM price_scrape_jobs ORDER BY id DESC LIMIT $1`,
      [limit]
    );
    return rows;
  }

  async getLogs(jobId, afterId = 0) {
    await priceDb.ensureSchema();
    const { rows } = await priceDb.query(
      `SELECT id, level, message, created_at
       FROM price_scrape_job_logs
       WHERE job_id = $1 AND id > $2
       ORDER BY id ASC
       LIMIT 200`,
      [jobId, afterId]
    );
    return rows;
  }
}

module.exports = new PriceJobManager();
