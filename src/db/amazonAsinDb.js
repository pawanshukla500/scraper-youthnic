'use strict';

/**
 * Amazon ASIN On-Demand Product Scraper database module.
 * Uses primary Hostinger PostgreSQL pool (src/db.js).
 */

const db = require('../db');
const logger = require('../utils/logger');

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS amazon_asin_scrape_jobs (
  id            BIGSERIAL PRIMARY KEY,
  status        TEXT NOT NULL DEFAULT 'queued',
  total         INT NOT NULL DEFAULT 0,
  processed     INT NOT NULL DEFAULT 0,
  ok_count      INT NOT NULL DEFAULT 0,
  fail_count    INT NOT NULL DEFAULT 0,
  asins         JSONB NOT NULL DEFAULT '[]'::jsonb,
  options       JSONB NOT NULL DEFAULT '{}'::jsonb,
  triggered_by  TEXT,
  error_message TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at    TIMESTAMPTZ,
  finished_at   TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_amz_asin_jobs_status ON amazon_asin_scrape_jobs(status, id DESC);

CREATE TABLE IF NOT EXISTS amazon_asin_scrape_items (
  id                    BIGSERIAL PRIMARY KEY,
  job_id                BIGINT NOT NULL REFERENCES amazon_asin_scrape_jobs(id) ON DELETE CASCADE,
  asin                  TEXT NOT NULL,
  title                 TEXT,
  brand                 TEXT,
  standard_price        NUMERIC(12,2),
  maximum_retail_price  NUMERIC(12,2),
  discount_amount       NUMERIC(12,2),
  discount_percent      INT,
  rating                NUMERIC(3,2),
  review_count          INT,
  availability          TEXT,
  in_stock              BOOLEAN DEFAULT true,
  bsr_rank              INT,
  bsr_category          TEXT,
  badges                JSONB NOT NULL DEFAULT '[]'::jsonb,
  bullet_points         JSONB NOT NULL DEFAULT '[]'::jsonb,
  color                 TEXT,
  material              TEXT,
  manufacturer          TEXT,
  product_url           TEXT,
  image_url             TEXT,
  status                TEXT NOT NULL DEFAULT 'ok',
  error_message         TEXT,
  scraped_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_amz_asin_items_job ON amazon_asin_scrape_items(job_id, id);
CREATE INDEX IF NOT EXISTS idx_amz_asin_items_asin ON amazon_asin_scrape_items(asin);

CREATE TABLE IF NOT EXISTS amazon_asin_scrape_job_logs (
  id         BIGSERIAL PRIMARY KEY,
  job_id     BIGINT NOT NULL REFERENCES amazon_asin_scrape_jobs(id) ON DELETE CASCADE,
  level      TEXT NOT NULL DEFAULT 'info',
  message    TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_amz_asin_logs_job ON amazon_asin_scrape_job_logs(job_id, id);
`;

let schemaReady = false;

async function ensureSchema() {
  if (schemaReady) return;
  await db.query(SCHEMA_SQL);
  await db.query(`
    ALTER TABLE IF EXISTS amazon_asin_scrape_jobs
      ADD COLUMN IF NOT EXISTS claimed_by_device TEXT,
      ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;
  `);
  schemaReady = true;
  logger.info('amazon_asin_scrape tables ready in primary DB');
}

async function query(text, params) {
  await ensureSchema();
  return db.query(text, params);
}

module.exports = {
  ensureSchema,
  query,
};
