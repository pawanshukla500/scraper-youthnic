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
  total_offers    INT,
  processed       INT DEFAULT 0,
  failed_offers   JSONB DEFAULT '[]'::jsonb,
  error_message   TEXT,
  triggered_by    TEXT
);

CREATE TABLE offers (
  offer_id        TEXT PRIMARY KEY,
  title           TEXT,
  offer_type      TEXT,
  state           TEXT,
  start_date      TIMESTAMPTZ,
  end_date        TIMESTAMPTZ,
  scraped_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  job_id          INT REFERENCES scrape_jobs(id),
  raw_meta        JSONB
);

CREATE TABLE offer_listings (
  id              BIGSERIAL PRIMARY KEY,
  offer_id        TEXT NOT NULL REFERENCES offers(offer_id) ON DELETE CASCADE,
  fsn             TEXT,
  product_title   TEXT,
  sku             TEXT,
  mrp             NUMERIC(12,2),
  selling_price   NUMERIC(12,2),
  inventory       INT,
  status          TEXT,
  raw_row         JSONB
);

CREATE INDEX idx_offer_listings_offer_id ON offer_listings(offer_id);
CREATE INDEX idx_offers_scraped_at ON offers(scraped_at DESC);

-- Job logs for UI polling (append-only)
CREATE TABLE scrape_job_logs (
  id         BIGSERIAL PRIMARY KEY,
  job_id     INT NOT NULL REFERENCES scrape_jobs(id) ON DELETE CASCADE,
  level      TEXT NOT NULL DEFAULT 'info',
  message    TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_scrape_job_logs_job_id ON scrape_job_logs(job_id, id);
