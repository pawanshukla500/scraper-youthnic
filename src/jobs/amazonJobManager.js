'use strict';

const amazonDb = require('../db/amazonDb');
const logger = require('../utils/logger');
const { runAmazonTop50Scrape } = require('../scraper/amazon/runner');

class AmazonJobManager {
  constructor() {
    this.activePromise = null;
    this.activeJobId = null;
  }

  async hasActiveJob() {
    if (!amazonDb.enabled) return null;
    await amazonDb.ensureSchema();
    const { rows } = await amazonDb.query(
      `SELECT id FROM amazon_scrape_jobs
       WHERE status IN ('queued','running')
       ORDER BY id DESC LIMIT 1`
    );
    return rows[0] || null;
  }

  async startTop50Scrape({ triggeredBy = 'ui', categoryId = null, force = false } = {}) {
    if (!amazonDb.enabled) {
      throw new Error('AMAZON_DATABASE_URL is not configured');
    }
    await amazonDb.ensureSchema();

    const active = await this.hasActiveJob();
    if (active && !force) {
      const err = new Error(`Amazon scrape already running (job #${active.id})`);
      err.code = 'ALREADY_RUNNING';
      throw err;
    }
    if (active && force) {
      await amazonDb.query(
        `UPDATE amazon_scrape_jobs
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

    const { rows } = await amazonDb.query(
      `INSERT INTO amazon_scrape_jobs (status, scrape_date, category_id, triggered_by)
       VALUES ('queued', CURRENT_DATE, $1, $2)
       RETURNING id`,
      [categoryId || null, triggeredBy]
    );
    const jobId = rows[0].id;

    this.activeJobId = jobId;
    this.activePromise = runAmazonTop50Scrape({ jobId, categoryId })
      .catch((err) => {
        logger.error({ err: err.message, jobId }, 'Amazon Top-50 scrape failed');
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
    await amazonDb.ensureSchema();
    const { rows } = await amazonDb.query(`SELECT * FROM amazon_scrape_jobs WHERE id = $1`, [
      jobId,
    ]);
    return rows[0] || null;
  }

  async getJobLogs(jobId, afterId = 0) {
    await amazonDb.ensureSchema();
    const { rows } = await amazonDb.query(
      `SELECT id, level, message, created_at
       FROM amazon_scrape_job_logs
       WHERE job_id = $1 AND id > $2
       ORDER BY id ASC
       LIMIT 200`,
      [jobId, afterId]
    );
    return rows;
  }
}

module.exports = new AmazonJobManager();
