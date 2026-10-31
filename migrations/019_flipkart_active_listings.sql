-- Flipkart Active Listings: Catalog (first-seen permanent data) + Daily Metrics (daily stock & selling price)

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
