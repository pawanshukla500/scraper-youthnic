'use strict';

/**
 * Flipkart (FSN) + Amazon.in (ASIN) product reviews database.
 * Reuses the primary Hostinger PostgreSQL pool (offerDb / db.js).
 * All schema changes are idempotent via ensureSchema().
 */

const db = require('../db');
const logger = require('../utils/logger');

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS review_products (
  marketplace        TEXT NOT NULL CHECK (marketplace IN ('flipkart','amazon')),
  identifier         TEXT NOT NULL,
  title              TEXT,
  brand              TEXT,
  product_url        TEXT,
  total_ratings      INT,
  total_reviews      INT,
  average_rating     NUMERIC(3,2),
  star_5_count       INT NOT NULL DEFAULT 0,
  star_4_count       INT NOT NULL DEFAULT 0,
  star_3_count       INT NOT NULL DEFAULT 0,
  star_2_count       INT NOT NULL DEFAULT 0,
  star_1_count       INT NOT NULL DEFAULT 0,
  last_scraped_at    TIMESTAMPTZ,
  scrape_status      TEXT NOT NULL DEFAULT 'pending',
  scrape_error       TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (marketplace, identifier)
);
CREATE INDEX IF NOT EXISTS idx_review_products_last_scraped
  ON review_products(last_scraped_at DESC NULLS LAST);

CREATE TABLE IF NOT EXISTS reviews (
  id                  BIGSERIAL PRIMARY KEY,
  marketplace         TEXT NOT NULL,
  identifier          TEXT NOT NULL,
  external_review_id  TEXT,
  author              TEXT,
  author_location     TEXT,
  rating              INT NOT NULL CHECK (rating BETWEEN 1 AND 5),
  review_title        TEXT,
  review_body         TEXT,
  review_date         DATE,
  review_date_raw     TEXT,
  verified_purchase   BOOLEAN,
  helpful_count       INT,
  images              JSONB NOT NULL DEFAULT '[]'::jsonb,
  review_url          TEXT,
  scrape_run_id       BIGINT,
  first_seen_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  dedupe_key          TEXT NOT NULL,
  variant             TEXT,
  size                TEXT,
  color               TEXT,
  UNIQUE (dedupe_key)
);
CREATE INDEX IF NOT EXISTS idx_reviews_product
  ON reviews(marketplace, identifier, review_date DESC NULLS LAST);
CREATE INDEX IF NOT EXISTS idx_reviews_date
  ON reviews(marketplace, review_date DESC NULLS LAST);
CREATE INDEX IF NOT EXISTS idx_reviews_run ON reviews(scrape_run_id);

CREATE TABLE IF NOT EXISTS review_product_daily (
  marketplace     TEXT NOT NULL,
  identifier      TEXT NOT NULL,
  day             DATE NOT NULL,
  new_reviews     INT NOT NULL DEFAULT 0,
  avg_rating      NUMERIC(3,2),
  star_5          INT NOT NULL DEFAULT 0,
  star_4          INT NOT NULL DEFAULT 0,
  star_3          INT NOT NULL DEFAULT 0,
  star_2          INT NOT NULL DEFAULT 0,
  star_1          INT NOT NULL DEFAULT 0,
  scraped_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (marketplace, identifier, day)
);

CREATE TABLE IF NOT EXISTS review_product_snapshots (
  id             BIGSERIAL PRIMARY KEY,
  marketplace    TEXT NOT NULL CHECK (marketplace IN ('flipkart','amazon')),
  identifier     TEXT NOT NULL,
  snapshot_date  DATE NOT NULL DEFAULT CURRENT_DATE,
  total_ratings  INT,
  total_reviews  INT,
  average_rating NUMERIC(3,2),
  star_5_count   INT NOT NULL DEFAULT 0,
  star_4_count   INT NOT NULL DEFAULT 0,
  star_3_count   INT NOT NULL DEFAULT 0,
  star_2_count   INT NOT NULL DEFAULT 0,
  star_1_count   INT NOT NULL DEFAULT 0,
  delta_ratings  INT NOT NULL DEFAULT 0,
  delta_reviews  INT NOT NULL DEFAULT 0,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (marketplace, identifier, snapshot_date)
);
CREATE INDEX IF NOT EXISTS idx_review_snapshots_product_date
  ON review_product_snapshots(marketplace, identifier, snapshot_date DESC);
CREATE INDEX IF NOT EXISTS idx_review_snapshots_date
  ON review_product_snapshots(snapshot_date DESC);

CREATE TABLE IF NOT EXISTS review_scrape_jobs (
  id             BIGSERIAL PRIMARY KEY,
  marketplace    TEXT NOT NULL CHECK (marketplace IN ('flipkart','amazon')),
  status         TEXT NOT NULL DEFAULT 'queued',
  identifiers    JSONB NOT NULL DEFAULT '[]'::jsonb,
  total          INT NOT NULL DEFAULT 0,
  processed      INT NOT NULL DEFAULT 0,
  ok_count       INT NOT NULL DEFAULT 0,
  fail_count     INT NOT NULL DEFAULT 0,
  lookback_days  INT NOT NULL DEFAULT 20,
  max_pages      INT NOT NULL DEFAULT 10,
  triggered_by   TEXT,
  error_message  TEXT,
  started_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at    TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_review_jobs_status
  ON review_scrape_jobs(status, started_at DESC);

CREATE TABLE IF NOT EXISTS review_scrape_job_logs (
  id         BIGSERIAL PRIMARY KEY,
  job_id     BIGINT NOT NULL REFERENCES review_scrape_jobs(id) ON DELETE CASCADE,
  level      TEXT NOT NULL DEFAULT 'info',
  message    TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_review_job_logs ON review_scrape_job_logs(job_id, id);
`;

let schemaReady = false;

async function ensureSchema() {
  if (schemaReady) return;
  await db.query(SCHEMA_SQL);
  // Idempotent column migrations for existing databases
  await db.query(`
    ALTER TABLE IF EXISTS review_scrape_jobs ADD COLUMN IF NOT EXISTS options JSONB NOT NULL DEFAULT '{}'::jsonb;
    ALTER TABLE IF EXISTS review_scrape_jobs ADD COLUMN IF NOT EXISTS claimed_by_device TEXT;
    ALTER TABLE IF EXISTS review_scrape_jobs ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;
    ALTER TABLE reviews ADD COLUMN IF NOT EXISTS variant TEXT;
    ALTER TABLE reviews ADD COLUMN IF NOT EXISTS size TEXT;
    ALTER TABLE reviews ADD COLUMN IF NOT EXISTS color TEXT;
    CREATE INDEX IF NOT EXISTS idx_reviews_size ON reviews(marketplace, identifier, size);
    CREATE INDEX IF NOT EXISTS idx_reviews_color ON reviews(marketplace, identifier, color);
  `);
  schemaReady = true;
  logger.info('Reviews DB schema ready');
}

async function upsertProduct(p) {
  await db.query(
    `INSERT INTO review_products (
       marketplace, identifier, title, brand, product_url,
       total_ratings, total_reviews, average_rating,
       star_5_count, star_4_count, star_3_count, star_2_count, star_1_count,
       last_scraped_at, scrape_status, scrape_error, updated_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,now(),$14,$15,now())
     ON CONFLICT (marketplace, identifier) DO UPDATE SET
       title           = COALESCE(EXCLUDED.title, review_products.title),
       brand           = COALESCE(EXCLUDED.brand, review_products.brand),
       product_url     = COALESCE(EXCLUDED.product_url, review_products.product_url),
       total_ratings   = COALESCE(EXCLUDED.total_ratings, review_products.total_ratings),
       total_reviews   = COALESCE(EXCLUDED.total_reviews, review_products.total_reviews),
       average_rating  = COALESCE(EXCLUDED.average_rating, review_products.average_rating),
       star_5_count    = EXCLUDED.star_5_count,
       star_4_count    = EXCLUDED.star_4_count,
       star_3_count    = EXCLUDED.star_3_count,
       star_2_count    = EXCLUDED.star_2_count,
       star_1_count    = EXCLUDED.star_1_count,
       last_scraped_at = now(),
       scrape_status   = EXCLUDED.scrape_status,
       scrape_error    = EXCLUDED.scrape_error,
       updated_at      = now()`,
    [
      p.marketplace,
      p.identifier,
      p.title || null,
      p.brand || null,
      p.product_url || null,
      p.total_ratings || null,
      p.total_reviews || null,
      p.average_rating || null,
      p.star_5_count || 0,
      p.star_4_count || 0,
      p.star_3_count || 0,
      p.star_2_count || 0,
      p.star_1_count || 0,
      p.scrape_status || 'ok',
      p.scrape_error || null,
    ]
  );
}

async function insertReview(runId, r) {
  await db.query(
    `INSERT INTO reviews (
       marketplace, identifier, external_review_id, author, author_location,
       rating, review_title, review_body, review_date, review_date_raw,
       verified_purchase, helpful_count, images, review_url,
       scrape_run_id, dedupe_key, variant, size, color
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,$15,$16,$17,$18,$19)
     ON CONFLICT (dedupe_key) DO UPDATE SET
       variant = COALESCE(EXCLUDED.variant, reviews.variant),
       size    = COALESCE(EXCLUDED.size, reviews.size),
       color   = COALESCE(EXCLUDED.color, reviews.color),
       review_body = CASE 
         WHEN EXCLUDED.review_body IS NOT NULL AND EXCLUDED.review_body <> '' AND reviews.review_body LIKE 'Variant:%'
         THEN EXCLUDED.review_body 
         ELSE reviews.review_body 
       END,
       scrape_run_id = COALESCE(EXCLUDED.scrape_run_id, reviews.scrape_run_id)`,
    [
      r.marketplace,
      r.identifier,
      r.external_review_id || null,
      r.author || null,
      r.author_location || null,
      r.rating,
      r.review_title || null,
      r.review_body || null,
      r.review_date || null,
      r.review_date_raw || null,
      r.verified_purchase != null ? Boolean(r.verified_purchase) : null,
      r.helpful_count != null ? Number(r.helpful_count) : null,
      JSON.stringify(r.images || []),
      r.review_url || null,
      runId || null,
      r.dedupe_key,
      r.variant || null,
      r.size || null,
      r.color || null,
    ]
  );
}

/**
 * For each review row that was newly inserted during this run, increment the
 * daily summary for (marketplace, identifier, day). Uses the just-inserted
 * `first_seen_at` window to scope updates.
 */
async function applyDailySummary(runId, marketplace, identifier) {
  await db.query(
    `INSERT INTO review_product_daily
        (marketplace, identifier, day, new_reviews, avg_rating,
         star_5, star_4, star_3, star_2, star_1, scraped_at)
     SELECT marketplace, identifier, review_date,
            COUNT(*)::int,
            ROUND(AVG(rating)::numeric, 2),
            COUNT(*) FILTER (WHERE rating = 5)::int,
            COUNT(*) FILTER (WHERE rating = 4)::int,
            COUNT(*) FILTER (WHERE rating = 3)::int,
            COUNT(*) FILTER (WHERE rating = 2)::int,
            COUNT(*) FILTER (WHERE rating = 1)::int,
            now()
       FROM reviews
      WHERE marketplace = $1 AND identifier = $2
        AND scrape_run_id = $3
        AND review_date IS NOT NULL
      GROUP BY marketplace, identifier, review_date
     ON CONFLICT (marketplace, identifier, day) DO UPDATE SET
        new_reviews = review_product_daily.new_reviews + EXCLUDED.new_reviews,
        avg_rating  = EXCLUDED.avg_rating,
        star_5      = review_product_daily.star_5 + EXCLUDED.star_5,
        star_4      = review_product_daily.star_4 + EXCLUDED.star_4,
        star_3      = review_product_daily.star_3 + EXCLUDED.star_3,
        star_2      = review_product_daily.star_2 + EXCLUDED.star_2,
        star_1      = review_product_daily.star_1 + EXCLUDED.star_1,
        scraped_at  = now()`,
    [marketplace, identifier, runId]
  );
}

async function listProducts({ marketplace = null, q = '', limit = 100, offset = 0 } = {}) {
  const params = [];
  const where = [];
  if (marketplace) {
    params.push(marketplace);
    where.push(`marketplace = $${params.length}`);
  }
  if (q) {
    params.push(`%${q}%`);
    where.push(`(identifier ILIKE $${params.length} OR title ILIKE $${params.length})`);
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  params.push(limit, offset);
  const { rows } = await db.query(
    `SELECT marketplace, identifier, title, brand, product_url,
            total_ratings, total_reviews, average_rating,
            star_5_count, star_4_count, star_3_count, star_2_count, star_1_count,
            last_scraped_at, scrape_status, scrape_error
       FROM review_products
       ${whereSql}
       ORDER BY last_scraped_at DESC NULLS LAST, marketplace, identifier
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  return rows;
}

async function getProduct(marketplace, identifier) {
  const { rows } = await db.query(
    `SELECT * FROM review_products WHERE marketplace = $1 AND identifier = $2`,
    [marketplace, identifier]
  );
  return rows[0] || null;
}

async function listReviews({ marketplace, identifier, rating = null, size = null, page = 1, limit = 50 }) {
  const params = [marketplace, identifier];
  const where = [`marketplace = $1`, `identifier = $2`];
  if (rating) {
    params.push(Number(rating));
    where.push(`rating = $${params.length}`);
  }
  if (size && size !== 'all') {
    params.push(String(size).trim());
    where.push(`size = $${params.length}`);
  }
  const offset = Math.max(0, (Number(page) - 1) * Number(limit));
  params.push(limit, offset);
  const { rows } = await db.query(
    `SELECT id, marketplace, identifier, external_review_id, author, author_location,
            rating, review_title, review_body, review_date, review_date_raw,
            verified_purchase, helpful_count, images, review_url, first_seen_at,
            variant, size, color
       FROM reviews
       WHERE ${where.join(' AND ')}
       ORDER BY review_date DESC NULLS LAST, id DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  const cnt = await db.query(
    `SELECT COUNT(*)::int AS n FROM reviews WHERE ${where.join(' AND ')}`,
    params.slice(0, params.length - 2)
  );
  return { rows, total: cnt.rows[0].n };
}

async function listDistinctSizes(marketplace, identifier) {
  await ensureSchema();
  const { rows } = await db.query(
    `SELECT DISTINCT size
       FROM reviews
      WHERE marketplace = $1 AND identifier = $2 AND size IS NOT NULL AND size <> ''
      ORDER BY size ASC`,
    [marketplace, identifier]
  );
  return rows.map((r) => r.size);
}

async function getSizeBreakdown(marketplace, identifier) {
  await ensureSchema();
  const { rows } = await db.query(
    `SELECT 
       COALESCE(NULLIF(size, ''), 'Unspecified') AS size,
       COUNT(*)::int AS total_reviews,
       ROUND(AVG(rating)::numeric, 2) AS avg_rating,
       COUNT(*) FILTER (WHERE rating >= 4)::int AS positive_count,
       COUNT(*) FILTER (WHERE rating = 3)::int AS neutral_count,
       COUNT(*) FILTER (WHERE rating <= 2)::int AS negative_count,
       COUNT(*) FILTER (WHERE jsonb_array_length(images) > 0)::int AS photos_count
     FROM reviews
     WHERE marketplace = $1 AND identifier = $2
     GROUP BY COALESCE(NULLIF(size, ''), 'Unspecified')
     ORDER BY total_reviews DESC, size ASC`,
    [marketplace, identifier]
  );
  return rows;
}

async function backfillVariants() {
  await ensureSchema();
  const { parseVariant } = require('../utils/variantParser');
  const { rows } = await db.query(
    `SELECT id, review_body FROM reviews WHERE (variant IS NULL OR size IS NULL) AND review_body LIKE '%Variant:%'`
  );
  let updated = 0;
  for (const r of rows) {
    const parsed = parseVariant(r.review_body);
    if (parsed.variant || parsed.size || parsed.color) {
      await db.query(
        `UPDATE reviews SET
           variant = COALESCE($1, variant),
           size = COALESCE($2, size),
           color = COALESCE($3, color),
           review_body = COALESCE($4, review_body)
         WHERE id = $5`,
        [parsed.variant, parsed.size, parsed.color, parsed.cleanBody || r.review_body, r.id]
      );
      updated++;
    }
  }
  logger.info({ updated, totalCandidates: rows.length }, 'Backfilled review variants and sizes');
  return updated;
}

async function listDaily({ marketplace, identifier, days = 20 }) {
  const { rows } = await db.query(
    `SELECT day, new_reviews, avg_rating, star_5, star_4, star_3, star_2, star_1
       FROM review_product_daily
      WHERE marketplace = $1 AND identifier = $2
        AND day >= (CURRENT_DATE - ($3::int - 1))
      ORDER BY day ASC`,
    [marketplace, identifier, Number(days)]
  );
  return rows;
}

async function recordProductSnapshot({
  marketplace,
  identifier,
  snapshotDate = null,
  totalRatings,
  totalReviews,
  averageRating,
  star5Count = 0,
  star4Count = 0,
  star3Count = 0,
  star2Count = 0,
  star1Count = 0,
}) {
  const dateStr = snapshotDate || new Date().toISOString().slice(0, 10);

  // Find the previous snapshot to calculate delta
  const prevRes = await db.query(
    `SELECT total_ratings, total_reviews
       FROM review_product_snapshots
      WHERE marketplace = $1 AND identifier = $2 AND snapshot_date < $3
      ORDER BY snapshot_date DESC LIMIT 1`,
    [marketplace, identifier, dateStr]
  );
  const prev = prevRes.rows[0];
  const deltaRatings = prev && totalRatings != null && prev.total_ratings != null ? totalRatings - prev.total_ratings : 0;
  const deltaReviews = prev && totalReviews != null && prev.total_reviews != null ? totalReviews - prev.total_reviews : 0;

  await db.query(
    `INSERT INTO review_product_snapshots (
       marketplace, identifier, snapshot_date,
       total_ratings, total_reviews, average_rating,
       star_5_count, star_4_count, star_3_count, star_2_count, star_1_count,
       delta_ratings, delta_reviews, created_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,now())
     ON CONFLICT (marketplace, identifier, snapshot_date) DO UPDATE SET
       total_ratings  = EXCLUDED.total_ratings,
       total_reviews  = EXCLUDED.total_reviews,
       average_rating = EXCLUDED.average_rating,
       star_5_count   = EXCLUDED.star_5_count,
       star_4_count   = EXCLUDED.star_4_count,
       star_3_count   = EXCLUDED.star_3_count,
       star_2_count   = EXCLUDED.star_2_count,
       star_1_count   = EXCLUDED.star_1_count,
       delta_ratings  = EXCLUDED.delta_ratings,
       delta_reviews  = EXCLUDED.delta_reviews,
       created_at     = now()`,
    [
      marketplace,
      identifier,
      dateStr,
      totalRatings ?? null,
      totalReviews ?? null,
      averageRating ?? null,
      star5Count || 0,
      star4Count || 0,
      star3Count || 0,
      star2Count || 0,
      star1Count || 0,
      deltaRatings,
      deltaReviews,
    ]
  );
}

async function getProductSnapshots(marketplace, identifier, days = 30) {
  const { rows } = await db.query(
    `SELECT snapshot_date, total_ratings, total_reviews, average_rating,
            star_5_count, star_4_count, star_3_count, star_2_count, star_1_count,
            delta_ratings, delta_reviews
       FROM review_product_snapshots
      WHERE marketplace = $1 AND identifier = $2
        AND snapshot_date >= (CURRENT_DATE - ($3::int - 1))
      ORDER BY snapshot_date ASC`,
    [marketplace, identifier, Number(days)]
  );
  return rows;
}

async function getDashboardStats() {
  const counts = await db.query(
    `SELECT
       COUNT(*)::int AS total_products,
       COUNT(*) FILTER (WHERE marketplace = 'amazon')::int AS amazon_products,
       COUNT(*) FILTER (WHERE marketplace = 'flipkart')::int AS flipkart_products,
       COUNT(*) FILTER (WHERE scrape_status = 'ok')::int AS healthy_products,
       COUNT(*) FILTER (WHERE scrape_status IN ('error', 'blocked', 'not_found', 'empty'))::int AS failing_products,
       COALESCE(SUM(total_ratings), 0)::bigint AS total_ratings_tracked,
       COALESCE(SUM(total_reviews), 0)::bigint AS total_reviews_tracked,
       ROUND(AVG(average_rating) FILTER (WHERE average_rating > 0), 2) AS overall_avg_rating,
       COALESCE(SUM(star_5_count), 0)::bigint AS star_5_total,
       COALESCE(SUM(star_4_count), 0)::bigint AS star_4_total,
       COALESCE(SUM(star_3_count), 0)::bigint AS star_3_total,
       COALESCE(SUM(star_2_count), 0)::bigint AS star_2_total,
       COALESCE(SUM(star_1_count), 0)::bigint AS star_1_total
     FROM review_products`
  );

  const reviewsStats = await db.query(
    `SELECT
       COUNT(*)::int AS total_reviews_stored,
       COUNT(*) FILTER (WHERE review_date >= CURRENT_DATE - 7)::int AS reviews_last_7d,
       COUNT(*) FILTER (WHERE review_date >= CURRENT_DATE - 15)::int AS reviews_last_15d,
       COUNT(*) FILTER (WHERE review_date >= CURRENT_DATE - 20)::int AS reviews_last_20d
     FROM reviews`
  );

  return {
    ...counts.rows[0],
    ...reviewsStats.rows[0],
  };
}

async function cleanupBogusProducts() {
  const { rowCount } = await db.query(
    `DELETE FROM review_products
      WHERE title ILIKE '%sign in or create account%'
         OR title = 'Sign in'
         OR (scrape_status = 'ok' AND total_ratings IS NULL AND total_reviews IS NULL AND title IS NULL)`
  );
  logger.info({ purged: rowCount }, 'Cleaned up bogus review_products rows');
  return rowCount;
}

async function purgeReviewsData({ marketplace = null, identifier = null, identifiers = null, all = false } = {}) {
  await ensureSchema();
  if (all) {
    const r1 = await db.query(`DELETE FROM reviews`);
    const r2 = await db.query(`DELETE FROM review_product_daily`);
    const r3 = await db.query(`DELETE FROM review_product_snapshots`);
    const r4 = await db.query(`DELETE FROM review_products`);
    logger.info({ reviews: r1.rowCount, products: r4.rowCount }, 'Purged ALL review data');
    return { purgedReviews: r1.rowCount, purgedProducts: r4.rowCount };
  }

  const idList = identifiers && Array.isArray(identifiers) ? identifiers : (identifier ? [identifier] : []);
  if (!idList.length && !marketplace) {
    throw new Error('Must specify marketplace, identifier, or all: true to purge');
  }

  const where = [];
  const params = [];
  if (marketplace) {
    params.push(marketplace);
    where.push(`marketplace = $${params.length}`);
  }
  if (idList.length) {
    params.push(idList);
    where.push(`identifier = ANY($${params.length}::text[])`);
  }
  const whereSql = where.join(' AND ');

  const r1 = await db.query(`DELETE FROM reviews WHERE ${whereSql}`, params);
  const r2 = await db.query(`DELETE FROM review_product_daily WHERE ${whereSql}`, params);
  const r3 = await db.query(`DELETE FROM review_product_snapshots WHERE ${whereSql}`, params);
  const r4 = await db.query(`DELETE FROM review_products WHERE ${whereSql}`, params);
  logger.info({ marketplace, count: idList.length, reviews: r1.rowCount, products: r4.rowCount }, 'Purged specific review data');
  return { purgedReviews: r1.rowCount, purgedProducts: r4.rowCount };
}

async function getProductSentimentAnalytics(marketplace, identifier) {
  await ensureSchema();
  const { rows } = await db.query(
    `SELECT
       COUNT(*)::int AS total_reviews,
       COUNT(*) FILTER (WHERE rating >= 4)::int AS positive_reviews,
       COUNT(*) FILTER (WHERE rating = 3)::int AS neutral_reviews,
       COUNT(*) FILTER (WHERE rating <= 2)::int AS negative_reviews,
       COUNT(*) FILTER (WHERE jsonb_array_length(images) > 0)::int AS reviews_with_images,
       COALESCE(SUM(jsonb_array_length(images)), 0)::int AS total_images,
       ROUND(AVG(rating)::numeric, 2) AS calculated_avg_rating
     FROM reviews
     WHERE marketplace = $1 AND identifier = $2`,
    [marketplace, identifier]
  );
  return rows[0] || {
    total_reviews: 0,
    positive_reviews: 0,
    neutral_reviews: 0,
    negative_reviews: 0,
    reviews_with_images: 0,
    total_images: 0,
    calculated_avg_rating: null,
  };
}

module.exports = {
  ensureSchema,
  upsertProduct,
  recordProductSnapshot,
  getProductSnapshots,
  getDashboardStats,
  cleanupBogusProducts,
  purgeReviewsData,
  getProductSentimentAnalytics,
  insertReview,
  applyDailySummary,
  listProducts,
  getProduct,
  listReviews,
  listDistinctSizes,
  getSizeBreakdown,
  backfillVariants,
  listDaily,
  // Pass-throughs so callers can run raw SQL against the primary Hostinger pool
  // without importing the db module directly. Mirrors the surface of amazonDb.js.
  query: (text, params) => db.query(text, params),
  enabled: db.enabled !== false,
};
