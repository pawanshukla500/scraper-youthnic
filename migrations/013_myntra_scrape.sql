CREATE TABLE IF NOT EXISTS myntra_scrape_jobs (
  id            BIGSERIAL PRIMARY KEY,
  status        TEXT NOT NULL DEFAULT 'queued',
  scrape_date   DATE NOT NULL DEFAULT CURRENT_DATE,
  start_url     TEXT NOT NULL,
  max_pages     INT NOT NULL DEFAULT 10,
  max_products  INT NOT NULL DEFAULT 500,
  delay_ms      INT NOT NULL DEFAULT 1000,
  triggered_by  TEXT,
  total         INT NOT NULL DEFAULT 0,
  processed     INT NOT NULL DEFAULT 0,
  ok_count      INT NOT NULL DEFAULT 0,
  fail_count    INT NOT NULL DEFAULT 0,
  error_message TEXT,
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
  page_no     INT NOT NULL,
  rank        INT NOT NULL,
  product_id  BIGINT NOT NULL,
  listing     JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (job_id, page_no, rank)
);
CREATE INDEX IF NOT EXISTS idx_myntra_listing_product ON myntra_listing_snapshots(product_id);

CREATE TABLE IF NOT EXISTS myntra_product_daily (
  scrape_date DATE NOT NULL,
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
  PRIMARY KEY (scrape_date, product_id)
);
CREATE INDEX IF NOT EXISTS idx_myntra_product_daily_job ON myntra_product_daily(job_id);
