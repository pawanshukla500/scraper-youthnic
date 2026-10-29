'use strict';

const { Worker } = require('worker_threads');
const path = require('path');
const offerDb = require('../db/offerDb');
const logger = require('../utils/logger');
const otpBus = require('../utils/otp-bus');

const db = offerDb;

/**
 * In-memory job tracker + DB sync.
 * Map<jobId, { worker, status, logs, processed, total, failed }>
 */
class JobManager {
  constructor() {
    this.jobs = new Map();
    this.progressTimers = new Map();
  }

  async hasActiveJob() {
    const { rows } = await db.query(
      `SELECT id FROM scrape_jobs
       WHERE status IN ('queued','running','awaiting_otp','awaiting_captcha','cancelling')
       ORDER BY id DESC LIMIT 1`
    );
    return rows[0] || null;
  }

  async hasCompletedToday() {
    const { rows } = await db.query(
      `SELECT id, status FROM scrape_jobs
       WHERE scrape_date = CURRENT_DATE
         AND status IN ('success','partial','failed','cancelled')
       ORDER BY id DESC LIMIT 1`
    );
    return rows[0] || null;
  }

  /**
   * Start offer scrape. Same-day re-trigger (cron + accidental click) always
   * overrides: stops any running job and starts a fresh one (resume skips
   * offers already scraped today via SKIP_SCRAPED_TODAY).
   */
  async startScrape({ triggeredBy = 'ui', force = false, prefillQueue = null } = {}) {
    const priceJobManager = require('./priceJobManager');
    const { assertCanStartScrape } = require('../utils/resources');
    const priceActive = await priceJobManager.hasActiveJob();
    assertCanStartScrape('offer', { priceRunning: Boolean(priceActive) });

    const active = await this.hasActiveJob();
    const todayDone = await this.hasCompletedToday();
    const override = force || Boolean(active) || Boolean(todayDone);

    if (active && !override) {
      const err = new Error(`Scrape already in progress (job #${active.id})`);
      err.status = 409;
      err.jobId = active.id;
      throw err;
    }

    if (active) {
      logger.warn(
        { jobId: active.id, triggeredBy },
        'Same-day / force override — stopping previous offer scrape'
      );
      try {
        const state = this.jobs.get(active.id);
        if (state?.worker) {
          try {
            state.worker.postMessage({ type: 'stop' });
          } catch (_) {
            /* ignore */
          }
          try {
            await state.worker.terminate();
          } catch (_) {
            /* ignore */
          }
        }
      } catch (_) {
        /* ignore */
      }
      await db.query(
        `UPDATE scrape_jobs
         SET status = 'cancelled',
             error_message = 'Superseded by same-day override',
             finished_at = now()
         WHERE id = $1 AND status IN ('queued','running','awaiting_otp','awaiting_captcha','cancelling')`,
        [active.id]
      );
      this._cleanup(active.id);
    } else if (todayDone) {
      logger.info(
        { previousJobId: todayDone.id, triggeredBy },
        'Same-day re-run — previous job will be overridden / resumed'
      );
    }

    const { rows } = await db.query(
      `INSERT INTO scrape_jobs (status, triggered_by)
       VALUES ('queued', $1)
       RETURNING id`,
      [triggeredBy]
    );
    const jobId = rows[0].id;

    if (prefillQueue && Array.isArray(prefillQueue) && prefillQueue.length) {
      await db.query(
        `UPDATE scrape_jobs SET offer_queue = $1::jsonb, total_offers = $2 WHERE id = $3`,
        [JSON.stringify(prefillQueue), prefillQueue.length, jobId]
      );
    }

    const state = {
      worker: null,
      status: 'queued',
      logs: [],
      processed: 0,
      total: prefillQueue?.length ?? null,
      failed: [],
      preview: null,
      previewAt: null,
    };
    this.jobs.set(jobId, state);

    const worker = new Worker(path.join(__dirname, '..', 'scraper', 'worker.js'), {
      workerData: { jobId },
    });
    state.worker = worker;

    // Forward OTP from Express otp-bus → worker
    const onOtp = (code) => {
      try {
        worker.postMessage({ type: 'otp', code });
      } catch (err) {
        logger.warn({ err: err.message, jobId }, 'Failed to post OTP to worker');
      }
    };
    otpBus.on(`otp:${jobId}`, onOtp);
    state._onOtp = onOtp;

    worker.on('message', (msg) => this._onWorkerMessage(jobId, msg));
    worker.on('error', async (err) => {
      logger.error({ err, jobId }, 'Worker error');
      await this._finish(jobId, 'failed', err.message);
    });
    worker.on('exit', async (code) => {
      otpBus.off(`otp:${jobId}`, onOtp);
      const current = this.jobs.get(jobId);
      if (current && ['queued', 'running', 'awaiting_otp', 'awaiting_captcha'].includes(current.status)) {
        await this._finish(jobId, code === 0 ? 'success' : 'failed', code === 0 ? null : `Worker exited with code ${code}`);
      }
      this._cleanup(jobId);
    });

    await db.query(`UPDATE scrape_jobs SET status = 'running' WHERE id = $1`, [jobId]);
    state.status = 'running';

    // Persist progress every 5s
    const timer = setInterval(() => this._flushProgress(jobId), 5000);
    this.progressTimers.set(jobId, timer);

    await this._appendLog(jobId, 'info', 'Scrape job started');
    return jobId;
  }

  async _onWorkerMessage(jobId, msg) {
    const state = this.jobs.get(jobId);
    if (!state) return;

    switch (msg.type) {
      case 'log':
        await this._appendLog(jobId, msg.level || 'info', msg.message);
        break;
      case 'awaiting_otp':
        state.status = 'awaiting_otp';
        await db.query(`UPDATE scrape_jobs SET status = 'awaiting_otp' WHERE id = $1`, [jobId]);
        await this._appendLog(jobId, 'info', 'OTP required — waiting for team input');
        try {
          const { notify } = require('../utils/notify');
          await notify(
            'OTP_REQUIRED',
            `Offer scrape job #${jobId} needs OTP. Open dashboard and enter the code.`,
            { jobId }
          );
        } catch (_) {
          /* ignore */
        }
        break;
      case 'awaiting_captcha':
        state.status = 'awaiting_captcha';
        await db.query(`UPDATE scrape_jobs SET status = 'awaiting_captcha' WHERE id = $1`, [jobId]);
        await this._appendLog(jobId, 'warn', 'CAPTCHA challenge detected — live preview interactive mode active');
        try {
          const { notify } = require('../utils/notify');
          await notify(
            'CAPTCHA',
            `Offer scrape job #${jobId} encountered CAPTCHA on Seller Hub login.\n\n` +
            `Resolution: Interactive Live Preview has been activated on your dashboard. Open the dashboard to solve the CAPTCHA manually, or import cookies in Settings:\n` +
            `https://scraper.youthnic.shop/`,
            { jobId, message: msg.message }
          );
        } catch (_) {
          /* ignore */
        }
        break;
      case 'progress':
        state.processed = msg.processed;
        state.total = msg.total;
        state.failed = msg.failed || [];
        break;
      case 'preview':
        state.preview = msg.image || null;
        state.previewAt = new Date().toISOString();
        break;
      case 'status':
        state.status = msg.status;
        await db.query(`UPDATE scrape_jobs SET status = $1 WHERE id = $2`, [msg.status, jobId]);
        break;
      case 'error':
        await this._appendLog(jobId, 'error', msg.message);
        if (/captcha/i.test(msg.message || '')) {
          try {
            const { notify } = require('../utils/notify');
            await notify(
              'CAPTCHA',
              `Offer scrape job #${jobId} encountered CAPTCHA on Seller Hub login.\n\n` +
              `Resolution: Flipkart Seller Hub session has expired. To restore automatic scraping, please log in to seller.flipkart.com in your browser, copy your connect.sid cookie, and import it at:\n` +
              `https://scraper.youthnic.shop/settings#tab-seller`,
              { jobId, message: msg.message }
            );
          } catch (_) {
            /* ignore */
          }
        }
        break;
      case 'done': {
        const status = msg.status || 'failed';
        state.processed = msg.processed ?? state.processed;
        state.total = msg.total ?? state.total;
        state.failed = msg.failed || state.failed;
        let errMsg = null;
        if (status === 'failed') errMsg = 'Scrape finished with failure';
        if (status === 'cancelled') errMsg = 'Stopped by user';
        await this._finish(jobId, status, errMsg);
        break;
      }
      default:
        break;
    }
  }

  async _flushProgress(jobId) {
    const state = this.jobs.get(jobId);
    if (!state) return;
    try {
      await db.query(
        `UPDATE scrape_jobs
         SET processed = $1, total_offers = COALESCE($2, total_offers), failed_offers = $3::jsonb
         WHERE id = $4 AND status IN ('queued','running','awaiting_otp','awaiting_captcha')`,
        [state.processed, state.total, JSON.stringify(state.failed || []), jobId]
      );
    } catch (err) {
      logger.warn({ err: err.message, jobId }, 'Progress flush failed');
    }
  }

  async _appendLog(jobId, level, message) {
    const state = this.jobs.get(jobId);
    if (state) {
      state.logs.push({ level, message, at: new Date().toISOString() });
      if (state.logs.length > 500) state.logs.shift();
    }
    try {
      await db.query(
        `INSERT INTO scrape_job_logs (job_id, level, message) VALUES ($1, $2, $3)`,
        [jobId, level, message]
      );
    } catch (err) {
      logger.warn({ err: err.message }, 'Failed to write job log');
    }
  }

  async _finish(jobId, status, errorMessage) {
    const state = this.jobs.get(jobId);
    if (state) state.status = status;

    const timer = this.progressTimers.get(jobId);
    if (timer) {
      clearInterval(timer);
      this.progressTimers.delete(jobId);
    }

    await db.query(
      `UPDATE scrape_jobs
       SET status = $1,
           finished_at = now(),
           error_message = $2,
           processed = COALESCE($3, processed),
           total_offers = COALESCE($4, total_offers),
           failed_offers = COALESCE($5::jsonb, failed_offers)
       WHERE id = $6`,
      [
        status,
        errorMessage || null,
        state?.processed ?? null,
        state?.total ?? null,
        state ? JSON.stringify(state.failed || []) : null,
        jobId,
      ]
    );
    const level = status === 'success' ? 'info' : status === 'cancelled' ? 'warn' : 'warn';
    await this._appendLog(jobId, level, `Job finished: ${status}`);

    // Best-effort: copy Neon offer data → office when online
    setImmediate(() => {
      const { syncOffersNeonToLocal } = require('../scraper/sync-offer-db');
      syncOffersNeonToLocal()
        .then((s) => logger.info({ s }, 'Post-job offer sync Neon → office'))
        .catch((err) => logger.warn({ err: err.message }, 'Post-job offer sync failed'));
    });
  }

  _cleanup(jobId) {
    const state = this.jobs.get(jobId);
    if (state?._onOtp) {
      otpBus.off(`otp:${jobId}`, state._onOtp);
    }
    const timer = this.progressTimers.get(jobId);
    if (timer) {
      clearInterval(timer);
      this.progressTimers.delete(jobId);
    }
    // Keep last state briefly for getStatus; remove worker ref
    if (state) state.worker = null;
  }

  submitOtp(jobId, code) {
    // Always emit — price scrape OTP uses the same bus with price job ids
    otpBus.submitOtp(jobId, code);
    const state = this.jobs.get(jobId);
    if (state?.worker) {
      state.worker.postMessage({ type: 'otp', code });
    }
  }

  async stopScrape(jobId) {
    const id = Number(jobId);
    const state = this.jobs.get(id);
    const { rows } = await db.query(`SELECT id, status FROM scrape_jobs WHERE id = $1`, [id]);
    if (!rows[0]) {
      const err = new Error(`Job #${id} not found`);
      err.status = 404;
      throw err;
    }
    if (!['queued', 'running', 'awaiting_otp', 'awaiting_captcha'].includes(rows[0].status)) {
      const err = new Error(`Job #${id} is already ${rows[0].status}`);
      err.status = 409;
      throw err;
    }

    await this._appendLog(id, 'warn', 'Stop requested by user');
    if (state) state.status = 'cancelling';
    await db.query(`UPDATE scrape_jobs SET status = 'cancelling' WHERE id = $1`, [id]);

    if (state?.worker) {
      try {
        state.worker.postMessage({ type: 'stop' });
      } catch (err) {
        logger.warn({ err: err.message, jobId: id }, 'Failed to post stop to worker');
      }

      // Hard kill if worker ignores stop (e.g. stuck in long wait)
      setTimeout(() => {
        const cur = this.jobs.get(id);
        if (cur?.worker && ['cancelling', 'running', 'queued', 'awaiting_otp', 'awaiting_captcha'].includes(cur.status)) {
          logger.warn({ jobId: id }, 'Force-terminating scrape worker');
          cur.worker.terminate().catch(() => null);
          this._finish(id, 'cancelled', 'Stopped by user').catch(() => null);
        }
      }, 8_000);
    } else {
      await this._finish(id, 'cancelled', 'Stopped by user (no live worker)');
    }

    return { jobId: id, status: 'cancelling' };
  }

  async getStatus(jobId) {
    const { rows } = await db.query(`SELECT * FROM scrape_jobs WHERE id = $1`, [jobId]);
    if (!rows[0]) return null;

    const { rows: logs } = await db.query(
      `SELECT level, message, created_at
       FROM scrape_job_logs WHERE job_id = $1
       ORDER BY id DESC LIMIT 100`,
      [jobId]
    );

    const mem = this.jobs.get(jobId);
    return {
      ...rows[0],
      logs: logs.reverse(),
      preview: mem?.preview
        ? { image: mem.preview, at: mem.previewAt }
        : null,
      inMemory: mem
        ? { status: mem.status, processed: mem.processed, total: mem.total }
        : null,
    };
  }

  getPreview(jobId) {
    const mem = this.jobs.get(Number(jobId));
    if (!mem?.preview) return null;
    return { image: mem.preview, at: mem.previewAt, status: mem.status };
  }

  sendClick(jobId, x, y) {
    const state = this.jobs.get(Number(jobId));
    if (state?.worker) {
      state.worker.postMessage({ type: 'interact_click', x, y });
      return true;
    }
    return false;
  }

  sendType(jobId, text) {
    const state = this.jobs.get(Number(jobId));
    if (state?.worker) {
      state.worker.postMessage({ type: 'interact_type', text });
      return true;
    }
    return false;
  }

  sendKey(jobId, key) {
    const state = this.jobs.get(Number(jobId));
    if (state?.worker) {
      state.worker.postMessage({ type: 'interact_key', key });
      return true;
    }
    return false;
  }

  saveSession(jobId) {
    const state = this.jobs.get(Number(jobId));
    if (state?.worker) {
      state.worker.postMessage({ type: 'interact_save_session' });
      return true;
    }
    return false;
  }

  resumeScrape(jobId) {
    const state = this.jobs.get(Number(jobId));
    if (state?.worker) {
      state.worker.postMessage({ type: 'interact_continue' });
      return true;
    }
    return false;
  }

  /**
   * Re-scrape only offers that failed on the latest same-day job.
   */
  async startRetryFailed({ triggeredBy = 'ui:retry-failed' } = {}) {
    const { rows } = await db.query(
      `SELECT id, failed_offers
       FROM scrape_jobs
       WHERE scrape_date = CURRENT_DATE
         AND failed_offers IS NOT NULL
         AND jsonb_typeof(failed_offers) = 'array'
         AND jsonb_array_length(failed_offers) > 0
       ORDER BY id DESC
       LIMIT 1`
    );
    if (!rows[0]) {
      const err = new Error('No failed offers found for today to retry');
      err.status = 404;
      throw err;
    }

    const failed = rows[0].failed_offers;
    const queue = failed.map((f, i) => ({
      i,
      offerId: f.offerId,
      title: f.offerId,
      status: 'Ongoing',
      rowIndex: f.rowIndex != null ? f.rowIndex : i,
    }));

    const jobId = await this.startScrape({
      triggeredBy: `${triggeredBy}:from-${rows[0].id}`,
      force: true,
      prefillQueue: queue,
    });
    return jobId;
  }
}

module.exports = new JobManager();
