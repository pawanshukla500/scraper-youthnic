'use strict';

const EventEmitter = require('events');
const path = require('path');
const fs = require('fs');
const db = require('../db/db-client');
const { formatErrorMessage } = require('../utils/format-error');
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
const { cleanupDownloadDir } = require(path.join(rootSrc, 'scraper', 'offer-details'));
const config = require(path.join(rootSrc, 'config'));
// Same otp-bus instance the runner waits on (in-process handoff for Seller Hub OTP).
const otpBus = require(path.join(rootSrc, 'utils', 'otp-bus'));
const marketplaceAuth = require('../auth/marketplace-auth');
const { resolveDownloadsDir } = require('../utils/data-dir');

class RecallWorker extends EventEmitter {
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
    console.log(`[RECALL WORKER] [${level.toUpperCase()}] ${message}`);
  }

  submitOtp(jobId, code) {
    const id = Number(jobId);
    const clean = String(code || '').trim();
    if (!Number.isFinite(id) || !clean) {
      throw new Error('jobId and code are required.');
    }
    if (!this.isRunning || (this.currentJobId != null && this.currentJobId !== id)) {
      throw new Error(`No active recall job #${id} waiting for OTP on this worker.`);
    }
    otpBus.submitOtp(`recall:${id}`, clean);
    this.log('info', `OTP submitted for FBF Recall Job #${id}.`);
    return { jobId: id };
  }

  /**
   * Claim OTP codes relayed via recall_otp_relay (submitted from the web
   * dashboard while this worker runs the browser in another process).
   * Delivers only codes for the currently running job; returns count handled.
   */
  async claimRelayedOtp() {
    if (!this.isRunning || this.currentJobId == null) return 0;
    let rows = [];
    try {
      const res = await db.query(
        `SELECT id, job_id, code FROM recall_otp_relay
         WHERE consumed_at IS NULL AND job_id = $1 ORDER BY id`,
        [this.currentJobId]
      );
      rows = res.rows;
    } catch (_) {
      return 0;
    }
    let handled = 0;
    for (const row of rows) {
      try {
        otpBus.submitOtp(`recall:${Number(row.job_id)}`, String(row.code).trim());
        await db.query('UPDATE recall_otp_relay SET consumed_at = now() WHERE id = $1', [row.id]);
        this.log('info', `Relayed OTP delivered for FBF Recall Job #${row.job_id}.`);
        handled += 1;
      } catch (_) {}
    }
    try {
      await db.query(`DELETE FROM recall_otp_relay WHERE consumed_at < now() - interval '1 day'`);
    } catch (_) {}
    return handled;
  }

  startOtpRelayPolling(intervalMs = 10_000) {
    this.stopOtpRelayPolling();
    this._otpRelayTimer = setInterval(() => {
      this.claimRelayedOtp().catch(() => {});
    }, intervalMs);
    if (this._otpRelayTimer.unref) this._otpRelayTimer.unref();
  }

  stopOtpRelayPolling() {
    if (this._otpRelayTimer) {
      clearInterval(this._otpRelayTimer);
      this._otpRelayTimer = null;
    }
  }

  async stop() {
    if (!this.isRunning || this.shouldAbort) return;
    this.log('warn', 'FBF Recall scraping cancellation requested...');
    this.shouldAbort = true;
    if (this.currentJobId) {
      try {
        await db.query(
          `UPDATE recall_scrape_jobs SET status = 'cancelled', finished_at = now() WHERE id = $1 AND status <> 'cancelled'`,
          [this.currentJobId]
        );
      } catch (_) {}
    }
    this.emit('cancelled');
  }

  async run({ triggeredBy = 'desktop-worker', force = false, existingJobId = null } = {}) {
    if (this.isRunning) {
      throw new Error('FBF Recall scraper is already running.');
    }

    const myRunSeq = ++this._runSeq;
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

      if (this.shouldAbort) {
        if (this.currentJobId) {
          await db.query(`UPDATE recall_scrape_jobs SET status = 'cancelled', finished_at = now() WHERE id = $1`, [this.currentJobId]);
        }
        return { status: 'cancelled' };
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

      // 2b. Route all recall downloads into <appRoot>/data/downloads
      const downloadDir = resolveDownloadsDir();
      config.downloadDir = downloadDir;
      process.env.DOWNLOAD_DIR = downloadDir;

      // 3. Execute Recall Scrape
      const result = await runRecallScrape(this.currentJobId, {
        shouldAbort: () => this.shouldAbort,
        log: logAdapter,
      });

      await marketplaceAuth.syncLocalSessionToDb('flipkart', { method: 'cookies' }).catch(() => {});

      const finalStatus = this.shouldAbort ? 'cancelled' : (result.status || 'success');
      await db.query(
        `UPDATE recall_scrape_jobs
         SET status = $1, finished_at = now(),
             processed = $2, appended_rows = $3
         WHERE id = $4`,
        [finalStatus, result.processed || 0, result.appendedRows || 0, this.currentJobId]
      );

      if (this.shouldAbort) {
        this.log('warn', `FBF Recall scrape aborted (Processed: ${result.processed || 0}).`);
        return { ...(result || {}), status: 'cancelled', aborted: true };
      }

      this.log('info', `FBF Recall Scrape completed! Processed: ${result.processed || 0}, Appended: ${result.appendedRows || 0}`);
      this.emit('complete', {
        jobId: this.currentJobId,
        processed: result.processed || 0,
        appendedRows: result.appendedRows || 0,
        status: finalStatus,
      });

      return result;
    } catch (err) {
      const errMsg = formatErrorMessage(err);
      this.log('error', `FBF Recall scrape failed: ${errMsg}`);
      if (this.currentJobId) {
        try {
          await db.query(
            `UPDATE recall_scrape_jobs SET status = 'failed', error_message = $1, finished_at = now() WHERE id = $2`,
            [errMsg, this.currentJobId]
          );
        } catch (_) {}
      }
      this.emit('error', err);
      throw err;
    } finally {
      if (this._runSeq === myRunSeq) {
        try { cleanupDownloadDir(); } catch (_) {}
        this.isRunning = false;
        this.currentJobId = null;
      }
    }
  }
}

module.exports = new RecallWorker();
