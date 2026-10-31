-- v2 schema: offer cards + CSV listings + daily eligibility history
-- Safe to re-run after truncate; drops app tables first.

DROP TABLE IF EXISTS sku_eligibility_daily CASCADE;
DROP TABLE IF EXISTS offer_listings CASCADE;
DROP TABLE IF EXISTS offers CASCADE;
DROP TABLE IF EXISTS scrape_job_logs CASCADE;
DROP TABLE IF EXISTS scrape_jobs CASCADE;
DROP TABLE IF EXISTS seller_sessions CASCADE;

CREATE TABLE seller_sessions (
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

CREATE TABLE scrape_jobs (
  id              SERIAL PRIMARY KEY,
  status          TEXT NOT NULL CHECK (status IN ('queued','running','awaiting_otp','success','failed','partial')),
  started_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at     TIMESTAMPTZ,
  scrape_date     DATE NOT NULL DEFAULT (CURRENT_DATE),
  total_offers    INT,
  processed       INT DEFAULT 0,
  failed_offers   JSONB DEFAULT '[]'::jsonb,
  error_message   TEXT,
  triggered_by    TEXT
);

CREATE TABLE offers (
  offer_id          TEXT PRIMARY KEY,              -- e.g. nb:mp:01584b3328
  title             TEXT,                          -- Extra 7% Off
  offer_type        TEXT,                          -- Listing Discount
  status            TEXT,                          -- Ongoing / Paused / …
  discount_text     TEXT,                          -- 7% off
  discount_pct      NUMERIC(8,2),
  start_date        TIMESTAMPTZ,                   -- Starts on
  end_date          TIMESTAMPTZ,                   -- Ends on
  last_scraped_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_job_id       INT REFERENCES scrape_jobs(id),
  raw_meta          JSONB
);

CREATE INDEX idx_offers_status ON offers(status);
CREATE INDEX idx_offers_type ON offers(offer_type);
CREATE INDEX idx_offers_end_date ON offers(end_date);
CREATE INDEX idx_offers_last_scraped ON offers(last_scraped_at DESC);

-- One row per listing per offer per calendar day (daily history, never wipe past days)
CREATE TABLE offer_listings (
  id                BIGSERIAL PRIMARY KEY,
  offer_id          TEXT NOT NULL REFERENCES offers(offer_id) ON DELETE CASCADE,
  scrape_date       DATE NOT NULL,
  downloaded_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  job_id            INT REFERENCES scrape_jobs(id),
  listing_id        TEXT,                          -- Listing ID from CSV
  fsn               TEXT,
  sku               TEXT,                          -- SKU ID
  mrp               NUMERIC(12,2),                 -- MRP(Rs)
  selling_price     NUMERIC(12,2),                 -- Selling Price(Rs)
  benchmark_price   NUMERIC(12,2),                 -- Benchmark Price(Rs)
  raw_row           JSONB,
  UNIQUE (offer_id, listing_id, scrape_date)
);

CREATE INDEX idx_offer_listings_offer_id ON offer_listings(offer_id);
CREATE INDEX idx_offer_listings_sku ON offer_listings(sku);
CREATE INDEX idx_offer_listings_fsn ON offer_listings(fsn);
CREATE INDEX idx_offer_listings_scrape_date ON offer_listings(scrape_date DESC);
CREATE INDEX idx_offer_listings_listing_id ON offer_listings(listing_id);

-- Flattened daily eligibility for analysis: "was SKU X in offer Y on date Z?"
CREATE TABLE sku_eligibility_daily (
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

CREATE INDEX idx_elig_sku_date ON sku_eligibility_daily(sku, scrape_date DESC);
CREATE INDEX idx_elig_offer_date ON sku_eligibility_daily(offer_id, scrape_date DESC);
CREATE INDEX idx_elig_date ON sku_eligibility_daily(scrape_date DESC);

CREATE TABLE scrape_job_logs (
  id         BIGSERIAL PRIMARY KEY,
  job_id     INT NOT NULL REFERENCES scrape_jobs(id) ON DELETE CASCADE,
  level      TEXT NOT NULL DEFAULT 'info',
  message    TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_scrape_job_logs_job_id ON scrape_job_logs(job_id, id);

-- Mark this migration applied (run-migration tracks by filename id)
