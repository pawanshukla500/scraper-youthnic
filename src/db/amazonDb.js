'use strict';

/**
 * Amazon Top-50 scrape database — Prisma Postgres ONLY.
 * Env: AMAZON_DATABASE_URL
 */

const { Pool } = require('pg');
const logger = require('../utils/logger');

const connectionString = (process.env.AMAZON_DATABASE_URL || '').trim() || null;

const pool = connectionString
  ? new Pool({
      connectionString,
      max: 6,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 20_000,
      ssl: { rejectUnauthorized: false },
    })
  : null;

if (pool) {
  pool.on('error', (err) => logger.error({ err }, 'Amazon DB pool error'));
}

function getRelay() {
  const r = global.__fdwDbRelay;
  return r && typeof r.isActive === 'function' && r.isActive('amazon') ? r : null;
}

async function query(text, params) {
  const relay = getRelay();
  if (relay) return relay.query('amazon', text, params);
  if (!pool) throw new Error('AMAZON_DATABASE_URL is not configured');
  return pool.query(text, params);
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS amazon_categories (
  id              TEXT PRIMARY KEY,
  label           TEXT NOT NULL,
  bestsellers_url TEXT NOT NULL,
  browse_node     TEXT,
  feed_product_type TEXT,
  enabled         BOOLEAN NOT NULL DEFAULT true,
  sort_order      INT NOT NULL DEFAULT 0,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS amazon_products (
  asin              TEXT PRIMARY KEY,
  category_id       TEXT REFERENCES amazon_categories(id),
  feed_product_type TEXT,
  brand_name        TEXT,
  item_name         TEXT,
  product_description TEXT,
  bullet_points     JSONB NOT NULL DEFAULT '[]'::jsonb,
  part_number       TEXT,
  manufacturer      TEXT,
  color_name        TEXT,
  material_type     TEXT,
  fabric_type       TEXT,
  pattern_type      TEXT,
  style_name        TEXT,
  department_name   TEXT,
  care_instructions TEXT,
  standard_price    NUMERIC(12,2),
  maximum_retail_price NUMERIC(12,2),
  attributes        JSONB NOT NULL DEFAULT '{}'::jsonb,
  image_urls        JSONB NOT NULL DEFAULT '[]'::jsonb,
  firebase_images   JSONB NOT NULL DEFAULT '[]'::jsonb,
  images_uploaded_at TIMESTAMPTZ,
  first_seen_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_scraped_at   TIMESTAMPTZ,
  last_rank_date    DATE,
  last_rank         INT,
  scrape_status     TEXT NOT NULL DEFAULT 'pending',
  scrape_error      TEXT
);
CREATE INDEX IF NOT EXISTS idx_amazon_products_category ON amazon_products(category_id);
CREATE INDEX IF NOT EXISTS idx_amazon_products_last_rank ON amazon_products(last_rank_date, category_id, last_rank);

CREATE TABLE IF NOT EXISTS amazon_top50_ranks (
  scrape_date   DATE NOT NULL,
  category_id   TEXT NOT NULL REFERENCES amazon_categories(id),
  rank          INT NOT NULL CHECK (rank >= 1 AND rank <= 50),
  asin          TEXT NOT NULL,
  title         TEXT,
  product_url   TEXT,
  scraped_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (scrape_date, category_id, rank)
);
CREATE INDEX IF NOT EXISTS idx_amazon_top50_asin ON amazon_top50_ranks(scrape_date, category_id, asin);

CREATE TABLE IF NOT EXISTS amazon_product_daily (
  scrape_date   DATE NOT NULL,
  category_id   TEXT NOT NULL,
  asin          TEXT NOT NULL,
  rank          INT,
  standard_price NUMERIC(12,2),
  maximum_retail_price NUMERIC(12,2),
  item_name     TEXT,
  brand_name    TEXT,
  attributes    JSONB NOT NULL DEFAULT '{}'::jsonb,
  scraped_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (scrape_date, category_id, asin)
);

CREATE TABLE IF NOT EXISTS amazon_scrape_jobs (
  id            BIGSERIAL PRIMARY KEY,
  status        TEXT NOT NULL DEFAULT 'queued',
  scrape_date   DATE NOT NULL DEFAULT CURRENT_DATE,
  category_id   TEXT,
  triggered_by  TEXT,
  total         INT DEFAULT 0,
  processed     INT DEFAULT 0,
  ok_count      INT DEFAULT 0,
  fail_count    INT DEFAULT 0,
  error_message TEXT,
  started_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at   TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS amazon_scrape_job_logs (
  id         BIGSERIAL PRIMARY KEY,
  job_id     BIGINT NOT NULL REFERENCES amazon_scrape_jobs(id) ON DELETE CASCADE,
  level      TEXT NOT NULL DEFAULT 'info',
  message    TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_amazon_job_logs ON amazon_scrape_job_logs(job_id, id);

CREATE TABLE IF NOT EXISTS amazon_daily_analysis (
  scrape_date   DATE PRIMARY KEY,
  summary       JSONB NOT NULL DEFAULT '{}'::jsonb,
  payload       JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
`;

const SEED_CATEGORIES = [
  {
    id: 'womens-kurtas-kurtis',
    label: "Women's Kurtas & Kurtis",
    browse_node: '1968255031',
    feed_product_type: 'kurta',
    bestsellers_url:
      'https://www.amazon.in/gp/bestsellers/apparel/1968255031/ref=zg_bs_pg_1_apparel?ie=UTF8&pg=1',
    sort_order: 1,
  },
  {
    id: 'womens-sarees',
    label: "Women's Sarees",
    browse_node: '1968256031',
    feed_product_type: 'saree',
    bestsellers_url:
      'https://www.amazon.in/gp/bestsellers/apparel/1968256031/ref=zg_bs_nav_apparel_3_3723377031',
    sort_order: 2,
  },
];

let schemaReady = false;

async function ensureSchema() {
  const relay = getRelay();
  if (!pool && !relay) throw new Error('AMAZON_DATABASE_URL is not configured');
  if (schemaReady) return;
  await query(SCHEMA_SQL);
  // Migrations for older installs
  await query(`ALTER TABLE amazon_categories ADD COLUMN IF NOT EXISTS feed_product_type TEXT`);
  for (const c of SEED_CATEGORIES) {
    await query(
      `INSERT INTO amazon_categories (id, label, bestsellers_url, browse_node, feed_product_type, enabled, sort_order)
       VALUES ($1,$2,$3,$4,$5,true,$6)
       ON CONFLICT (id) DO UPDATE SET
         feed_product_type = COALESCE(amazon_categories.feed_product_type, EXCLUDED.feed_product_type)`,
      [c.id, c.label, c.bestsellers_url, c.browse_node, c.feed_product_type, c.sort_order]
    );
  }
  schemaReady = true;
  logger.info({ host: relay ? 'https-relay' : 'db.prisma.io' }, 'Amazon Prisma DB schema ready');
}

/** Wipe scrape data (keeps category URL config). */
async function clearScrapeData() {
  await ensureSchema();
  await query(`
    TRUNCATE TABLE
      amazon_scrape_job_logs,
      amazon_scrape_jobs,
      amazon_daily_analysis,
      amazon_product_daily,
      amazon_top50_ranks,
      amazon_products
    RESTART IDENTITY CASCADE
  `);
  logger.info('Amazon scrape data cleared (categories kept)');
}

module.exports = {
  pool,
  query,
  ensureSchema,
  clearScrapeData,
  enabled: Boolean(connectionString),
  connectionString,
  SEED_CATEGORIES,
};
