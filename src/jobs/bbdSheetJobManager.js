'use strict';

const priceDb = require('../db/priceDb');
const logger = require('../utils/logger');
const {
  runBbdSheetPriceScrape,
  loadSheetRows,
  resolveDateColumn,
  DEFAULT_SHEET_ID,
  DEFAULT_SHEET_NAME,
} = require('../scraper/bbd-sheet-price-runner');

class BbdSheetJobManager {
  constructor() {
    this.activePromise = null;
    this.activeJobId = null;
    this.preview = null;
    this.previewAt = null;
    this.previewJobId = null;
    this.schemaReady = false;
  }

  async ensureSchema() {
    if (this.schemaReady) return;
    await priceDb.ensureSchema();
    await priceDb.query(`
      CREATE TABLE IF NOT EXISTS bbd_sheet_price_jobs (
        id              SERIAL PRIMARY KEY,
        status          TEXT NOT NULL CHECK (
          status IN ('queued','running','success','partial','failed','cancelled')
        ),
        started_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
        finished_at     TIMESTAMPTZ,
        scrape_date     DATE NOT NULL DEFAULT (CURRENT_DATE),
        sheet_id        TEXT NOT NULL,
        sheet_name      TEXT NOT NULL,
        target_column   TEXT DEFAULT 'M',
        total           INT DEFAULT 0,
        processed       INT DEFAULT 0,
        ok_count        INT DEFAULT 0,
        fail_count      INT DEFAULT 0,
        error_message   TEXT,
        triggered_by    TEXT
      );

      CREATE TABLE IF NOT EXISTS bbd_sheet_price_job_logs (
        id         BIGSERIAL PRIMARY KEY,
        job_id     INT NOT NULL REFERENCES bbd_sheet_price_jobs(id) ON DELETE CASCADE,
        level      TEXT NOT NULL DEFAULT 'info',
        message    TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS idx_bbd_job_logs_job ON bbd_sheet_price_job_logs(job_id, id);
    `);
    this.schemaReady = true;
  }

  setPreview(jobId, imageBase64) {
    if (!imageBase64) return;
    this.preview = imageBase64;
    this.previewAt = new Date().toISOString();
    this.previewJobId = Number(jobId);
  }

  getPreview(jobId) {
    const id = Number(jobId);
    if (!this.preview || this.previewJobId !== id) return null;
    return { image: this.preview, at: this.previewAt, status: 'ok' };
  }

  clearPreview() {
    this.preview = null;
    this.previewAt = null;
    this.previewJobId = null;
  }

  async hasActiveJob() {
    await this.ensureSchema();
    const { rows } = await priceDb.query(
      `SELECT id, status FROM bbd_sheet_price_jobs
       WHERE status IN ('queued','running')
       ORDER BY id DESC LIMIT 1`
    );
    return rows[0] || null;
  }

  async getJob(jobId) {
    await this.ensureSchema();
    const { rows } = await priceDb.query(
      `SELECT * FROM bbd_sheet_price_jobs WHERE id = $1`,
      [jobId]
    );
    return rows[0] || null;
  }

  async recentJobs(limit = 10) {
    await this.ensureSchema();
    const { rows } = await priceDb.query(
      `SELECT * FROM bbd_sheet_price_jobs ORDER BY id DESC LIMIT $1`,
      [limit]
    );
    return rows;
  }

  async getLogs(jobId, afterId = 0) {
    await this.ensureSchema();
    const { rows } = await priceDb.query(
      `SELECT id, level, message, created_at
       FROM bbd_sheet_price_job_logs
       WHERE job_id = $1 AND id > $2
       ORDER BY id ASC LIMIT 200`,
      [jobId, afterId]
    );
    return rows;
  }

  async getSheetStats({ spreadsheetId = DEFAULT_SHEET_ID, sheetName = DEFAULT_SHEET_NAME } = {}) {
    const scrapeDate = new Date().toISOString().slice(0, 10);
    const { targetColIndex, colLetter, headerLabel } = await resolveDateColumn(spreadsheetId, sheetName, scrapeDate);
    const items = await loadSheetRows(spreadsheetId, sheetName, targetColIndex);
    const priced = items.filter((it) => it.isDone).length;
    const pending = items.length - priced;

    return {
      spreadsheetId,
      sheetName,
      targetColIndex,
      colLetter,
      headerLabel,
      total: items.length,
      priced,
      pending,
    };
  }

  async startJob({ triggeredBy = 'ui', force = false, spreadsheetId = DEFAULT_SHEET_ID, sheetName = DEFAULT_SHEET_NAME, workers = 3 } = {}) {
    await this.ensureSchema();

    const active = await this.hasActiveJob();
    if (active) {
      logger.warn({ activeJobId: active.id, triggeredBy }, 'Cancelling previous active BBD sheet job');
      await priceDb.query(
        `UPDATE bbd_sheet_price_jobs
         SET status = 'cancelled', error_message = 'Superseded by user restart', finished_at = now()
         WHERE id = $1 AND status IN ('queued','running')`,
        [active.id]
      );
      const prev = this.activePromise;
      this.activeJobId = null;
      this.activePromise = null;
      if (prev) {
        try {
          await Promise.race([prev.catch(() => null), new Promise((r) => setTimeout(r, 10_000))]);
        } catch (_) {}
      }
    }

    const { rows } = await priceDb.query(
      `INSERT INTO bbd_sheet_price_jobs (status, triggered_by, sheet_id, sheet_name)
       VALUES ('queued', $1, $2, $3)
       RETURNING id`,
      [triggeredBy, spreadsheetId, sheetName]
    );

    const jobId = rows[0].id;
    this.activeJobId = jobId;
    this.clearPreview();

    this.activePromise = runBbdSheetPriceScrape(jobId, {
      force,
      spreadsheetId,
      sheetName,
      workers,
    })
      .catch(async (err) => {
        logger.error({ err: err.message, jobId }, 'BBD Sheet price scrape crashed');
      })
      .finally(() => {
        if (this.activeJobId === jobId) {
          this.activeJobId = null;
          this.activePromise = null;
        }
      });

    return jobId;
  }

  async stopJob() {
    const active = await this.hasActiveJob();
    if (!active) return null;
    await priceDb.query(
      `UPDATE bbd_sheet_price_jobs
       SET status = 'cancelled', finished_at = now()
       WHERE id = $1 AND status IN ('queued','running')`,
      [active.id]
    );
    return active.id;
  }
}

module.exports = new BbdSheetJobManager();
