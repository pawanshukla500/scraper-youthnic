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
    if (fs.existsSync(path.join(c, 'scraper', 'reviews', 'runner.js'))) return c;
  }
  return candidates[0];
}

const rootSrc = findRootSrc();
const { runReviewScrape, cleanIdentifiers } = require(path.join(rootSrc, 'scraper', 'reviews', 'runner'));

class ReviewsWorker extends EventEmitter {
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
    console.log(`[REVIEWS WORKER] [${level.toUpperCase()}] ${message}`);
  }

  async stop() {
    if (!this.isRunning || this.shouldAbort) return;
    this.log('warn', 'Reviews scraping cancellation requested...');
    this.shouldAbort = true;
    if (this.currentJobId) {
      try {
        await db.query(
          `UPDATE review_scrape_jobs SET status = 'cancelled', finished_at = now() WHERE id = $1 AND status <> 'cancelled'`,
          [this.currentJobId]
        );
      } catch (_) {}
    }
    this.emit('cancelled');
  }

  async run({
    marketplace = 'flipkart',
    identifiers = [],
    lookbackDays = 20,
    maxPages = 10,
    purgePrevious = false,
    triggeredBy = 'desktop-worker',
    existingJobId = null
  } = {}) {
    if (this.isRunning) {
      throw new Error('Reviews scraper is already running.');
    }

    const myRunSeq = ++this._runSeq;
    this.isRunning = true;
    this.shouldAbort = false;

    try {
      this.log('info', 'Connecting to database and validating Reviews schema...');
      await db.ensureSchema();

      let mp = String(marketplace || 'flipkart').toLowerCase();
      let targetIds = Array.isArray(identifiers) ? identifiers : [];
      let shouldPurge = Boolean(purgePrevious);

      if (existingJobId) {
        this.currentJobId = Number(existingJobId);
        const jobRow = await db.query(
          `SELECT marketplace, identifiers, lookback_days, max_pages, options FROM review_scrape_jobs WHERE id = $1`,
          [this.currentJobId]
        );
        if (jobRow.rows.length) {
          const r = jobRow.rows[0];
          mp = r.marketplace || mp;
          targetIds = r.identifiers || targetIds;
          lookbackDays = r.lookback_days || lookbackDays;
          maxPages = r.max_pages || maxPages;
          if (r.options && typeof r.options.purgePrevious === 'boolean') {
            shouldPurge = r.options.purgePrevious;
          }
        }
        this.log('info', `Claimed existing Reviews Job #${this.currentJobId} (${mp}).`);
      } else {
        let cleaned = cleanIdentifiers(targetIds, mp);
        if (!cleaned.length) {
          const recentRes = await db.query(
            `SELECT marketplace, identifiers, lookback_days, max_pages, options
             FROM review_scrape_jobs
             WHERE marketplace = $1 AND identifiers IS NOT NULL
             ORDER BY id DESC LIMIT 5`,
            [mp]
          );
          const fallbackRows = (recentRes.rows && recentRes.rows.length)
            ? recentRes.rows
            : ((await db.query(
                `SELECT marketplace, identifiers, lookback_days, max_pages, options
                 FROM review_scrape_jobs
                 WHERE identifiers IS NOT NULL
                 ORDER BY id DESC LIMIT 5`
              )).rows || []);
          for (const row of fallbackRows) {
            const candidateMp = row.marketplace || mp;
            const rawIds = Array.isArray(row.identifiers)
              ? row.identifiers
              : (typeof row.identifiers === 'string' ? (() => { try { return JSON.parse(row.identifiers); } catch (_) { return []; } })() : []);
            const candidateCleaned = cleanIdentifiers(rawIds, candidateMp);
            if (candidateCleaned.length) {
              mp = candidateMp;
              cleaned = candidateCleaned;
              lookbackDays = row.lookback_days || lookbackDays;
              maxPages = row.max_pages || maxPages;
              if (row.options && typeof row.options.purgePrevious === 'boolean') {
                shouldPurge = row.options.purgePrevious;
              }
              this.log('info', `Loaded ${cleaned.length} ${mp} identifier(s) from previous job for scheduled/manual run.`);
              break;
            }
          }
        }
        if (!cleaned.length) {
          throw new Error('No product identifiers provided for reviews scrape.');
        }
        const insertRes = await db.query(
          `INSERT INTO review_scrape_jobs
             (marketplace, status, identifiers, total, processed, ok_count, fail_count, lookback_days, max_pages, triggered_by)
           VALUES ($1, 'running', $2::jsonb, 0, 0, 0, 0, $3, $4, $5)
           RETURNING id`,
          [mp, JSON.stringify(cleaned), lookbackDays, maxPages, triggeredBy]
        );
        this.currentJobId = insertRes.rows[0].id;
        targetIds = cleaned;
        this.log('info', `Registered new Reviews Job #${this.currentJobId} (${mp}).`);
      }

      if (this.shouldAbort) {
        if (this.currentJobId) {
          await db.query(`UPDATE review_scrape_jobs SET status = 'cancelled', finished_at = now() WHERE id = $1`, [this.currentJobId]);
        }
        return { status: 'cancelled' };
      }

      this.log('info', `Starting Reviews scrape for ${targetIds.length} ${mp} product identifier(s)...`);

      const outcome = await runReviewScrape({
        jobId: this.currentJobId,
        marketplace: mp,
        identifiers: targetIds,
        lookbackDays,
        maxPages,
        purgePrevious: shouldPurge,
        shouldAbort: () => this.shouldAbort,
      });

      if (this.shouldAbort) {
        this.log('warn', 'Reviews scrape aborted before completion.');
        return { ...(outcome || {}), status: 'cancelled', aborted: true };
      }

      this.log('success', `Reviews scrape completed successfully.`);
      this.emit('complete', outcome);
      return outcome;
    } catch (err) {
      const errMsg = formatErrorMessage(err);
      this.log('error', `Reviews scraper error: ${errMsg}`);
      if (this.currentJobId) {
        try {
          await db.query(
            `UPDATE review_scrape_jobs SET status = 'failed', error_message = $1, finished_at = now() WHERE id = $2`,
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

const reviewsWorkerInstance = new ReviewsWorker();
reviewsWorkerInstance.cleanIdentifiers = cleanIdentifiers;
module.exports = reviewsWorkerInstance;
