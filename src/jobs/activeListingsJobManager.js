'use strict';

const offerDb = require('../db/offerDb');
const logger = require('../utils/logger');
const otpBus = require('../utils/otp-bus');
const { runActiveListingsScrape } = require('../scraper/active-listings-runner');

const db = offerDb;

class ActiveListingsJobManager {
  constructor() {
    this.activePromise = null;
    this.activeJobId = null;
    this.abortRequested = false;
    this.preview = null;
    this.previewAt = null;
    this.previewJobId = null;
    this.retryState = {
      lastAttemptAt: null,
      lastFailureAt: null,
      failureCountToday: 0,
      lastDate: null,
      nextRetryAt: null,
    };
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
      `SELECT id, status, started_at FROM active_listing_jobs
       WHERE status IN ('queued','running','awaiting_otp')
       ORDER BY id DESC LIMIT 1`
    );
    return rows[0] || null;
  }

  async hasJobToday() {
    await db.ensureSchema();
    const { rows } = await db.query(
      `SELECT id, status, total_listings FROM active_listing_jobs
       WHERE scrape_date = CURRENT_DATE AND status = 'success'
       ORDER BY id DESC LIMIT 1`
    );
    return rows[0] || null;
  }

  getTodayDateString() {
    return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  }

  getRetryState() {
    const today = this.getTodayDateString();
    if (this.retryState.lastDate !== today) {
      this.retryState = {
        lastAttemptAt: null,
        lastFailureAt: null,
        failureCountToday: 0,
        lastDate: today,
        nextRetryAt: null,
      };
    }
    return this.retryState;
  }

  async checkRetryEligibility() {
    await db.ensureSchema();

    // 1. If currently in progress, do not start another
    const active = await this.hasActiveJob();
    if (active) {
      return { shouldRetry: false, reason: 'job_currently_running', activeJobId: active.id };
    }

    // 2. If already succeeded today, no retry needed
    const successJob = await this.hasJobToday();
    if (successJob) {
      return { shouldRetry: false, reason: 'completed_today', jobId: successJob.id };
    }

    const retryIntervalMs = Number(process.env.ACTIVE_LISTINGS_RETRY_INTERVAL_MS) || (60 * 60 * 1000);
    const maxRetries = Number(process.env.ACTIVE_LISTINGS_MAX_RETRIES) || 12;

    // 3. Query today's jobs to inspect failures
    const { rows: todayJobs } = await db.query(
      `SELECT id, status, finished_at, started_at, error_message
       FROM active_listing_jobs
       WHERE scrape_date = CURRENT_DATE
       ORDER BY id DESC`
    );

    const failedJobs = todayJobs.filter((j) => ['failed', 'cancelled'].includes(j.status));
    const failureCount = failedJobs.length;

    const state = this.getRetryState();
    state.failureCountToday = Math.max(state.failureCountToday, failureCount);

    if (failureCount >= maxRetries) {
      return {
        shouldRetry: false,
        reason: 'max_retries_exceeded',
        failureCount,
        maxRetries,
      };
    }

    const lastFailed = failedJobs[0];
    if (lastFailed && lastFailed.finished_at) {
      const lastFinishedMs = new Date(lastFailed.finished_at).getTime();
      const elapsedMs = Date.now() - lastFinishedMs;

      if (elapsedMs < retryIntervalMs) {
        const remainingMs = retryIntervalMs - elapsedMs;
        const nextRetryAt = new Date(Date.now() + remainingMs).toISOString();
        state.nextRetryAt = nextRetryAt;
        return {
          shouldRetry: false,
          reason: 'waiting_retry_interval',
          elapsedMinutes: Math.round(elapsedMs / 60000),
          remainingMinutes: Math.ceil(remainingMs / 60000),
          nextRetryAt,
          failureCount,
        };
      }

      // Interval has passed (>= 1 hour) and no active job running -> RETRY!
      return {
        shouldRetry: true,
        reason: 'retry_interval_elapsed',
        attemptNumber: failureCount + 1,
        lastFailureAt: lastFailed.finished_at,
        failureCount,
      };
    }

    // 4. No jobs run yet today: check if past scheduled hour (6 AM IST)
    const nowIstHour = Number(
      new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Kolkata',
        hour: 'numeric',
        hour12: false,
      }).format(new Date())
    );

    const scheduledHour = Number(process.env.ACTIVE_LISTINGS_SCHEDULED_HOUR || 6);
    if (todayJobs.length === 0 && nowIstHour >= scheduledHour) {
      return {
        shouldRetry: true,
        reason: 'scheduled_time_missed',
        attemptNumber: 1,
      };
    }

    return {
      shouldRetry: false,
      reason: 'awaiting_scheduled_time',
      scheduledHour,
      currentHour: nowIstHour,
    };
  }

  async appendLog(jobId, level, message) {
    logger[level] ? logger[level]({ jobId }, message) : logger.info({ jobId }, message);
    try {
      await db.query(
        `INSERT INTO active_listing_job_logs (job_id, level, message) VALUES ($1,$2,$3)`,
        [jobId, level, message]
      );
    } catch (err) {
      logger.warn({ err: err.message, jobId }, 'Failed to write active listing job log');
    }
  }

  async startJob({ triggeredBy = 'ui', force = false } = {}) {
    await db.ensureSchema();

    const active = await this.hasActiveJob();
    if (active && !force) {
      const err = new Error(`Active listings scrape already in progress (job #${active.id})`);
      err.status = 409;
      err.jobId = active.id;
      throw err;
    }

    if (active) {
      logger.warn({ jobId: active.id, triggeredBy }, 'Cancelling previous active listings scrape');
      this.abortRequested = true;
      await db.query(
        `UPDATE active_listing_jobs
         SET status = 'cancelled',
             error_message = 'Superseded by force start',
             finished_at = now()
         WHERE id = $1 AND status IN ('queued','running','awaiting_otp')`,
        [active.id]
      );
    }

    this.abortRequested = false;
    this.clearPreview();

    const state = this.getRetryState();
    state.lastAttemptAt = new Date().toISOString();

    const { rows } = await db.query(
      `INSERT INTO active_listing_jobs (status, triggered_by, scrape_date)
       VALUES ('queued', $1, CURRENT_DATE)
       RETURNING id`,
      [triggeredBy]
    );
    const jobId = rows[0].id;
    this.activeJobId = jobId;

    logger.info({ jobId, triggeredBy }, 'Active listings job queued');

    // Launch asynchronously in background
    this.activePromise = (async () => {
      try {
        await runActiveListingsScrape({
          jobId,
          isAborted: () => this.abortRequested,
          log: (level, msg) => this.appendLog(jobId, level, msg),
          onPreview: (img) => this.setPreview(jobId, img),
          onProgress: (processed, total) => {
            db.query(
              `UPDATE active_listing_jobs SET updated_listings = $1, total_listings = $2 WHERE id = $3`,
              [processed, total, jobId]
            ).catch(() => {});
          },
        });
        const st = this.getRetryState();
        st.lastFailureAt = null;
        st.nextRetryAt = null;
      } catch (err) {
        logger.error({ jobId, err: err.message }, 'Active listings scrape run error');
        const st = this.getRetryState();
        st.lastFailureAt = new Date().toISOString();
        st.failureCountToday += 1;
        const retryIntervalMs = Number(process.env.ACTIVE_LISTINGS_RETRY_INTERVAL_MS) || (60 * 60 * 1000);
        st.nextRetryAt = new Date(Date.now() + retryIntervalMs).toISOString();
        logger.warn(
          { jobId, failureCount: st.failureCountToday, nextRetryAt: st.nextRetryAt },
          'Active listings scrape failed — next 1-hour retry scheduled'
        );
      } finally {
        if (this.activeJobId === jobId) {
          this.activeJobId = null;
          this.activePromise = null;
        }
      }
    })();

    return jobId;
  }

  async stopJob(jobId) {
    this.abortRequested = true;
    const id = Number(jobId);
    await db.query(
      `UPDATE active_listing_jobs
       SET status = 'cancelled',
           error_message = 'Cancelled by user',
           finished_at = now()
       WHERE id = $1 AND status IN ('queued','running','awaiting_otp')`,
      [id]
    );
    if (this.activeJobId === id) {
      this.activeJobId = null;
    }
  }

  submitOtp(jobId, code) {
    otpBus.submitOtp(`active_listings:${jobId}`, code);
  }
}

module.exports = new ActiveListingsJobManager();
