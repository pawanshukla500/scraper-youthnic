'use strict';

/**
 * Price scrape database (PRICE_DATABASE_URL or DATABASE_URL).
 * On Hostinger this is local Postgres; office sync is optional when reachable.
 */

const { Pool } = require('pg');
const config = require('../config');
const logger = require('../utils/logger');

const connectionString = config.priceDatabaseUrl || config.databaseUrl;

function looksLocal(url) {
  return /@:?(127\.0\.0\.1|localhost)(:|\/)/i.test(String(url || ''));
}

const isRemote =
  !looksLocal(connectionString) &&
  (/neon\.tech/i.test(connectionString || '') ||
    /sslmode=require/i.test(connectionString || '') ||
    Boolean(config.priceDatabaseUrl && !looksLocal(config.priceDatabaseUrl)));

const pool = new Pool({
  connectionString,
  max: 6,
  idleTimeoutMillis: 15_000,
  connectionTimeoutMillis: 15_000,
  ssl:
    isRemote || /neon\.tech|sslmode=require/i.test(connectionString || '')
      ? { rejectUnauthorized: false }
      : undefined,
});

pool.on('error', (err) => {
  logger.error({ err }, 'Unexpected price DB pool error');
});

function getRelay() {
  const r = global.__fdwDbRelay;
  return r && typeof r.isActive === 'function' && r.isActive('price') ? r : null;
}

async function query(text, params) {
  const relay = getRelay();
  if (relay) return relay.query('price', text, params);
  return pool.query(text, params);
}

async function withClient(fn) {
  const relay = getRelay();
  if (relay) return relay.withClient('price', fn);
  const client = await pool.connect();
  try {
    return await fn(client);
  } finally {
    client.release();
  }
}

async function ping() {
  const relay = getRelay();
  if (relay) {
    try {
      const r = await relay.ping('price');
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
CREATE TABLE IF NOT EXISTS unique_listings (
  listing_id     TEXT PRIMARY KEY,
  fsn            TEXT NOT NULL,
  sku            TEXT,
  first_seen_on  DATE NOT NULL DEFAULT CURRENT_DATE,
  last_seen_on   DATE NOT NULL DEFAULT CURRENT_DATE,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_unique_listings_fsn ON unique_listings(fsn);
CREATE INDEX IF NOT EXISTS idx_unique_listings_last_seen ON unique_listings(last_seen_on DESC);

CREATE TABLE IF NOT EXISTS listing_selling_prices (
  id              BIGSERIAL PRIMARY KEY,
  listing_id      TEXT NOT NULL REFERENCES unique_listings(listing_id) ON DELETE CASCADE,
  price_date      DATE NOT NULL,
  selling_price   NUMERIC(12,2),
  status          TEXT NOT NULL DEFAULT 'ok',
  error_message   TEXT,
  scraped_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  job_id          INT,
  attempt_count   INT NOT NULL DEFAULT 0,
  UNIQUE (listing_id, price_date)
);
CREATE INDEX IF NOT EXISTS idx_listing_prices_date ON listing_selling_prices(price_date DESC);
CREATE INDEX IF NOT EXISTS idx_listing_prices_listing ON listing_selling_prices(listing_id);
CREATE INDEX IF NOT EXISTS idx_listing_prices_scraped ON listing_selling_prices(scraped_at DESC);

CREATE TABLE IF NOT EXISTS price_scrape_jobs (
  id              SERIAL PRIMARY KEY,
  status          TEXT NOT NULL CHECK (
    status IN ('queued','running','awaiting_otp','success','partial','failed','cancelled')
  ),
  started_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at     TIMESTAMPTZ,
  scrape_date     DATE NOT NULL DEFAULT (CURRENT_DATE),
  total           INT DEFAULT 0,
  processed       INT DEFAULT 0,
  ok_count        INT DEFAULT 0,
  fail_count      INT DEFAULT 0,
  error_message   TEXT,
  triggered_by    TEXT
);

CREATE TABLE IF NOT EXISTS price_browser_sessions (
  session_key  TEXT PRIMARY KEY,
  cookies_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS price_scrape_job_logs (
  id         BIGSERIAL PRIMARY KEY,
  job_id     INT NOT NULL REFERENCES price_scrape_jobs(id) ON DELETE CASCADE,
  level      TEXT NOT NULL DEFAULT 'info',
  message    TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_price_job_logs_job ON price_scrape_job_logs(job_id, id);

CREATE TABLE IF NOT EXISTS price_sync_state (
  key        TEXT PRIMARY KEY,
  value      TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
`;

let schemaReady = false;

/** Max scrape attempts per listing/day before auto-resume stops (default 2). */
function maxListingAttempts() {
  const n = Number(process.env.PRICE_MAX_LISTING_ATTEMPTS || 2);
  return Math.max(1, Math.min(5, Number.isFinite(n) ? n : 2));
}

async function ensureSchema() {
  if (schemaReady) return;
  await query(SCHEMA_SQL);
  // Existing DBs may still have the old status CHECK without awaiting_otp
  try {
    await query(`
      ALTER TABLE price_scrape_jobs DROP CONSTRAINT IF EXISTS price_scrape_jobs_status_check;
      ALTER TABLE price_scrape_jobs ADD CONSTRAINT price_scrape_jobs_status_check
        CHECK (status IN ('queued','running','awaiting_otp','success','partial','failed','cancelled'));
    `);
  } catch (err) {
    logger.warn({ err: err.message }, 'price_scrape_jobs status constraint migrate skipped');
  }
  try {
    await query(`
      ALTER TABLE listing_selling_prices
        ADD COLUMN IF NOT EXISTS attempt_count INT NOT NULL DEFAULT 0
    `);
  } catch (err) {
    logger.warn({ err: err.message }, 'listing_selling_prices.attempt_count migrate skipped');
  }
  // One-time: stop today's already-failed rows from being re-queued forever by resume cron
  try {
    const { rows: flag } = await query(
      `SELECT value FROM price_sync_state WHERE key = 'attempt_count_backfill_v1'`
    );
    if (!flag.length) {
      const max = maxListingAttempts();
      await query(
        `UPDATE listing_selling_prices
         SET attempt_count = GREATEST(COALESCE(attempt_count, 0), $1)
         WHERE price_date = CURRENT_DATE
           AND selling_price IS NULL
           AND status IN ('error', 'unavailable')`,
        [max]
      );
      await query(
        `INSERT INTO price_sync_state (key, value, updated_at)
         VALUES ('attempt_count_backfill_v1', '1', now())
         ON CONFLICT (key) DO UPDATE SET value = '1', updated_at = now()`
      );
      logger.info({ max }, 'Backfilled attempt_count for exhausted price failures today');
    }
  } catch (err) {
    logger.warn({ err: err.message }, 'attempt_count backfill skipped');
  }
  try {
    await query(`
      ALTER TABLE IF EXISTS price_scrape_jobs
        ADD COLUMN IF NOT EXISTS options JSONB NOT NULL DEFAULT '{}'::jsonb,
        ADD COLUMN IF NOT EXISTS claimed_by_device TEXT,
        ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;
    `);
  } catch (err) {
    logger.warn({ err: err.message }, 'price_scrape_jobs claim columns migrate skipped');
  }
  schemaReady = true;
  logger.info(
    { target: isRemote ? 'remote' : 'local', hostHint: isRemote ? 'remote' : 'DATABASE_URL' },
    'Price DB schema ready'
  );
}

module.exports = {
  pool,
  query,
  withClient,
  ping,
  ensureSchema,
  maxListingAttempts,
  isRemote,
  connectionString: connectionString.replace(/:[^:@/]+@/, ':***@'),
};
