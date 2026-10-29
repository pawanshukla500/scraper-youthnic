'use strict';

const myntraDb = require('../db/myntraDb');
const logger = require('../utils/logger');
const { DEFAULT_START_URL, resolveCategories, runMyntraScrape } = require('../scraper/myntra/runner');

class MyntraJobManager {
  constructor() {
    this.activePromise = null;
    this.activeJobId = null;
  }

  async hasActiveJob() {
    await myntraDb.ensureSchema();
    const { rows } = await myntraDb.query(
      `SELECT id FROM myntra_scrape_jobs
       WHERE status IN ('queued','running')
       ORDER BY id DESC LIMIT 1`
    );
    return rows[0] || null;
  }

  async startScrape({
    triggeredBy = 'ui',
    startUrl = null,
    categoryIds = [],
    categories = null,
    maxPages = null,
    maxProducts = null,
    delayMs = null,
    sendWeeklyReport = false,
    force = false,
  } = {}) {
    await myntraDb.ensureSchema();
    const active = await this.hasActiveJob();
    if (active && !force) {
      const err = new Error(`Myntra scrape already running (job #${active.id})`);
      err.code = 'ALREADY_RUNNING';
      throw err;
    }
    if (active && force) {
      await myntraDb.query(
        `UPDATE myntra_scrape_jobs
         SET status = 'cancelled', error_message = 'Superseded', finished_at = now()
         WHERE id = $1 AND status IN ('queued','running')`,
        [active.id]
      );
      if (this.activePromise) {
        await Promise.race([
          this.activePromise.catch(() => null),
          new Promise((resolve) => setTimeout(resolve, 30_000)),
        ]);
      }
    }

    const resolvedCategories = await resolveCategories({
      categories,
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

    this.activeJobId = jobId;
    this.activePromise = runMyntraScrape({
      jobId,
      categories: resolvedCategories,
      startUrl,
      maxPages,
      maxProducts,
      delayMs,
      sendWeeklyReport,
    })
      .catch((err) => {
        logger.error({ err: err.message, jobId }, 'Myntra scrape failed');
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
    await myntraDb.ensureSchema();
    const { rows } = await myntraDb.query(`SELECT * FROM myntra_scrape_jobs WHERE id = $1`, [
      jobId,
    ]);
    return rows[0] || null;
  }

  async getJobLogs(jobId, afterId = 0) {
    await myntraDb.ensureSchema();
    const { rows } = await myntraDb.query(
      `SELECT id, level, message, created_at
       FROM myntra_scrape_job_logs
       WHERE job_id = $1 AND id > $2
       ORDER BY id ASC
       LIMIT 300`,
      [jobId, afterId]
    );
    return rows;
  }

  async recentJobs(limit = 15) {
    await myntraDb.ensureSchema();
    const { rows } = await myntraDb.query(
      `SELECT id, status, scrape_date, mode, category_id, category_ids, total, processed,
              ok_count, fail_count, error_message, triggered_by, started_at, finished_at, report_sent_at
       FROM myntra_scrape_jobs
       ORDER BY id DESC
       LIMIT $1`,
      [Math.min(Math.max(Number(limit) || 15, 1), 100)]
    );
    return rows;
  }
}

module.exports = new MyntraJobManager();
