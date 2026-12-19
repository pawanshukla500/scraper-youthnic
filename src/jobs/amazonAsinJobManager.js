'use strict';

/**
 * Amazon ASIN Scraper Job Manager.
 * Orchestrates on-demand ASIN scrape jobs with live progress,
 * multi-worker pool, graceful stop, and persistent results.
 */

const amazonAsinDb = require('../db/amazonAsinDb');
const { scrapeSingleAsin } = require('../scraper/amazon/asinScraper');
const { launchBrowser, closeBrowser } = require('../scraper/browser');
const logger = require('../utils/logger');

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

class AmazonAsinJobManager {
  constructor() {
    this.activeJobId = null;
    this.activePromise = null;
    this.stopRequested = false;
  }

  async hasActiveJob() {
    await amazonAsinDb.ensureSchema();
    const { rows } = await amazonAsinDb.query(
      `SELECT id, status, total, processed, ok_count, fail_count, created_at, started_at
         FROM amazon_asin_scrape_jobs
        WHERE status IN ('queued', 'running')
        ORDER BY id DESC LIMIT 1`
    );
    return rows[0] || null;
  }

  async appendLog(jobId, level, message) {
    try {
      await amazonAsinDb.query(
        `INSERT INTO amazon_asin_scrape_job_logs (job_id, level, message) VALUES ($1, $2, $3)`,
        [jobId, level, String(message).slice(0, 4000)]
      );
    } catch (_) {
      /* ignore */
    }
    logger.info({ jobId, level }, message);
  }

  async startAsinScrape({
    asins,
    mode = 'fast',
    workers = 3,
    triggeredBy = 'ui',
    force = false,
  } = {}) {
    if (!Array.isArray(asins) || !asins.length) {
      const err = new Error('No valid ASINs provided');
      err.status = 400;
      throw err;
    }

    await amazonAsinDb.ensureSchema();

    const active = await this.hasActiveJob();
    if (active && !force) {
      const err = new Error(`An ASIN scrape is already in progress (Job #${active.id}).`);
      err.code = 'ALREADY_RUNNING';
      err.status = 409;
      err.jobId = active.id;
      throw err;
    }

    if (active && force) {
      await this.stopJob(active.id);
    }

    this.stopRequested = false;

    const { rows } = await amazonAsinDb.query(
      `INSERT INTO amazon_asin_scrape_jobs
         (status, total, processed, ok_count, fail_count, asins, options, triggered_by, started_at)
       VALUES ('running', $1, 0, 0, 0, $2::jsonb, $3::jsonb, $4, now())
       RETURNING id`,
      [
        asins.length,
        JSON.stringify(asins),
        JSON.stringify({ mode, workers: Math.min(Math.max(workers, 1), 6) }),
        triggeredBy,
      ]
    );

    const jobId = Number(rows[0].id);
    this.activeJobId = jobId;

    // Run in background without blocking API request
    this.activePromise = this.runScrape({ jobId, asins, mode, workers })
      .catch((err) => {
        logger.error({ jobId, err: err.message }, 'ASIN scrape runner error');
      })
      .finally(() => {
        if (this.activeJobId === jobId) {
          this.activeJobId = null;
          this.activePromise = null;
        }
      });

    return jobId;
  }

  async runScrape({ jobId, asins, mode = 'fast', workers = 3 }) {
    const numericJobId = Number(jobId);
    this.activeJobId = numericJobId;
    this.stopRequested = false;
    await this.appendLog(numericJobId, 'info', `Started scraping ${asins.length} ASINs in ${mode} mode with ${workers} workers`);

    let sharedBrowser = null;
    if (mode === 'browser') {
      try {
        sharedBrowser = await launchBrowser();
      } catch (err) {
        await this.appendLog(jobId, 'warn', `Could not launch browser for stealth mode: ${err.message}. Falling back to fast mode.`);
      }
    }

    let jobIndex = 0;
    let processed = 0;
    let okCount = 0;
    let failCount = 0;
    const workerCount = Math.min(Math.max(workers, 1), 5);

    const worker = async (workerId) => {
      while (jobIndex < asins.length) {
        if (this.stopRequested && this.activeJobId === numericJobId) {
          break;
        }

        const currentIndex = jobIndex++;
        const asin = asins[currentIndex];
        if (!asin) continue;

        try {
          // Polite randomized pause between requests
          await sleep(400 + Math.floor(Math.random() * 800));

          const res = await scrapeSingleAsin(asin, { mode, sharedBrowser });

          const isOk = res.status === 'ok';
          if (isOk) {
            okCount++;
          } else {
            failCount++;
          }

          // Insert into database
          await amazonAsinDb.query(
            `INSERT INTO amazon_asin_scrape_items (
               job_id, asin, title, brand, standard_price, maximum_retail_price,
               discount_amount, discount_percent, rating, review_count,
               availability, in_stock, bsr_rank, bsr_category, badges,
               bullet_points, color, material, manufacturer, product_url,
               image_url, status, error_message, scraped_at
             ) VALUES (
               $1, $2, $3, $4, $5, $6,
               $7, $8, $9, $10,
               $11, $12, $13, $14, $15::jsonb,
               $16::jsonb, $17, $18, $19, $20,
               $21, $22, $23, now()
             )`,
            [
              jobId,
              res.asin,
              res.title,
              res.brand,
              res.standard_price,
              res.maximum_retail_price,
              res.discount_amount,
              res.discount_percent,
              res.rating,
              res.review_count,
              res.availability,
              res.in_stock,
              res.bsr_rank,
              res.bsr_category,
              JSON.stringify(res.badges || []),
              JSON.stringify(res.bullet_points || []),
              res.color,
              res.material,
              res.manufacturer,
              res.product_url,
              res.image_url,
              res.status || 'ok',
              res.error_message || null,
            ]
          );

          processed++;

          const priceStr = res.standard_price != null ? `₹${res.standard_price}` : 'No price';
          await this.appendLog(
            jobId,
            isOk ? 'info' : 'warn',
            `[${processed}/${asins.length}] ASIN ${asin}: ${isOk ? priceStr : (res.error_message || 'Failed')}`
          );
        } catch (err) {
          processed++;
          failCount++;
          await amazonAsinDb.query(
            `INSERT INTO amazon_asin_scrape_items (
               job_id, asin, title, status, error_message, scraped_at
             ) VALUES ($1, $2, NULL, 'failed', $3, now())`,
            [jobId, asin, err.message]
          );
          await this.appendLog(jobId, 'error', `[${processed}/${asins.length}] ASIN ${asin} failed: ${err.message}`);
        }

        // Periodically update job stats in DB
        if (processed % 5 === 0 || processed === asins.length) {
          await amazonAsinDb.query(
            `UPDATE amazon_asin_scrape_jobs
                SET processed = $1, ok_count = $2, fail_count = $3
              WHERE id = $4`,
            [processed, okCount, failCount, jobId]
          );
        }
      }
    };

    try {
      const pool = [];
      for (let i = 0; i < workerCount; i++) {
        pool.push(worker(i + 1));
      }
      await Promise.all(pool);
    } finally {
      if (sharedBrowser) {
        try {
          await closeBrowser(sharedBrowser);
        } catch (_) {
          /* ignore */
        }
      }

      if (this.activeJobId === numericJobId) {
        this.activeJobId = null;
      }
      const aborted = this.stopRequested;
      const finalStatus = aborted ? 'cancelled' : failCount === asins.length ? 'failed' : 'completed';
      await amazonAsinDb.query(
        `UPDATE amazon_asin_scrape_jobs
            SET status = $1, processed = $2, ok_count = $3, fail_count = $4, finished_at = now()
          WHERE id = $5`,
        [finalStatus, processed, okCount, failCount, numericJobId]
      );

      await this.appendLog(
        numericJobId,
        'info',
        `Job ${finalStatus}. Processed ${processed}/${asins.length} (OK: ${okCount}, Failed: ${failCount})`
      );
    }
  }

  async stopJob(jobId) {
    this.stopRequested = true;
    await amazonAsinDb.query(
      `UPDATE amazon_asin_scrape_jobs
          SET status = 'cancelled', finished_at = now()
        WHERE id = $1 AND status IN ('queued', 'running')`,
      [jobId]
    );
    await this.appendLog(jobId, 'warn', 'Job cancelled by user.');
    return true;
  }

  async getJob(jobId) {
    await amazonAsinDb.ensureSchema();
    const { rows } = await amazonAsinDb.query(
      `SELECT * FROM amazon_asin_scrape_jobs WHERE id = $1`,
      [jobId]
    );
    return rows[0] || null;
  }

  async getJobItems(jobId, { limit = 200, offset = 0, search = '', status = null } = {}) {
    await amazonAsinDb.ensureSchema();
    const params = [jobId];
    const where = [`job_id = $1`];

    if (search) {
      params.push(`%${search}%`);
      where.push(`(asin ILIKE $${params.length} OR title ILIKE $${params.length} OR brand ILIKE $${params.length} OR availability ILIKE $${params.length})`);
    }

    if (status) {
      params.push(status);
      where.push(`status = $${params.length}`);
    }

    const countRes = await amazonAsinDb.query(
      `SELECT COUNT(*)::int AS count FROM amazon_asin_scrape_items WHERE ${where.join(' AND ')}`,
      params
    );
    const totalCount = countRes.rows[0]?.count || 0;

    params.push(Math.min(limit, 500));
    params.push(Math.max(offset, 0));
    const { rows } = await amazonAsinDb.query(
      `SELECT * FROM amazon_asin_scrape_items
        WHERE ${where.join(' AND ')}
        ORDER BY id ASC
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );

    return {
      items: rows,
      totalCount,
      limit,
      offset,
    };
  }

  async getAllJobItems(jobId) {
    await amazonAsinDb.ensureSchema();
    const { rows } = await amazonAsinDb.query(
      `SELECT * FROM amazon_asin_scrape_items
        WHERE job_id = $1
        ORDER BY id ASC`,
      [jobId]
    );
    return rows;
  }

  async getJobLogs(jobId, afterId = 0) {
    await amazonAsinDb.ensureSchema();
    const { rows } = await amazonAsinDb.query(
      `SELECT id, level, message, created_at
         FROM amazon_asin_scrape_job_logs
        WHERE job_id = $1 AND id > $2
        ORDER BY id ASC LIMIT 200`,
      [jobId, afterId]
    );
    return rows;
  }

  async listRecentJobs({ limit = 20 } = {}) {
    await amazonAsinDb.ensureSchema();
    const { rows } = await amazonAsinDb.query(
      `SELECT id, status, total, processed, ok_count, fail_count,
              options, triggered_by, error_message, created_at, started_at, finished_at
         FROM amazon_asin_scrape_jobs
        ORDER BY id DESC LIMIT $1`,
      [Math.min(limit, 100)]
    );
    return rows;
  }

  async deleteJob(jobId) {
    await amazonAsinDb.ensureSchema();
    await amazonAsinDb.query(`DELETE FROM amazon_asin_scrape_jobs WHERE id = $1`, [jobId]);
    return true;
  }
}

module.exports = new AmazonAsinJobManager();
