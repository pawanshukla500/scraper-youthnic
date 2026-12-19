'use strict';

/**
 * Myntra scrape data lives in the primary Hostinger PostgreSQL database.
 */

const db = require('../db');
const logger = require('../utils/logger');

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS myntra_categories (
  id            TEXT PRIMARY KEY,
  label         TEXT NOT NULL,
  listing_url   TEXT NOT NULL,
  enabled       BOOLEAN NOT NULL DEFAULT true,
  max_pages     INT NOT NULL DEFAULT 10 CHECK (max_pages >= 1 AND max_pages <= 10),
  max_products  INT NOT NULL DEFAULT 500 CHECK (max_products >= 1 AND max_products <= 500),
  delay_ms      INT NOT NULL DEFAULT 1000 CHECK (delay_ms >= 1000),
  sort_order    INT NOT NULL DEFAULT 0,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS myntra_scrape_jobs (
  id            BIGSERIAL PRIMARY KEY,
  status        TEXT NOT NULL DEFAULT 'queued',
  scrape_date   DATE NOT NULL DEFAULT CURRENT_DATE,
  start_url     TEXT NOT NULL,
  category_id   TEXT,
  category_ids  JSONB NOT NULL DEFAULT '[]'::jsonb,
  mode          TEXT NOT NULL DEFAULT 'manual',
  max_pages     INT NOT NULL DEFAULT 10,
  max_products  INT NOT NULL DEFAULT 500,
  delay_ms      INT NOT NULL DEFAULT 1000,
  triggered_by  TEXT,
  total         INT NOT NULL DEFAULT 0,
  processed     INT NOT NULL DEFAULT 0,
  ok_count      INT NOT NULL DEFAULT 0,
  fail_count    INT NOT NULL DEFAULT 0,
  error_message TEXT,
  analysis_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  report_sent_at TIMESTAMPTZ,
  started_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at   TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS myntra_scrape_job_logs (
  id         BIGSERIAL PRIMARY KEY,
  job_id     BIGINT NOT NULL REFERENCES myntra_scrape_jobs(id) ON DELETE CASCADE,
  level      TEXT NOT NULL DEFAULT 'info',
  message    TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_myntra_job_logs ON myntra_scrape_job_logs(job_id, id);

CREATE TABLE IF NOT EXISTS myntra_products (
  product_id       BIGINT PRIMARY KEY,
  product_code     TEXT NOT NULL,
  product_url      TEXT,
  landing_page_url TEXT,
  brand            TEXT,
  product_name     TEXT,
  description      TEXT,
  material_care    TEXT,
  size_fit         TEXT,
  product_details  JSONB NOT NULL DEFAULT '[]'::jsonb,
  specifications   JSONB NOT NULL DEFAULT '{}'::jsonb,
  images           JSONB NOT NULL DEFAULT '[]'::jsonb,
  search_image     TEXT,
  price            NUMERIC(12,2),
  mrp              NUMERIC(12,2),
  discount_percent INT,
  discount_label   TEXT,
  rating           NUMERIC(5,2),
  rating_count     INT,
  reviews_count    INT,
  seller_name      TEXT,
  selected_seller  JSONB NOT NULL DEFAULT '{}'::jsonb,
  sellers          JSONB NOT NULL DEFAULT '[]'::jsonb,
  manufacturer     TEXT,
  country_of_origin TEXT,
  gender           TEXT,
  master_category  TEXT,
  sub_category     TEXT,
  article_type     TEXT,
  base_colour      TEXT,
  primary_colour   TEXT,
  sizes            JSONB NOT NULL DEFAULT '[]'::jsonb,
  inventory        JSONB NOT NULL DEFAULT '[]'::jsonb,
  colours          JSONB NOT NULL DEFAULT '[]'::jsonb,
  ratings_raw      JSONB NOT NULL DEFAULT '{}'::jsonb,
  raw              JSONB NOT NULL DEFAULT '{}'::jsonb,
  first_seen_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_scraped_at  TIMESTAMPTZ,
  scrape_status    TEXT NOT NULL DEFAULT 'pending',
  scrape_error     TEXT
);
CREATE INDEX IF NOT EXISTS idx_myntra_products_brand ON myntra_products(brand);
CREATE INDEX IF NOT EXISTS idx_myntra_products_last_scraped ON myntra_products(last_scraped_at DESC);
CREATE INDEX IF NOT EXISTS idx_myntra_products_rating ON myntra_products(rating DESC NULLS LAST, rating_count DESC NULLS LAST);

CREATE TABLE IF NOT EXISTS myntra_listing_snapshots (
  job_id      BIGINT NOT NULL REFERENCES myntra_scrape_jobs(id) ON DELETE CASCADE,
  category_id TEXT NOT NULL DEFAULT 'manual',
  page_no     INT NOT NULL,
  rank        INT NOT NULL,
  product_id  BIGINT NOT NULL,
  listing     JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (job_id, category_id, page_no, rank)
);
CREATE INDEX IF NOT EXISTS idx_myntra_listing_product ON myntra_listing_snapshots(product_id);
CREATE INDEX IF NOT EXISTS idx_myntra_listing_category_product ON myntra_listing_snapshots(category_id, product_id);

CREATE TABLE IF NOT EXISTS myntra_product_daily (
  scrape_date DATE NOT NULL,
  category_id TEXT NOT NULL DEFAULT 'manual',
  product_id  BIGINT NOT NULL,
  job_id      BIGINT REFERENCES myntra_scrape_jobs(id) ON DELETE SET NULL,
  page_no     INT,
  rank        INT,
  price       NUMERIC(12,2),
  mrp         NUMERIC(12,2),
  rating      NUMERIC(5,2),
  rating_count INT,
  attributes  JSONB NOT NULL DEFAULT '{}'::jsonb,
  scraped_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (scrape_date, category_id, product_id)
);
CREATE INDEX IF NOT EXISTS idx_myntra_product_daily_job ON myntra_product_daily(job_id);
CREATE INDEX IF NOT EXISTS idx_myntra_product_daily_category_date ON myntra_product_daily(category_id, scrape_date DESC);

CREATE TABLE IF NOT EXISTS myntra_analysis_reports (
  id            BIGSERIAL PRIMARY KEY,
  report_type   TEXT NOT NULL DEFAULT 'weekly',
  report_date   DATE NOT NULL DEFAULT CURRENT_DATE,
  period_start  DATE,
  period_end    DATE,
  category_id   TEXT,
  subject       TEXT,
  recipients    JSONB NOT NULL DEFAULT '[]'::jsonb,
  cc            JSONB NOT NULL DEFAULT '[]'::jsonb,
  summary       JSONB NOT NULL DEFAULT '{}'::jsonb,
  payload       JSONB NOT NULL DEFAULT '{}'::jsonb,
  email_status  TEXT,
  sent_at       TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_myntra_reports_date ON myntra_analysis_reports(report_date DESC, report_type);
CREATE INDEX IF NOT EXISTS idx_myntra_reports_created ON myntra_analysis_reports(created_at DESC);
`;

let schemaReady = false;

function ensureMyntraSortUrl(rawUrl) {
  const fallback = 'https://www.myntra.com/kurta-set-for-woman?sort=popularity';
  const str = String(rawUrl || '').trim() || fallback;
  try {
    const url = new URL(str);
    if (!url.searchParams.has('sort')) {
      url.searchParams.set('sort', 'popularity');
    }
    return url.toString();
  } catch (_) {
    return str;
  }
}

const SEED_CATEGORIES = [
  {
    id: 'kurta-set',
    label: 'Kurta Set',
    listingUrl: 'https://www.myntra.com/kurta-set-for-woman?sort=popularity',
    sortOrder: 1,
  },
  {
    id: 'kurtis',
    label: 'Kurtis',
    listingUrl: 'https://www.myntra.com/kurtis-for-woman?sort=popularity',
    sortOrder: 2,
  },
  {
    id: 'kurtas',
    label: 'Kurtas',
    listingUrl: 'https://www.myntra.com/kurtas-for-woman?sort=popularity',
    sortOrder: 3,
  },
];

async function query(text, params) {
  return db.query(text, params);
}

async function ensureSchema() {
  if (schemaReady) return;
  await db.query(SCHEMA_SQL);
  await db.query(`
    ALTER TABLE IF EXISTS myntra_scrape_jobs ADD COLUMN IF NOT EXISTS claimed_by_device TEXT;
    ALTER TABLE IF EXISTS myntra_scrape_jobs ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;
    ALTER TABLE myntra_scrape_jobs ADD COLUMN IF NOT EXISTS category_id TEXT;
    ALTER TABLE myntra_scrape_jobs ADD COLUMN IF NOT EXISTS category_ids JSONB NOT NULL DEFAULT '[]'::jsonb;
    ALTER TABLE myntra_scrape_jobs ADD COLUMN IF NOT EXISTS mode TEXT NOT NULL DEFAULT 'manual';
    ALTER TABLE myntra_scrape_jobs ADD COLUMN IF NOT EXISTS analysis_payload JSONB NOT NULL DEFAULT '{}'::jsonb;
    ALTER TABLE myntra_scrape_jobs ADD COLUMN IF NOT EXISTS report_sent_at TIMESTAMPTZ;

    ALTER TABLE myntra_listing_snapshots ADD COLUMN IF NOT EXISTS category_id TEXT;
    UPDATE myntra_listing_snapshots SET category_id = 'manual' WHERE category_id IS NULL;
    ALTER TABLE myntra_listing_snapshots ALTER COLUMN category_id SET DEFAULT 'manual';
    ALTER TABLE myntra_listing_snapshots ALTER COLUMN category_id SET NOT NULL;
    DO $$ BEGIN
      IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint c
        JOIN pg_class t ON t.oid = c.conrelid
        WHERE t.relname = 'myntra_listing_snapshots'
          AND c.conname = 'myntra_listing_snapshots_pkey'
          AND pg_get_constraintdef(c.oid) ILIKE '%job_id, category_id, page_no, rank%'
      ) THEN
        ALTER TABLE myntra_listing_snapshots DROP CONSTRAINT IF EXISTS myntra_listing_snapshots_pkey;
        ALTER TABLE myntra_listing_snapshots ADD PRIMARY KEY (job_id, category_id, page_no, rank);
      END IF;
    END $$;

    ALTER TABLE myntra_product_daily ADD COLUMN IF NOT EXISTS category_id TEXT;
    UPDATE myntra_product_daily SET category_id = 'manual' WHERE category_id IS NULL;
    ALTER TABLE myntra_product_daily ALTER COLUMN category_id SET DEFAULT 'manual';
    ALTER TABLE myntra_product_daily ALTER COLUMN category_id SET NOT NULL;
    DO $$ BEGIN
      IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint c
        JOIN pg_class t ON t.oid = c.conrelid
        WHERE t.relname = 'myntra_product_daily'
          AND c.conname = 'myntra_product_daily_pkey'
          AND pg_get_constraintdef(c.oid) ILIKE '%scrape_date, category_id, product_id%'
      ) THEN
        ALTER TABLE myntra_product_daily DROP CONSTRAINT IF EXISTS myntra_product_daily_pkey;
        ALTER TABLE myntra_product_daily ADD PRIMARY KEY (scrape_date, category_id, product_id);
      END IF;
    END $$;
  `);
  for (const c of SEED_CATEGORIES) {
    await db.query(
      `INSERT INTO myntra_categories (id, label, listing_url, enabled, max_pages, max_products, delay_ms, sort_order)
       VALUES ($1,$2,$3,true,10,500,1000,$4)
       ON CONFLICT (id) DO NOTHING`,
      [c.id, c.label, c.listingUrl, c.sortOrder]
    );
  }
  schemaReady = true;
  logger.info('Myntra Hostinger DB schema ready');
}

function slugifyCategoryId(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 72);
}

function cleanBool(value) {
  return value === true || value === 'true' || value === '1' || value === 'on';
}

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

async function listCategories({ enabledOnly = false } = {}) {
  await ensureSchema();
  const { rows } = await db.query(
    `SELECT id, label, listing_url, enabled, max_pages, max_products, delay_ms, sort_order,
            created_at, updated_at
     FROM myntra_categories
     ${enabledOnly ? 'WHERE enabled = true' : ''}
     ORDER BY sort_order, label, id`
  );
  return rows;
}

async function getCategoriesByIds(ids = []) {
  await ensureSchema();
  const clean = [...new Set((Array.isArray(ids) ? ids : [ids]).map((id) => String(id || '').trim()).filter(Boolean))];
  if (!clean.length) return [];
  const { rows } = await db.query(
    `SELECT id, label, listing_url, enabled, max_pages, max_products, delay_ms, sort_order
     FROM myntra_categories
     WHERE id = ANY($1::text[])
     ORDER BY sort_order, label, id`,
    [clean]
  );
  return rows;
}

async function upsertCategory({
  id,
  label,
  listingUrl,
  enabled = true,
  maxPages = 10,
  maxProducts = 500,
  delayMs = 1000,
  sortOrder = null,
}) {
  await ensureSchema();
  const cleanLabel = String(label || '').trim();
  const cleanUrl = ensureMyntraSortUrl(String(listingUrl || '').trim());
  const cleanId = slugifyCategoryId(id || cleanLabel);
  if (!cleanId || !cleanLabel || !/^https:\/\/www\.myntra\.com\//i.test(cleanUrl)) {
    throw new Error('Myntra category needs a label and a valid https://www.myntra.com/ URL');
  }
  let order = Number(sortOrder);
  if (!Number.isFinite(order)) {
    const { rows } = await db.query(`SELECT COALESCE(MAX(sort_order), 0)::int AS n FROM myntra_categories`);
    order = (rows[0]?.n || 0) + 1;
  }
  await db.query(
    `INSERT INTO myntra_categories (id, label, listing_url, enabled, max_pages, max_products, delay_ms, sort_order)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT (id) DO UPDATE SET
       label = EXCLUDED.label,
       listing_url = EXCLUDED.listing_url,
       enabled = EXCLUDED.enabled,
       max_pages = EXCLUDED.max_pages,
       max_products = EXCLUDED.max_products,
       delay_ms = EXCLUDED.delay_ms,
       sort_order = EXCLUDED.sort_order,
       updated_at = now()`,
    [
      cleanId,
      cleanLabel,
      cleanUrl,
      cleanBool(enabled),
      clampInt(maxPages, 10, 1, 10),
      clampInt(maxProducts, 500, 1, 500),
      clampInt(delayMs, 1000, 1000, 60_000),
      Math.round(order),
    ]
  );
  return cleanId;
}

async function cleanupMyntraRetention(days = 90) {
  await ensureSchema();
  const keepDays = clampInt(days, 90, 1, 3650);
  const summary = {};
  const report = await db.query(
    `DELETE FROM myntra_analysis_reports
     WHERE COALESCE(period_end, report_date) < CURRENT_DATE - ($1::int * INTERVAL '1 day')`,
    [keepDays]
  );
  summary.analysis_reports = report.rowCount;
  const daily = await db.query(
    `DELETE FROM myntra_product_daily
     WHERE scrape_date < CURRENT_DATE - ($1::int * INTERVAL '1 day')`,
    [keepDays]
  );
  summary.product_daily = daily.rowCount;
  const jobs = await db.query(
    `DELETE FROM myntra_scrape_jobs
     WHERE started_at < now() - ($1::int * INTERVAL '1 day')`,
    [keepDays]
  );
  summary.jobs = jobs.rowCount;
  const products = await db.query(
    `DELETE FROM myntra_products p
     WHERE COALESCE(p.last_scraped_at, p.first_seen_at) < now() - ($1::int * INTERVAL '1 day')
       AND NOT EXISTS (
         SELECT 1 FROM myntra_product_daily d WHERE d.product_id = p.product_id
       )`,
    [keepDays]
  );
  summary.products = products.rowCount;
  logger.info({ keepDays, summary }, 'Myntra retention cleanup complete');
  return summary;
}

async function clearMyntraScrapeData() {
  await ensureSchema();
  await db.query(`
    TRUNCATE TABLE
      myntra_listing_snapshots,
      myntra_product_daily,
      myntra_products,
      myntra_analysis_reports,
      myntra_scrape_job_logs,
      myntra_scrape_jobs
    RESTART IDENTITY CASCADE
  `);
  const summary = {
    listing_snapshots: 'cleared',
    product_daily: 'cleared',
    products: 'cleared',
    analysis_reports: 'cleared',
    scrape_job_logs: 'cleared',
    scrape_jobs: 'cleared',
    categories: 'kept',
  };
  logger.info({ summary }, 'Myntra scrape data cleared; categories kept');
  return summary;
}

module.exports = {
  query,
  ensureSchema,
  listCategories,
  getCategoriesByIds,
  upsertCategory,
  cleanupMyntraRetention,
  clearMyntraScrapeData,
  slugifyCategoryId,
  ensureMyntraSortUrl,
  SEED_CATEGORIES,
};
