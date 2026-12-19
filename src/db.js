'use strict';

/**
 * Primary app database (Hostinger Postgres): users, settings, alerts, scrape data.
 * Neon is used only for authentication (Neon Auth) — not for business data storage.
 */

const { Pool } = require('pg');
const config = require('./config');
const logger = require('./utils/logger');

const isNeon = /neon\.tech/i.test(config.databaseUrl || '');

const pool = new Pool({
  connectionString: config.databaseUrl,
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 15_000,
  ssl:
    isNeon || /sslmode=require/i.test(config.databaseUrl || '')
      ? { rejectUnauthorized: false }
      : undefined,
});

pool.on('error', (err) => {
  logger.error({ err }, 'Unexpected PostgreSQL pool error');
});

function getRelay() {
  const r = global.__fdwDbRelay;
  return r && typeof r.isActive === 'function' && r.isActive('primary') ? r : null;
}

async function query(text, params) {
  const relay = getRelay();
  if (relay) return relay.query('primary', text, params);
  return pool.query(text, params);
}

async function withClient(fn) {
  const relay = getRelay();
  if (relay) return relay.withClient('primary', fn);
  const client = await pool.connect();
  try {
    return await fn(client);
  } finally {
    client.release();
  }
}

async function withTransaction(fn) {
  const relay = getRelay();
  if (relay) return relay.withTransaction('primary', fn);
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

const APP_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS users (
  id            SERIAL PRIMARY KEY,
  name          TEXT NOT NULL,
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin','member','viewer')),
  neon_user_id  TEXT UNIQUE,
  access        JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_login_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);

CREATE TABLE IF NOT EXISTS app_settings (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by  INT REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS alert_log (
  id         BIGSERIAL PRIMARY KEY,
  kind       TEXT NOT NULL,
  message    TEXT NOT NULL,
  meta       JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_alert_log_created ON alert_log(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_alert_log_kind ON alert_log(kind);

CREATE TABLE IF NOT EXISTS email_delivery_log (
  id               BIGSERIAL PRIMARY KEY,
  provider         TEXT NOT NULL,
  message_id       TEXT,
  kind             TEXT,
  subject          TEXT NOT NULL,
  sender           TEXT,
  recipients       JSONB NOT NULL DEFAULT '[]'::jsonb,
  cc               JSONB NOT NULL DEFAULT '[]'::jsonb,
  bcc              JSONB NOT NULL DEFAULT '[]'::jsonb,
  attachment_names JSONB NOT NULL DEFAULT '[]'::jsonb,
  status           TEXT NOT NULL,
  response_status  INT,
  error_message    TEXT,
  provider_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  provider_created_at TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_email_delivery_created ON email_delivery_log(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_email_delivery_status ON email_delivery_log(status, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_email_delivery_provider_message
  ON email_delivery_log(provider, message_id) WHERE message_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS password_reset_tokens (
  id         BIGSERIAL PRIMARY KEY,
  user_id    INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at    TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_password_reset_user ON password_reset_tokens(user_id);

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
`;

const APP_SCHEMA_MIGRATIONS = `
ALTER TABLE users ADD COLUMN IF NOT EXISTS neon_user_id TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS access JSONB NOT NULL DEFAULT '{}'::jsonb;
DO $$ BEGIN
  ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
  ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('admin','member','viewer'));
EXCEPTION WHEN others THEN NULL;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_neon_user_id ON users(neon_user_id) WHERE neon_user_id IS NOT NULL;
ALTER TABLE IF EXISTS active_listing_jobs
  ADD COLUMN IF NOT EXISTS claimed_by_device TEXT,
  ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;
`;

let appSchemaReady = false;

async function ensureAppSchema() {
  if (appSchemaReady) return;
  await query(APP_SCHEMA_SQL);
  await query(APP_SCHEMA_MIGRATIONS);
  appSchemaReady = true;
  logger.info(
    { target: isNeon ? 'neon' : 'hostinger-local' },
    'App DB schema ready (users/settings) — business data on Hostinger'
  );
}

module.exports = {
  pool,
  query,
  withClient,
  withTransaction,
  ensureAppSchema,
};
