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

INSERT INTO myntra_categories (id, label, listing_url, enabled, max_pages, max_products, delay_ms, sort_order)
VALUES
  ('kurta-set', 'Kurta Set', 'https://www.myntra.com/kurta-set-for-woman', true, 10, 500, 1000, 1),
  ('kurtis', 'Kurtis', 'https://www.myntra.com/kurtis-for-woman', true, 10, 500, 1000, 2),
  ('kurtas', 'Kurtas', 'https://www.myntra.com/kurtas-for-woman', true, 10, 500, 1000, 3)
ON CONFLICT (id) DO UPDATE SET
  label = EXCLUDED.label,
  listing_url = EXCLUDED.listing_url,
  enabled = COALESCE(myntra_categories.enabled, EXCLUDED.enabled),
  max_pages = COALESCE(myntra_categories.max_pages, EXCLUDED.max_pages),
  max_products = COALESCE(myntra_categories.max_products, EXCLUDED.max_products),
  delay_ms = COALESCE(myntra_categories.delay_ms, EXCLUDED.delay_ms),
  sort_order = EXCLUDED.sort_order,
  updated_at = now();

ALTER TABLE myntra_scrape_jobs ADD COLUMN IF NOT EXISTS category_id TEXT;
ALTER TABLE myntra_scrape_jobs ADD COLUMN IF NOT EXISTS category_ids JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE myntra_scrape_jobs ADD COLUMN IF NOT EXISTS mode TEXT NOT NULL DEFAULT 'manual';
ALTER TABLE myntra_scrape_jobs ADD COLUMN IF NOT EXISTS analysis_payload JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE myntra_scrape_jobs ADD COLUMN IF NOT EXISTS report_sent_at TIMESTAMPTZ;

ALTER TABLE myntra_listing_snapshots ADD COLUMN IF NOT EXISTS category_id TEXT;
UPDATE myntra_listing_snapshots SET category_id = 'manual' WHERE category_id IS NULL;
ALTER TABLE myntra_listing_snapshots ALTER COLUMN category_id SET DEFAULT 'manual';
ALTER TABLE myntra_listing_snapshots ALTER COLUMN category_id SET NOT NULL;
ALTER TABLE myntra_listing_snapshots DROP CONSTRAINT IF EXISTS myntra_listing_snapshots_pkey;
ALTER TABLE myntra_listing_snapshots ADD PRIMARY KEY (job_id, category_id, page_no, rank);
CREATE INDEX IF NOT EXISTS idx_myntra_listing_category_product ON myntra_listing_snapshots(category_id, product_id);

ALTER TABLE myntra_product_daily ADD COLUMN IF NOT EXISTS category_id TEXT;
UPDATE myntra_product_daily SET category_id = 'manual' WHERE category_id IS NULL;
ALTER TABLE myntra_product_daily ALTER COLUMN category_id SET DEFAULT 'manual';
ALTER TABLE myntra_product_daily ALTER COLUMN category_id SET NOT NULL;
ALTER TABLE myntra_product_daily DROP CONSTRAINT IF EXISTS myntra_product_daily_pkey;
ALTER TABLE myntra_product_daily ADD PRIMARY KEY (scrape_date, category_id, product_id);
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
