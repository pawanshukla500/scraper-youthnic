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
    if (fs.existsSync(path.join(c, 'jobs', 'amazonAsinJobManager.js'))) return c;
  }
  return candidates[0];
}

const rootSrc = findRootSrc();
const amazonAsinJobManager = require(path.join(rootSrc, 'jobs', 'amazonAsinJobManager'));

class AmazonWorker extends EventEmitter {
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
    console.log(`[AMAZON WORKER] [${level.toUpperCase()}] ${message}`);
  }

  async stop() {
    if (!this.isRunning) return;
    this.log('warn', 'Amazon ASIN scraping cancellation requested...');
    this.shouldAbort = true;
    if (this.currentJobId) {
      await amazonAsinJobManager.stopJob(this.currentJobId);
    }
    this.isRunning = false;
    this.emit('cancelled');
  }

  async run({ asins = [], options = {}, triggeredBy = 'desktop-worker', existingJobId = null } = {}) {
    if (this.isRunning) {
      throw new Error('Amazon ASIN scraper is already running.');
    }

    const myRunSeq = ++this._runSeq;
    this.isRunning = true;
    this.shouldAbort = false;

    try {
      this.log('info', 'Connecting to database and validating Amazon schema...');
      await db.ensureSchema();

      let targetAsins = Array.isArray(asins) ? asins : [];
      let parsedOptions = typeof options === 'object' && options ? options : {};

      if (existingJobId) {
        this.currentJobId = Number(existingJobId);
        // If asins not passed, query from existing job row
        if (!targetAsins.length) {
          const jobRow = await db.query(
            `SELECT asins, options FROM amazon_asin_scrape_jobs WHERE id = $1`,
            [this.currentJobId]
          );
          if (jobRow.rows.length) {
            targetAsins = jobRow.rows[0].asins || [];
            parsedOptions = jobRow.rows[0].options || {};
          }
        }
        this.log('info', `Claimed existing Amazon ASIN Job #${this.currentJobId} with ${targetAsins.length} ASIN(s).`);
      } else {
        if (!targetAsins.length) {
          throw new Error('No ASINs provided to scrape.');
        }
        this.currentJobId = await amazonAsinJobManager.startAsinScrape({
          asins: targetAsins,
          mode: parsedOptions.mode || 'browser',
          workers: parsedOptions.workers || 2,
          triggeredBy,
          force: true
        });
        this.log('info', `Registered new Amazon ASIN Job #${this.currentJobId}.`);
      }

      if (this.shouldAbort) {
        if (this.currentJobId) {
          await db.query(`UPDATE amazon_asin_scrape_jobs SET status = 'cancelled', finished_at = now() WHERE id = $1`, [this.currentJobId]);
        }
        return { status: 'cancelled' };
      }

      // Execute runner
      const mode = parsedOptions.mode || 'browser';
      const workers = parsedOptions.workers || 2;
      this.log('info', `Starting local Amazon scrape: ${targetAsins.length} ASINs in ${mode} mode with ${workers} workers...`);

      const outcome = await amazonAsinJobManager.runScrape({
        jobId: this.currentJobId,
        asins: targetAsins,
        mode,
        workers
      });

      this.log('success', `Amazon ASIN scrape completed successfully.`);
      this.emit('complete', { jobId: this.currentJobId, count: targetAsins.length });
      return outcome;
    } catch (err) {
      const errMsg = formatErrorMessage(err);
      this.log('error', `Amazon ASIN scraper error: ${errMsg}`);
      if (this.currentJobId) {
        try {
          await db.query(
            `UPDATE amazon_asin_scrape_jobs SET status = 'failed', error_message = $1, finished_at = now() WHERE id = $2`,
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

module.exports = new AmazonWorker();
