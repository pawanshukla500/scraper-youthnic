'use strict';

const offerDb = require('../db/offerDb');
const logger = require('../utils/logger');
const otpBus = require('../utils/otp-bus');
const { runRecallScrape } = require('../scraper/recall-runner');

const db = offerDb;

class RecallJobManager {
  constructor() {
    this.activePromise = null;
    this.activeJobId = null;
    this.abortRequested = false;
    this.preview = null;
    this.previewAt = null;
    this.previewJobId = null;
  }

  setPreview(jobId, imageBase64) {
    if (!imageBase64) return;
    this.preview = imageBase64;
    this.previewAt = new Date().toISOString();
    this.previewJobId = Number(jobId);
  }

  clearPreview() {
    this.preview = null;
    this.previewAt = null;
    this.previewJobId = null;
  }

  getPreview(jobId) {
    const id = Number(jobId);
    if (!this.preview || this.previewJobId !== id) return null;
    return { image: this.preview, at: this.previewAt, status: 'ok' };
  }

  async hasActiveJob() {
    await db.ensureSchema();
    const { rows } = await db.query(
      `SELECT id FROM recall_scrape_jobs
       WHERE status IN ('queued','running','awaiting_otp')
       ORDER BY id DESC LIMIT 1`
    );
    return rows[0] || null;
  }

  async hasJobToday() {
    await db.ensureSchema();
    const { rows } = await db.query(
      `SELECT id, status FROM recall_scrape_jobs
       WHERE scrape_date = CURRENT_DATE
       ORDER BY id DESC LIMIT 1`
    );
    return rows[0] || null;
  }

  async appendLog(jobId, level, message) {
    logger[level] ? logger[level]({ jobId }, message) : logger.info({ jobId }, message);
    try {
      await db.query(
        `INSERT INTO recall_scrape_job_logs (job_id, level, message) VALUES ($1,$2,$3)`,
        [jobId, level, message]
      );
    } catch (err) {
      logger.warn({ err: err.message, jobId }, 'Failed to write recall job log');
    }
  }

  async startRecallScrape({ triggeredBy = 'ui', force = false } = {}) {
    await db.ensureSchema();
    const jobManager = require('./jobManager');
    const priceJobManager = require('./priceJobManager');
    const { assertCanStartScrape } = require('../utils/resources');

    const [active, offerActive, priceActive] = await Promise.all([
      this.hasActiveJob(),
      jobManager.hasActiveJob().catch(() => null),
      priceJobManager.hasActiveJob().catch(() => null),
    ]);
    assertCanStartScrape('recall', {
      offerRunning: Boolean(offerActive),
      priceRunning: Boolean(priceActive),
    });

    if (active && !force) {
      const err = new Error(`Recall scrape already in progress (job #${active.id})`);
      err.status = 409;
      err.jobId = active.id;
      throw err;
    }

    if (active) {
      logger.warn({ jobId: active.id, triggeredBy }, 'Cancelling previous recall scrape');
      this.abortRequested = true;
      await db.query(
        `UPDATE recall_scrape_jobs
         SET status = 'cancelled',
             error_message = 'Superseded by force start',
             finished_at = now()
         WHERE id = $1 AND status IN ('queued','running','awaiting_otp')`,
        [active.id]
      );
      const previous = this.activePromise;
      this.activeJobId = null;
      this.activePromise = null;
      if (previous) {
        await Promise.race([previous.catch(() => null), new Promise((r) => setTimeout(r, 30_000))]);
      }
    }

    const { rows } = await db.query(
      `INSERT INTO recall_scrape_jobs (status, triggered_by)
       VALUES ('queued', $1)
       RETURNING id`,
      [triggeredBy]
    );
    const jobId = rows[0].id;
    this.abortRequested = false;
    this.activeJobId = jobId;
    this.clearPreview();
    await this.appendLog(jobId, 'info', 'Recall scrape job queued');

    this.activePromise = runRecallScrape(jobId, {
      shouldAbort: () => this.abortRequested || this.activeJobId !== jobId,
      onPreview: async (image) => this.setPreview(jobId, image),
      log: async (level, message) => {
        logger[level] ? logger[level]({ jobId }, message) : logger.info({ jobId }, message);
      },
    })
      .catch(async (err) => {
        logger.error({ err: err.message, jobId }, 'Recall scrape crashed');
      })
      .finally(() => {
        if (this.activeJobId === jobId) {
          this.activeJobId = null;
          this.activePromise = null;
          this.abortRequested = false;
        }
      });

    return jobId;
  }

  async stopRecallScrape() {
    const active = await this.hasActiveJob();
    if (!active) return null;
    this.abortRequested = true;
    await this.appendLog(active.id, 'warn', 'Stop requested by user');
    await db.query(
      `UPDATE recall_scrape_jobs
       SET status = 'cancelled', finished_at = now(), error_message = 'Stopped by user'
       WHERE id = $1 AND status IN ('queued','running','awaiting_otp')`,
      [active.id]
    );
    return active.id;
  }

  submitOtp(jobId, code) {
    otpBus.submitOtp(`recall:${Number(jobId)}`, code);
  }

  async getJob(jobId) {
    await db.ensureSchema();
    const { rows } = await db.query(`SELECT * FROM recall_scrape_jobs WHERE id = $1`, [
      Number(jobId),
    ]);
    return rows[0] || null;
  }

  async recentJobs(limit = 15) {
    await db.ensureSchema();
    const { rows } = await db.query(
      `SELECT * FROM recall_scrape_jobs ORDER BY id DESC LIMIT $1`,
      [Math.min(Number(limit) || 15, 100)]
    );
    return rows;
  }

  async getLogs(jobId, afterId = 0) {
    await db.ensureSchema();
    const { rows } = await db.query(
      `SELECT id, level, message, created_at
       FROM recall_scrape_job_logs
       WHERE job_id = $1 AND id > $2
       ORDER BY id ASC
       LIMIT 300`,
      [Number(jobId), Number(afterId) || 0]
    );
    return rows;
  }
}

module.exports = new RecallJobManager();
