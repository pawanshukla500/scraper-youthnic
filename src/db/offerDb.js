'use strict';

/**
 * Offer scrape database (Neon via OFFER_DATABASE_URL || PRICE_DATABASE_URL).
 * Writes here during scrape even when office Postgres is offline.
 * Falls back to DATABASE_URL when no Neon URL is set.
 */

const { Pool } = require('pg');
const config = require('../config');
const logger = require('../utils/logger');

const connectionString =
  config.offerDatabaseUrl || config.priceDatabaseUrl || config.databaseUrl;

function looksLocal(url) {
  return /@:?(127\.0\.0\.1|localhost)(:|\/)/i.test(String(url || ''));
}

/** Remote = cloud host needing SSL (Neon etc.). Localhost Hostinger PG is NOT remote. */
const isRemote =
  !looksLocal(connectionString) &&
  (/neon\.tech/i.test(connectionString || '') ||
    /sslmode=require/i.test(connectionString || '') ||
    Boolean(
      (config.offerDatabaseUrl || config.priceDatabaseUrl) &&
        !looksLocal(config.offerDatabaseUrl || config.priceDatabaseUrl)
    ));

const pool = new Pool({
  connectionString,
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 20_000,
  ssl:
    isRemote || /neon\.tech|sslmode=require/i.test(connectionString || '')
      ? { rejectUnauthorized: false }
      : undefined,
});

pool.on('error', (err) => {
  logger.error({ err }, 'Unexpected offer DB pool error');
});

function getRelay() {
  const r = global.__fdwDbRelay;
  return r && typeof r.isActive === 'function' && r.isActive('offer') ? r : null;
}

async function query(text, params) {
  const relay = getRelay();
  if (relay) return relay.query('offer', text, params);
  return pool.query(text, params);
}

async function withClient(fn) {
  const relay = getRelay();
  if (relay) return relay.withClient('offer', fn);
  const client = await pool.connect();
  try {
    return await fn(client);
  } finally {
    client.release();
  }
}

async function withTransaction(fn) {
  const relay = getRelay();
  if (relay) return relay.withTransaction('offer', fn);
  return withClient(async (client) => {
    await client.query('BEGIN');
    try {
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    }
  });
}

async function ping() {
  const relay = getRelay();
  if (relay) {
    try {
      const r = await relay.ping('offer');
      return Boolean(r && r.ok);
    } catch {
      return false;
    }
  }
  try {
    await pool.query('SELECT 1');
    return true;
  } catch {
    return false;
  }
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS seller_sessions (
  id                SERIAL PRIMARY KEY,
  seller_email      TEXT NOT NULL UNIQUE,
  cookies_json      JSONB NOT NULL DEFAULT '[]'::jsonb,
  local_storage     JSONB NOT NULL DEFAULT '{}'::jsonb,
  is_logged_in      BOOLEAN NOT NULL DEFAULT FALSE,
  last_login_at     TIMESTAMPTZ,
  last_validated_at TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS scrape_jobs (
  id              SERIAL PRIMARY KEY,
  status          TEXT NOT NULL,
  started_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at     TIMESTAMPTZ,
  scrape_date     DATE NOT NULL DEFAULT (CURRENT_DATE),
  total_offers    INT,
  processed       INT DEFAULT 0,
  failed_offers   JSONB DEFAULT '[]'::jsonb,
  error_message   TEXT,
  triggered_by    TEXT,
  offer_queue     JSONB NOT NULL DEFAULT '[]'::jsonb
);

CREATE TABLE IF NOT EXISTS offers (
  offer_id          TEXT PRIMARY KEY,
  title             TEXT,
  offer_type        TEXT,
  status            TEXT,
  discount_text     TEXT,
  discount_pct      NUMERIC(8,2),
  start_date        TIMESTAMPTZ,
  end_date          TIMESTAMPTZ,
  last_scraped_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_job_id       INT REFERENCES scrape_jobs(id),
  raw_meta          JSONB
);
CREATE INDEX IF NOT EXISTS idx_offers_status ON offers(status);
CREATE INDEX IF NOT EXISTS idx_offers_type ON offers(offer_type);
CREATE INDEX IF NOT EXISTS idx_offers_end_date ON offers(end_date);
CREATE INDEX IF NOT EXISTS idx_offers_last_scraped ON offers(last_scraped_at DESC);

CREATE TABLE IF NOT EXISTS offer_listings (
  id                BIGSERIAL PRIMARY KEY,
  offer_id          TEXT NOT NULL REFERENCES offers(offer_id) ON DELETE CASCADE,
  scrape_date       DATE NOT NULL,
  downloaded_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  job_id            INT REFERENCES scrape_jobs(id),
  listing_id        TEXT,
  fsn               TEXT,
  sku               TEXT,
  mrp               NUMERIC(12,2),
  selling_price     NUMERIC(12,2),
  benchmark_price   NUMERIC(12,2),
  raw_row           JSONB,
  UNIQUE (offer_id, listing_id, scrape_date)
);
CREATE INDEX IF NOT EXISTS idx_offer_listings_offer_id ON offer_listings(offer_id);
CREATE INDEX IF NOT EXISTS idx_offer_listings_sku ON offer_listings(sku);
CREATE INDEX IF NOT EXISTS idx_offer_listings_fsn ON offer_listings(fsn);
CREATE INDEX IF NOT EXISTS idx_offer_listings_scrape_date ON offer_listings(scrape_date DESC);
CREATE INDEX IF NOT EXISTS idx_offer_listings_listing_id ON offer_listings(listing_id);
CREATE INDEX IF NOT EXISTS idx_offer_listings_downloaded ON offer_listings(downloaded_at DESC);

CREATE TABLE IF NOT EXISTS sku_eligibility_daily (
  id                BIGSERIAL PRIMARY KEY,
  scrape_date       DATE NOT NULL,
  offer_id          TEXT NOT NULL REFERENCES offers(offer_id) ON DELETE CASCADE,
  listing_id        TEXT,
  fsn               TEXT,
  sku               TEXT NOT NULL,
  offer_title       TEXT,
  offer_status      TEXT,
  offer_type        TEXT,
  discount_text     TEXT,
  offer_start       TIMESTAMPTZ,
  offer_end         TIMESTAMPTZ,
  mrp               NUMERIC(12,2),
  selling_price     NUMERIC(12,2),
  benchmark_price   NUMERIC(12,2),
  downloaded_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (scrape_date, offer_id, sku, listing_id)
);
CREATE INDEX IF NOT EXISTS idx_elig_sku_date ON sku_eligibility_daily(sku, scrape_date DESC);
CREATE INDEX IF NOT EXISTS idx_elig_offer_date ON sku_eligibility_daily(offer_id, scrape_date DESC);
CREATE INDEX IF NOT EXISTS idx_elig_date ON sku_eligibility_daily(scrape_date DESC);

CREATE TABLE IF NOT EXISTS listing_first_seen (
  offer_id      TEXT NOT NULL REFERENCES offers(offer_id) ON DELETE CASCADE,
  listing_id    TEXT NOT NULL,
  fsn           TEXT,
  sku           TEXT,
  first_seen_on DATE NOT NULL,
  first_job_id  INT REFERENCES scrape_jobs(id),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (offer_id, listing_id)
);
CREATE INDEX IF NOT EXISTS idx_listing_first_seen_date ON listing_first_seen(first_seen_on DESC);

CREATE TABLE IF NOT EXISTS scrape_job_logs (
  id         BIGSERIAL PRIMARY KEY,
  job_id     INT NOT NULL REFERENCES scrape_jobs(id) ON DELETE CASCADE,
  level      TEXT NOT NULL DEFAULT 'info',
  message    TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_scrape_job_logs_job_id ON scrape_job_logs(job_id, id);

CREATE TABLE IF NOT EXISTS unique_listings (
  listing_id     TEXT PRIMARY KEY,
  fsn            TEXT NOT NULL,
  sku            TEXT,
  first_seen_on  DATE NOT NULL DEFAULT CURRENT_DATE,
  last_seen_on   DATE NOT NULL DEFAULT CURRENT_DATE,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS offer_sync_state (
  key        TEXT PRIMARY KEY,
  value      TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS recall_scrape_jobs (
  id               SERIAL PRIMARY KEY,
  status           TEXT NOT NULL CHECK (
    status IN ('queued','running','awaiting_otp','success','partial','failed','cancelled')
  ),
  started_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at      TIMESTAMPTZ,
  scrape_date      DATE NOT NULL DEFAULT CURRENT_DATE,
  total_recalls    INT DEFAULT 0,
  processed        INT DEFAULT 0,
  skipped          INT DEFAULT 0,
  appended_rows    INT DEFAULT 0,
  failed_recalls   JSONB NOT NULL DEFAULT '[]'::jsonb,
  error_message    TEXT,
  triggered_by     TEXT
);

CREATE TABLE IF NOT EXISTS recall_scrape_job_logs (
  id          BIGSERIAL PRIMARY KEY,
  job_id      INT NOT NULL REFERENCES recall_scrape_jobs(id) ON DELETE CASCADE,
  level       TEXT NOT NULL DEFAULT 'info',
  message     TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_recall_job_logs_job ON recall_scrape_job_logs(job_id, id);

CREATE TABLE IF NOT EXISTS flipkart_recall_candidates (
  id                BIGSERIAL PRIMARY KEY,
  recall_id         TEXT NOT NULL,
  recall_search_id  TEXT NOT NULL,
  warehouse_id      TEXT NOT NULL,
  current_status    TEXT NOT NULL,
  action_date       TIMESTAMPTZ,
  action_key        TEXT NOT NULL DEFAULT '',
  raw_row           JSONB NOT NULL DEFAULT '{}'::jsonb,
  first_seen_job_id INT REFERENCES recall_scrape_jobs(id),
  last_seen_job_id  INT REFERENCES recall_scrape_jobs(id),
  detail_rows       INT NOT NULL DEFAULT 0,
  appended_rows     INT NOT NULL DEFAULT 0,
  sheet_appended_at TIMESTAMPTZ,
  skip_reason       TEXT,
  error_message     TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (recall_id, warehouse_id, action_key)
);
CREATE INDEX IF NOT EXISTS idx_recall_candidates_recall ON flipkart_recall_candidates(recall_id);
CREATE INDEX IF NOT EXISTS idx_recall_candidates_status ON flipkart_recall_candidates(current_status);
CREATE INDEX IF NOT EXISTS idx_recall_candidates_updated ON flipkart_recall_candidates(updated_at DESC);

CREATE TABLE IF NOT EXISTS flipkart_recall_detail_rows (
  id                    BIGSERIAL PRIMARY KEY,
  recall_id             TEXT NOT NULL,
  recall_search_id      TEXT NOT NULL,
  warehouse_id          TEXT NOT NULL,
  action_date           TIMESTAMPTZ,
  row_key               TEXT NOT NULL,
  product_name          TEXT,
  fsn                   TEXT,
  listing_id            TEXT,
  sku_id                TEXT,
  model_id              TEXT,
  style_code            TEXT,
  size                  TEXT,
  color                 TEXT,
  isbn                  TEXT,
  brand                 TEXT,
  requested_quantity    NUMERIC(12,2),
  dispatched_quantity   NUMERIC(12,2),
  delivered_quantity    NUMERIC(12,2),
  wsn                   TEXT,
  order_id              TEXT,
  return_id             TEXT,
  investigation_reason  TEXT,
  return_reason         TEXT,
  spf                   TEXT,
  raw_row               JSONB NOT NULL DEFAULT '{}'::jsonb,
  job_id                INT REFERENCES recall_scrape_jobs(id),
  appended_at           TIMESTAMPTZ,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (recall_id, row_key)
);
CREATE INDEX IF NOT EXISTS idx_recall_detail_recall ON flipkart_recall_detail_rows(recall_id);
CREATE INDEX IF NOT EXISTS idx_recall_detail_appended ON flipkart_recall_detail_rows(appended_at DESC);

CREATE TABLE IF NOT EXISTS active_listing_catalog (
  listing_id     TEXT PRIMARY KEY,
  fsn            TEXT NOT NULL,
  sku            TEXT,
  product_title  TEXT,
  sub_category   TEXT,
  mrp            NUMERIC(12,2),
  first_seen_on  DATE NOT NULL DEFAULT CURRENT_DATE,
  last_seen_on   DATE NOT NULL DEFAULT CURRENT_DATE,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_active_catalog_fsn ON active_listing_catalog(fsn);
CREATE INDEX IF NOT EXISTS idx_active_catalog_sku ON active_listing_catalog(sku);
CREATE INDEX IF NOT EXISTS idx_active_catalog_first_seen ON active_listing_catalog(first_seen_on DESC);
CREATE INDEX IF NOT EXISTS idx_active_catalog_last_seen ON active_listing_catalog(last_seen_on DESC);

CREATE TABLE IF NOT EXISTS active_listing_jobs (
  id              SERIAL PRIMARY KEY,
  status          TEXT NOT NULL CHECK (
    status IN ('queued','running','awaiting_otp','success','partial','failed','cancelled')
  ),
  started_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at     TIMESTAMPTZ,
  scrape_date     DATE NOT NULL DEFAULT CURRENT_DATE,
  total_listings  INT DEFAULT 0,
  new_listings    INT DEFAULT 0,
  updated_listings INT DEFAULT 0,
  file_name       TEXT,
  error_message   TEXT,
  triggered_by    TEXT
);

CREATE TABLE IF NOT EXISTS active_listing_job_logs (
  id         BIGSERIAL PRIMARY KEY,
  job_id     INT NOT NULL REFERENCES active_listing_jobs(id) ON DELETE CASCADE,
  level      TEXT NOT NULL DEFAULT 'info',
  message    TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_active_job_logs_job ON active_listing_job_logs(job_id, id);

CREATE TABLE IF NOT EXISTS active_listing_daily_metrics (
  id              BIGSERIAL PRIMARY KEY,
  listing_id      TEXT NOT NULL REFERENCES active_listing_catalog(listing_id) ON DELETE CASCADE,
  metric_date     DATE NOT NULL,
  system_stock    NUMERIC,
  your_stock      NUMERIC,
  selling_price   NUMERIC(12,2),
  bank_settlement NUMERIC(12,2),
  listing_status  TEXT,
  mrp             NUMERIC(12,2),
  benchmark_price NUMERIC(12,2),
  job_id          INT REFERENCES active_listing_jobs(id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (listing_id, metric_date)
);
CREATE INDEX IF NOT EXISTS idx_active_metrics_date ON active_listing_daily_metrics(metric_date DESC);
CREATE INDEX IF NOT EXISTS idx_active_metrics_listing ON active_listing_daily_metrics(listing_id);
CREATE INDEX IF NOT EXISTS idx_active_metrics_listing_date ON active_listing_daily_metrics(listing_id, metric_date);
CREATE INDEX IF NOT EXISTS idx_active_metrics_date_prices ON active_listing_daily_metrics(metric_date, bank_settlement, selling_price);
CREATE INDEX IF NOT EXISTS idx_active_catalog_sku_listing ON active_listing_catalog(sku, listing_id);
CREATE INDEX IF NOT EXISTS idx_active_catalog_fsn_listing ON active_listing_catalog(fsn, listing_id);
CREATE TABLE IF NOT EXISTS flipkart_rate_cards (
  fsn          TEXT NOT NULL,
  fulfillment  TEXT NOT NULL CHECK (fulfillment IN ('seller', 'fbf')),
  section      TEXT NOT NULL CHECK (section IN ('commission', 'fixed_fee', 'reverse_shipping_fee', 'collection_fee', 'pick_pack')),
  rows_json    JSONB NOT NULL DEFAULT '[]'::jsonb,
  scraped_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (fsn, fulfillment, section)
);
CREATE INDEX IF NOT EXISTS idx_rate_cards_fsn ON flipkart_rate_cards(fsn);
CREATE INDEX IF NOT EXISTS idx_rate_cards_scraped ON flipkart_rate_cards(scraped_at DESC);
CREATE TABLE IF NOT EXISTS recall_otp_relay (
  id         SERIAL PRIMARY KEY,
  job_id     INTEGER NOT NULL,
  code       TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  consumed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_recall_otp_relay_open ON recall_otp_relay(job_id) WHERE consumed_at IS NULL;
CREATE TABLE IF NOT EXISTS active_listings_otp_relay (
  id          SERIAL PRIMARY KEY,
  job_id      INTEGER NOT NULL,
  code        TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  consumed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_active_listings_otp_relay_open ON active_listings_otp_relay(job_id) WHERE consumed_at IS NULL;
`;

let schemaReady = false;

async function ensureSchema() {
  if (schemaReady) return;
  await query(SCHEMA_SQL);
  // Widen status check if an older CHECK exists — recreate safely
  try {
    await query(`
      DO $$
      BEGIN
        ALTER TABLE scrape_jobs DROP CONSTRAINT IF EXISTS scrape_jobs_status_check;
      EXCEPTION WHEN undefined_table THEN NULL;
      END $$;
    `);
  } catch (_) {
    /* ignore */
  }
  try {
    await query(`
      ALTER TABLE recall_scrape_jobs DROP CONSTRAINT IF EXISTS recall_scrape_jobs_status_check;
      ALTER TABLE recall_scrape_jobs ADD CONSTRAINT recall_scrape_jobs_status_check
        CHECK (status IN ('queued','running','awaiting_otp','success','partial','failed','cancelled'));
      ALTER TABLE flipkart_recall_candidates
        ADD COLUMN IF NOT EXISTS action_key TEXT NOT NULL DEFAULT '',
        ADD COLUMN IF NOT EXISTS detail_rows INT NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS appended_rows INT NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS sheet_appended_at TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS skip_reason TEXT,
        ADD COLUMN IF NOT EXISTS error_message TEXT;
    `);
  } catch (err) {
    logger.warn({ err: err.message }, 'Recall schema migrate skipped');
  }
  try {
    await query(`
      ALTER TABLE IF EXISTS scrape_jobs
        ADD COLUMN IF NOT EXISTS options JSONB NOT NULL DEFAULT '{}'::jsonb,
        ADD COLUMN IF NOT EXISTS claimed_by_device TEXT,
        ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;
      ALTER TABLE IF EXISTS recall_scrape_jobs
        ADD COLUMN IF NOT EXISTS options JSONB NOT NULL DEFAULT '{}'::jsonb,
        ADD COLUMN IF NOT EXISTS claimed_by_device TEXT,
        ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;
      ALTER TABLE IF EXISTS active_listing_jobs
        ADD COLUMN IF NOT EXISTS claimed_by_device TEXT,
        ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;
    `);
  } catch (err) {
    logger.warn({ err: err.message }, 'Offer job claim columns migrate skipped');
  }
  schemaReady = true;
  logger.info(
    { target: isRemote ? 'neon' : 'local', hostHint: isRemote ? 'neon.tech' : 'DATABASE_URL' },
    'Offer DB schema ready'
  );
}

module.exports = {
  pool,
  query,
  withClient,
  withTransaction,
  ping,
  ensureSchema,
  isRemote,
  connectionString: connectionString.replace(/:[^:@/]+@/, ':***@'),
};
