'use strict';

const EventEmitter = require('events');
const path = require('path');
const fs = require('fs');
const db = require('../db/db-client');
const { formatErrorMessage } = require('../utils/format-error');

function findRootSrc() {
  const candidates = [
    path.resolve(__dirname, '..', '..', '..', 'src'),
    path.resolve(__dirname, '..', '..', 'src'),
    path.resolve(process.cwd(), 'src'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, 'scraper', 'myntra', 'runner.js'))) return c;
  }
  return candidates[0];
}

const rootSrc = findRootSrc();
const { runMyntraScrape, resolveCategories, DEFAULT_START_URL } = require(path.join(rootSrc, 'scraper', 'myntra', 'runner'));

class MyntraWorker extends EventEmitter {
  constructor() {
    super();
    this.isRunning = false;
    this.shouldAbort = false;
    this.currentJobId = null;
    this._runSeq = 0;
  }

  log(level, message) {
    const entry = { level, message, timestamp: new Date().toISOString() };
    this.emit('log', entry);
    console.log(`[MYNTRA WORKER] [${level.toUpperCase()}] ${message}`);
  }

  async stop() {
    if (!this.isRunning || this.shouldAbort) return;
    this.log('warn', 'Myntra scraping cancellation requested...');
    this.shouldAbort = true;
    if (this.currentJobId) {
      try {
        await db.query(
          `UPDATE myntra_scrape_jobs SET status = 'cancelled', finished_at = now() WHERE id = $1 AND status <> 'cancelled'`,
          [this.currentJobId]
        );
      } catch (_) {}
    }
    this.emit('cancelled');
  }

  async run({
    startUrl = null,
    categoryIds = [],
    maxPages = null,
    maxProducts = null,
    delayMs = null,
    sendWeeklyReport = false,
    triggeredBy = 'desktop-worker',
    existingJobId = null
  } = {}) {
    if (this.isRunning) {
      throw new Error('Myntra scraper is already running.');
    }

    const myRunSeq = ++this._runSeq;
    this.isRunning = true;
    this.shouldAbort = false;

    try {
      this.log('info', 'Connecting to database and validating Myntra schema...');
      await db.ensureSchema();

      let resolvedCategories;
      let targetStartUrl = startUrl;

      if (existingJobId) {
        this.currentJobId = Number(existingJobId);
        const jobRow = await db.query(
          `SELECT start_url, category_ids, max_pages, max_products, delay_ms FROM myntra_scrape_jobs WHERE id = $1`,
          [this.currentJobId]
        );
        if (jobRow.rows.length) {
          const r = jobRow.rows[0];
          targetStartUrl = r.start_url || DEFAULT_START_URL;
          const rawCategories = Array.isArray(r.category_ids) ? r.category_ids : [];
          categoryIds = r.start_url
            ? rawCategories.filter((id) => String(id || '').trim().toLowerCase() !== 'manual')
            : rawCategories;
          maxPages = maxPages || r.max_pages;
          maxProducts = maxProducts || r.max_products;
          delayMs = delayMs || r.delay_ms;
        }
        this.log('info', `Claimed existing Myntra Job #${this.currentJobId}.`);
      } else {
        const insertRes = await db.query(
          `INSERT INTO myntra_scrape_jobs
             (status, scrape_date, start_url, category_ids, mode, max_pages, max_products, delay_ms, triggered_by)
           VALUES ('running', CURRENT_DATE, $1, $2::jsonb, 'category', $3, $4, $5, $6)
           RETURNING id`,
          [targetStartUrl || DEFAULT_START_URL, JSON.stringify(categoryIds), maxPages || 10, maxProducts || 500, delayMs || 1000, triggeredBy]
        );
        this.currentJobId = insertRes.rows[0].id;
        this.log('info', `Registered new Myntra Job #${this.currentJobId}.`);
      }

      if (this.shouldAbort) {
        if (this.currentJobId) {
          await db.query(`UPDATE myntra_scrape_jobs SET status = 'cancelled', finished_at = now() WHERE id = $1`, [this.currentJobId]);
        }
        return { status: 'cancelled' };
      }

      resolvedCategories = await resolveCategories({
        categoryIds,
        startUrl: targetStartUrl,
        maxPages: maxPages || 10,
        maxProducts: maxProducts || 500,
        delayMs: delayMs || 1000,
      });

      this.log('info', `Starting Myntra scrape for ${resolvedCategories.length} category/URL targets...`);

      const outcome = await runMyntraScrape({
        jobId: this.currentJobId,
        categories: resolvedCategories,
        startUrl: targetStartUrl,
        maxPages: maxPages || 10,
        maxProducts: maxProducts || 500,
        delayMs: delayMs || 1000,
        sendWeeklyReport,
        shouldAbort: () => this.shouldAbort,
      });

      if (this.shouldAbort) {
        this.log('warn', 'Myntra scrape aborted before completion.');
        return { ...(outcome || {}), aborted: true };
      }
      this.log('success', `Myntra scrape completed successfully.`);
      this.emit('complete', outcome);
      return outcome;
    } catch (err) {
      const errMsg = formatErrorMessage(err);
      this.log('error', `Myntra scraper error: ${errMsg}`);
      if (this.currentJobId) {
        try {
          await db.query(
            `UPDATE myntra_scrape_jobs SET status = 'failed', error_message = $1, finished_at = now() WHERE id = $2`,
            [errMsg, this.currentJobId]
          );
        } catch (_) {}
      }
      this.emit('error', err);
      throw err;
    } finally {
      if (this._runSeq === myRunSeq) {
        this.isRunning = false;
        this.currentJobId = null;
      }
    }
  }
}

module.exports = new MyntraWorker();
