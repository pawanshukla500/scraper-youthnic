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
    if (fs.existsSync(path.join(c, 'scraper', 'active-listings-runner.js'))) return c;
  }
  return candidates[0];
}

const rootSrc = findRootSrc();
const { runActiveListingsScrape } = require(path.join(rootSrc, 'scraper', 'active-listings-runner'));
const { cleanupDownloadDir } = require(path.join(rootSrc, 'scraper', 'offer-details'));
const config = require(path.join(rootSrc, 'config'));
const otpBus = require(path.join(rootSrc, 'utils', 'otp-bus'));
const marketplaceAuth = require('../auth/marketplace-auth');
const { resolveDownloadsDir } = require('../utils/data-dir');

function getOfferDb() {
  return typeof db.forTarget === 'function' ? db.forTarget('offer') : db;
}

class ActiveListingsWorker extends EventEmitter {
  constructor() {
    super();
    this.isRunning = false;
    this.shouldAbort = false;
    this.currentJobId = null;
    this._otpRelayTimer = null;
    this._runSeq = 0;
  }

  submitOtp(jobId, code) {
    const id = Number(jobId || this.currentJobId);
    if (!id) throw new Error('No Active Listings job is waiting for an OTP right now.');
    const clean = String(code || '').trim();
    if (!clean) throw new Error('OTP code is required.');
    otpBus.submitOtp(`active_listings:${id}`, clean);
    getOfferDb().query(`UPDATE active_listing_jobs SET status = 'running' WHERE id = $1 AND status = 'awaiting_otp'`, [id]).catch(() => {});
    this.log('info', `OTP submitted for Active Listings Job #${id}.`);
    return { jobId: id };
  }

  /**
   * Claim OTP codes relayed via active_listings_otp_relay when submitted from the web dashboard.
   */
  async claimRelayedOtp() {
    if (!this.isRunning || this.currentJobId == null) return 0;
    const offerDb = getOfferDb();
    let rows = [];
    try {
      const res = await offerDb.query(
        `SELECT id, job_id, code FROM active_listings_otp_relay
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
        otpBus.submitOtp(`active_listings:${Number(row.job_id)}`, String(row.code).trim());
        await offerDb.query('UPDATE active_listings_otp_relay SET consumed_at = now() WHERE id = $1', [row.id]);
        await offerDb.query(`UPDATE active_listing_jobs SET status = 'running' WHERE id = $1 AND status = 'awaiting_otp'`, [Number(row.job_id)]).catch(() => {});
        this.log('info', `Relayed OTP delivered for Active Listings Job #${row.job_id}.`);
        handled += 1;
      } catch (_) {}
    }
    try {
      await offerDb.query(`DELETE FROM active_listings_otp_relay WHERE consumed_at < now() - interval '1 day'`);
    } catch (_) {}
    return handled;
  }

  startOtpRelayPolling(intervalMs = 4000) {
    this.stopOtpRelayPolling();
    this._otpRelayTimer = setInterval(() => {
      this.claimRelayedOtp().catch(() => {});
    }, intervalMs);
    if (typeof this._otpRelayTimer.unref === 'function') this._otpRelayTimer.unref();
  }

  stopOtpRelayPolling() {
    if (this._otpRelayTimer) {
      clearInterval(this._otpRelayTimer);
      this._otpRelayTimer = null;
    }
  }

  log(level, message) {
    const entry = { level, message, timestamp: new Date().toISOString() };
    this.emit('log', entry);
    console.log(`[ACTIVE LISTINGS WORKER] [${level.toUpperCase()}] ${message}`);
  }

  async stop() {
    if (!this.isRunning || this.shouldAbort) return;
    this.log('warn', 'Active listings scraping cancellation requested...');
    this.shouldAbort = true;
    if (this.currentJobId) {
      try {
        await getOfferDb().query(
          `UPDATE active_listing_jobs SET status = 'cancelled', finished_at = now() WHERE id = $1 AND status <> 'cancelled'`,
          [this.currentJobId]
        );
      } catch (_) {}
    }
    this.emit('cancelled');
  }

  async run({ triggeredBy = 'desktop-worker', existingJobId = null } = {}) {
    if (this.isRunning) {
      throw new Error('Active listings scraper is already running.');
    }

    const myRunSeq = ++this._runSeq;
    this.isRunning = true;
    this.shouldAbort = false;
    const offerDb = getOfferDb();

    try {
      this.log('info', 'Connecting to database and validating Active Listings schema...');
      await db.ensureSchema();

      // 1. Claim or register Job
      if (existingJobId) {
        this.currentJobId = Number(existingJobId);
        await offerDb.query(
          `UPDATE active_listing_jobs SET status = 'running', started_at = now() WHERE id = $1`,
          [this.currentJobId]
        );
        this.log('info', `Claimed existing Active Listings Job #${this.currentJobId} on PostgreSQL.`);
      } else {
        const jobInsert = await offerDb.query(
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
          await offerDb.query(`UPDATE active_listing_jobs SET status = 'cancelled', finished_at = now() WHERE id = $1`, [this.currentJobId]);
        }
        return { status: 'cancelled' };
      }

      // 2. Prepare logger adapter
      const logAdapter = async (level, message) => {
        this.log(level, message);
        try {
          await offerDb.query(
            `INSERT INTO active_listing_job_logs (job_id, level, message) VALUES ($1,$2,$3)`,
            [this.currentJobId, level, message]
          );
        } catch (_) {}
      };

      // 2b. Route all downloads into <appRoot>/data/downloads
      const downloadDir = resolveDownloadsDir();
      config.downloadDir = downloadDir;
      process.env.DOWNLOAD_DIR = downloadDir;

      // 3. Execute active listings scrape with cross-process OTP relay polling
      this.startOtpRelayPolling();
      const fkCreds = marketplaceAuth.getConfiguredCredentials('flipkart');
      const outcome = await runActiveListingsScrape({
        jobId: this.currentJobId,
        triggeredBy,
        credentials: fkCreds && fkCreds.email && fkCreds.password ? fkCreds : null,
        isAborted: () => this.shouldAbort,
        log: logAdapter,
        onPreview: (img) => this.emit('preview', { jobId: this.currentJobId, image: img }),
        onOtpRequired: async () => {
          this.log('warn', 'OTP required for Active Listings login. Please enter OTP.');
          try {
            await offerDb.query(`UPDATE active_listing_jobs SET status = 'awaiting_otp' WHERE id = $1`, [this.currentJobId]);
          } catch (_) {}
          this.emit('otp_required', { jobId: this.currentJobId });
        }
      });

      await marketplaceAuth.syncLocalSessionToDb('flipkart', { method: 'cookies' }).catch(() => {});

      if (this.shouldAbort) {
        if (this.currentJobId) {
          await offerDb.query(`UPDATE active_listing_jobs SET status = 'cancelled', finished_at = now() WHERE id = $1`, [this.currentJobId]).catch(() => {});
        }
        this.log('warn', 'Active listings scrape aborted before completion.');
        return { ...(outcome || {}), status: 'cancelled', aborted: true };
      }

      this.log('success', `Active Listings scrape finished: ${JSON.stringify(outcome || {})}`);
      this.emit('complete', outcome);
      return outcome;
    } catch (err) {
      const errMsg = formatErrorMessage(err);
      this.log('error', `Active listings scraper error: ${errMsg}`);
      if (this.currentJobId) {
        try {
          await offerDb.query(
            `UPDATE active_listing_jobs SET status = 'failed', error_message = $1, finished_at = now() WHERE id = $2`,
            [errMsg, this.currentJobId]
          );
        } catch (_) {}
      }
      this.emit('error', err);
      throw err;
    } finally {
      if (this._runSeq === myRunSeq) {
        this.stopOtpRelayPolling();
        try { cleanupDownloadDir(); } catch (_) {}
        this.isRunning = false;
        this.currentJobId = null;
      }
    }
  }
}

module.exports = new ActiveListingsWorker();
