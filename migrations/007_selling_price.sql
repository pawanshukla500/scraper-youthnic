-- Unique catalog listings (Listing ID / FSN / SKU) + daily Flipkart.com selling prices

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
  UNIQUE (listing_id, price_date)
);

CREATE INDEX IF NOT EXISTS idx_listing_prices_date ON listing_selling_prices(price_date DESC);
CREATE INDEX IF NOT EXISTS idx_listing_prices_listing ON listing_selling_prices(listing_id);

CREATE TABLE IF NOT EXISTS price_scrape_jobs (
  id              SERIAL PRIMARY KEY,
  status          TEXT NOT NULL CHECK (
    status IN ('queued','running','success','partial','failed','cancelled')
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

CREATE TABLE IF NOT EXISTS price_scrape_job_logs (
  id         BIGSERIAL PRIMARY KEY,
  job_id     INT NOT NULL REFERENCES price_scrape_jobs(id) ON DELETE CASCADE,
  level      TEXT NOT NULL DEFAULT 'info',
  message    TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_price_job_logs_job ON price_scrape_job_logs(job_id, id);
