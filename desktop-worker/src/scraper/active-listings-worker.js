'use strict';

const EventEmitter = require('events');
const path = require('path');
const fs = require('fs');
const db = require('../db/db-client');

function findRootSrc() {
  const candidates = [
    path.resolve(__dirname, '..', '..', '..', 'src'),
    path.resolve(__dirname, '..', '..', 'src'),
    path.resolve(process.cwd(), 'src'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, 'scraper', 'active-listings-runner.js'))) return c;
  }
  return candidates[0];
}

const rootSrc = findRootSrc();
const { runActiveListingsScrape } = require(path.join(rootSrc, 'scraper', 'active-listings-runner'));

class ActiveListingsWorker extends EventEmitter {
  constructor() {
    super();
    this.isRunning = false;
    this.shouldAbort = false;
    this.currentJobId = null;
  }

  log(level, message) {
    const entry = { level, message, timestamp: new Date().toISOString() };
    this.emit('log', entry);
    console.log(`[ACTIVE LISTINGS WORKER] [${level.toUpperCase()}] ${message}`);
  }

  async stop() {
    if (!this.isRunning) return;
    this.log('warn', 'Active listings scraping cancellation requested...');
    this.shouldAbort = true;
    if (this.currentJobId) {
      try {
        await db.query(
          `UPDATE active_listing_jobs SET status = 'cancelled', finished_at = now() WHERE id = $1`,
          [this.currentJobId]
        );
      } catch (_) {}
    }
    this.isRunning = false;
    this.emit('cancelled');
  }

  async run({ triggeredBy = 'desktop-worker', existingJobId = null } = {}) {
    if (this.isRunning) {
      throw new Error('Active listings scraper is already running.');
    }

    this.isRunning = true;
    this.shouldAbort = false;

    try {
      this.log('info', 'Connecting to database and validating Active Listings schema...');
      await db.ensureSchema();

      // 1. Claim or register Job
      if (existingJobId) {
        this.currentJobId = Number(existingJobId);
        await db.query(
          `UPDATE active_listing_jobs SET status = 'running', started_at = now() WHERE id = $1`,
          [this.currentJobId]
        );
        this.log('info', `Claimed existing Active Listings Job #${this.currentJobId} on PostgreSQL.`);
      } else {
        const jobInsert = await db.query(
          `INSERT INTO active_listing_jobs (status, started_at, scrape_date, triggered_by)
           VALUES ('running', now(), CURRENT_DATE, $1)
           RETURNING id`,
          [triggeredBy]
        );
        this.currentJobId = jobInsert.rows[0].id;
        this.log('info', `Registered Active Listings Job #${this.currentJobId} on PostgreSQL.`);
      }

      if (this.shouldAbort) {
        if (this.currentJobId) {
          await db.query(`UPDATE active_listing_jobs SET status = 'cancelled', finished_at = now() WHERE id = $1`, [this.currentJobId]);
        }
        return { status: 'cancelled' };
      }

      // 2. Prepare logger adapter
      const logAdapter = async (level, message) => {
        this.log(level, message);
        try {
          await db.query(
            `INSERT INTO active_listing_job_logs (job_id, level, message) VALUES ($1,$2,$3)`,
            [this.currentJobId, level, message]
          );
        } catch (_) {}
      };

      // 3. Execute active listings scrape
      const outcome = await runActiveListingsScrape({
        jobId: this.currentJobId,
        triggeredBy,
        isAborted: () => this.shouldAbort,
        log: logAdapter,
        onPreview: (img) => this.emit('preview', { jobId: this.currentJobId, image: img }),
        onOtpRequired: () => {
          this.log('warn', 'OTP required for Active Listings login. Please enter OTP.');
          this.emit('otp_required', { jobId: this.currentJobId });
        }
      });

      this.log('success', `Active Listings scrape finished: ${JSON.stringify(outcome || {})}`);
      this.emit('complete', outcome);
      return outcome;
    } catch (err) {
      this.log('error', `Active listings scraper error: ${err.message}`);
      if (this.currentJobId) {
        try {
          await db.query(
            `UPDATE active_listing_jobs SET status = 'failed', error_message = $1, finished_at = now() WHERE id = $2`,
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

module.exports = new ActiveListingsWorker();
