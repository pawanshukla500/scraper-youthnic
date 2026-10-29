'use strict';

const reviewsDb = require('../db/reviewsDb');
const logger = require('../utils/logger');
const { runReviewScrape } = require('../scraper/reviews/runner');

class ReviewsJobManager {
  constructor() {
    this.activePromise = null;
    this.activeJobId = null;
  }

  async hasActiveJob() {
    await reviewsDb.ensureSchema();
    const { rows } = await reviewsDb.query(
      `SELECT id, marketplace FROM review_scrape_jobs
        WHERE status IN ('queued','running')
        ORDER BY id DESC LIMIT 1`
    );
    return rows[0] || null;
  }

  async startScrape({
    marketplace,
    identifiers,
    lookbackDays = 20,
    maxPages = 10,
    triggeredBy = 'ui',
    force = false,
    purgePrevious = false,
  } = {}) {
    if (!['flipkart', 'amazon'].includes(String(marketplace || '').toLowerCase())) {
      const err = new Error(`Invalid marketplace: ${marketplace}`);
      err.status = 400;
      throw err;
    }
    await reviewsDb.ensureSchema();
    const mp = String(marketplace).toLowerCase();

    const active = await this.hasActiveJob();
    if (active && !force) {
      const err = new Error(`Reviews scrape already running (job #${active.id}, marketplace=${active.marketplace})`);
      err.code = 'ALREADY_RUNNING';
      err.status = 409;
      err.jobId = active.id;
      throw err;
    }
    if (active && force) {
      await reviewsDb.query(
        `UPDATE review_scrape_jobs
            SET status = 'cancelled', error_message = 'Superseded', finished_at = now()
          WHERE id = $1 AND status IN ('queued','running')`,
        [active.id]
      );
      if (this.activePromise) {
        await Promise.race([
          this.activePromise.catch(() => null),
          new Promise((r) => setTimeout(r, 30_000)),
        ]);
      }
    }

    const { rows } = await reviewsDb.query(
      `INSERT INTO review_scrape_jobs
         (marketplace, status, identifiers, total, processed, ok_count, fail_count,
          lookback_days, max_pages, triggered_by)
       VALUES ($1, 'queued', $2::jsonb, 0, 0, 0, 0, $3, $4, $5)
       RETURNING id`,
      [mp, JSON.stringify(Array.isArray(identifiers) ? identifiers : []), lookbackDays, maxPages, triggeredBy]
    );
    const jobId = rows[0].id;
    this.activeJobId = jobId;
    this.activePromise = runReviewScrape({ jobId, marketplace: mp, identifiers, lookbackDays, maxPages, purgePrevious })
      .catch((err) => {
        logger.error({ err: err.message, jobId }, 'Review scrape failed');
      })
      .finally(() => {
        if (this.activeJobId === jobId) {
          this.activeJobId = null;
          this.activePromise = null;
        }
      });

    return jobId;
  }

  async getJob(jobId) {
    await reviewsDb.ensureSchema();
    const { rows } = await reviewsDb.query(
      `SELECT * FROM review_scrape_jobs WHERE id = $1`,
      [jobId]
    );
    return rows[0] || null;
  }

  async getJobLogs(jobId, afterId = 0) {
    await reviewsDb.ensureSchema();
    const { rows } = await reviewsDb.query(
      `SELECT id, level, message, created_at
         FROM review_scrape_job_logs
        WHERE job_id = $1 AND id > $2
        ORDER BY id ASC LIMIT 200`,
      [jobId, afterId]
    );
    return rows;
  }

  async listRecentJobs({ limit = 20, marketplace = null } = {}) {
    await reviewsDb.ensureSchema();
    const params = [];
    const where = [];
    if (marketplace) {
      params.push(marketplace);
      where.push(`marketplace = $${params.length}`);
    }
    params.push(Math.min(limit, 100));
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const { rows } = await reviewsDb.query(
      `SELECT id, marketplace, status, total, processed, ok_count, fail_count,
              lookback_days, max_pages, triggered_by, error_message,
              started_at, finished_at
         FROM review_scrape_jobs
         ${whereSql}
         ORDER BY id DESC
         LIMIT $${params.length}`,
      params
    );
    return rows;
  }

  async stopJob(jobId) {
    if (!jobId) return { ok: true };
    await reviewsDb.ensureSchema();
    await reviewsDb.query(
      `UPDATE review_scrape_jobs
          SET status = 'cancelled', error_message = COALESCE(error_message,'Stopped by user'),
              finished_at = now()
        WHERE id = $1 AND status IN ('queued','running')`,
      [jobId]
    );
    return { ok: true, jobId };
  }
}

module.exports = new ReviewsJobManager();
