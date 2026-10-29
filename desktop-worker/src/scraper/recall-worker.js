'use strict';

const EventEmitter = require('events');
const path = require('path');
const fs = require('fs');
const db = require('../db/db-client');
const stagingManager = require('../staging/staging-manager');

// Find root src
function findRootSrc() {
  const candidates = [
    path.resolve(__dirname, '..', '..', '..', 'src'),
    path.resolve(__dirname, '..', '..', 'src'),
    path.resolve(process.cwd(), 'src'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, 'scraper', 'recall-runner.js'))) return c;
  }
  return candidates[0];
}

const rootSrc = findRootSrc();
const { runRecallScrape } = require(path.join(rootSrc, 'scraper', 'recall-runner'));

class RecallWorker extends EventEmitter {
  constructor() {
    super();
    this.isRunning = false;
    this.shouldAbort = false;
    this.currentJobId = null;
  }

  log(level, message) {
    const entry = { level, message, timestamp: new Date().toISOString() };
    this.emit('log', entry);
    console.log(`[RECALL WORKER] [${level.toUpperCase()}] ${message}`);
  }

  async stop() {
    if (!this.isRunning) return;
    this.log('warn', 'FBF Recall scraping cancellation requested...');
    this.shouldAbort = true;
    if (this.currentJobId) {
      try {
        await db.query(
          `UPDATE recall_scrape_jobs SET status = 'cancelled', finished_at = now() WHERE id = $1`,
          [this.currentJobId]
        );
      } catch (_) {}
    }
    this.isRunning = false;
    this.emit('cancelled');
  }

  async run({ triggeredBy = 'desktop-worker', force = false, existingJobId = null } = {}) {
    if (this.isRunning) {
      throw new Error('FBF Recall scraper is already running.');
    }

    this.isRunning = true;
    this.shouldAbort = false;
    const today = new Date().toISOString().slice(0, 10);

    try {
      this.log('info', 'Connecting to database and validating FBF Recall schema...');
      await db.ensureSchema();

      // 1. Register or claim Job in PostgreSQL
      if (existingJobId) {
        this.currentJobId = Number(existingJobId);
        await db.query(
          `UPDATE recall_scrape_jobs SET status = 'running', started_at = now() WHERE id = $1`,
          [this.currentJobId]
        );
        this.log('info', `Claimed existing FBF Recall Job #${this.currentJobId} on PostgreSQL.`);
      } else {
        const jobInsert = await db.query(
          `INSERT INTO recall_scrape_jobs (status, started_at, scrape_date, triggered_by, total_recalls, processed)
           VALUES ('running', now(), $1, $2, 0, 0)
           RETURNING id`,
          [today, triggeredBy]
        );
        this.currentJobId = jobInsert.rows[0].id;
        this.log('info', `Registered FBF Recall Job #${this.currentJobId} on PostgreSQL.`);
      }

      // 2. Prepare logger adapter
      const logAdapter = async (level, message) => {
        this.log(level, message);
        try {
          await db.query(
            `INSERT INTO recall_scrape_job_logs (job_id, level, message) VALUES ($1,$2,$3)`,
            [this.currentJobId, level, message]
          );
        } catch (_) {}
      };

      // 3. Execute Recall Scrape
      const result = await runRecallScrape(this.currentJobId, {
        shouldAbort: () => this.shouldAbort,
        log: logAdapter,
      });

      const finalStatus = this.shouldAbort ? 'cancelled' : (result.status || 'success');
      await db.query(
        `UPDATE recall_scrape_jobs
         SET status = $1, finished_at = now(),
             processed = $2, appended_rows = $3
         WHERE id = $4`,
        [finalStatus, result.processed || 0, result.appendedRows || 0, this.currentJobId]
      );

      this.log('info', `FBF Recall Scrape completed! Processed: ${result.processed || 0}, Appended: ${result.appendedRows || 0}`);
      this.emit('complete', {
        jobId: this.currentJobId,
        processed: result.processed || 0,
        appendedRows: result.appendedRows || 0,
        status: finalStatus,
      });

      return result;
    } catch (err) {
      this.log('error', `FBF Recall scrape failed: ${err.message}`);
      if (this.currentJobId) {
        try {
          await db.query(
            `UPDATE recall_scrape_jobs SET status = 'failed', error_message = $1, finished_at = now() WHERE id = $2`,
            [err.message, this.currentJobId]
          );
        } catch (_) {}
      }
      this.emit('error', err);
      throw err;
    } finally {
      this.isRunning = false;
      this.currentJobId = null;
    }
  }
}

module.exports = new RecallWorker();
