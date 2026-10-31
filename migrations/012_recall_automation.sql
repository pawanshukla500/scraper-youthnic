-- Flipkart recall automation: bulk recall candidates, detail rows, and job logs.

CREATE TABLE IF NOT EXISTS recall_scrape_jobs (
  id               SERIAL PRIMARY KEY,
  status           TEXT NOT NULL CHECK (
    status IN ('queued','running','awaiting_otp','success','partial','failed','cancelled')
  ),
  started_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at      TIMESTAMPTZ,
  scrape_date      DATE NOT NULL DEFAULT CURRENT_DATE,
  total_recalls    INT DEFAULT 0,
  processed        INT DEFAULT 0,
  skipped          INT DEFAULT 0,
  appended_rows    INT DEFAULT 0,
  failed_recalls   JSONB NOT NULL DEFAULT '[]'::jsonb,
  error_message    TEXT,
  triggered_by     TEXT
);

CREATE TABLE IF NOT EXISTS recall_scrape_job_logs (
  id          BIGSERIAL PRIMARY KEY,
  job_id      INT NOT NULL REFERENCES recall_scrape_jobs(id) ON DELETE CASCADE,
  level       TEXT NOT NULL DEFAULT 'info',
  message     TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_recall_job_logs_job ON recall_scrape_job_logs(job_id, id);

CREATE TABLE IF NOT EXISTS flipkart_recall_candidates (
  id                BIGSERIAL PRIMARY KEY,
  recall_id         TEXT NOT NULL,
  recall_search_id  TEXT NOT NULL,
  warehouse_id      TEXT NOT NULL,
  current_status    TEXT NOT NULL,
  action_date       TIMESTAMPTZ,
  action_key        TEXT NOT NULL DEFAULT '',
  raw_row           JSONB NOT NULL DEFAULT '{}'::jsonb,
  first_seen_job_id INT REFERENCES recall_scrape_jobs(id),
  last_seen_job_id  INT REFERENCES recall_scrape_jobs(id),
  detail_rows       INT NOT NULL DEFAULT 0,
  appended_rows     INT NOT NULL DEFAULT 0,
  sheet_appended_at TIMESTAMPTZ,
  skip_reason       TEXT,
  error_message     TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (recall_id, warehouse_id, action_key)
);
CREATE INDEX IF NOT EXISTS idx_recall_candidates_recall ON flipkart_recall_candidates(recall_id);
CREATE INDEX IF NOT EXISTS idx_recall_candidates_status ON flipkart_recall_candidates(current_status);
CREATE INDEX IF NOT EXISTS idx_recall_candidates_updated ON flipkart_recall_candidates(updated_at DESC);

CREATE TABLE IF NOT EXISTS flipkart_recall_detail_rows (
  id                    BIGSERIAL PRIMARY KEY,
  recall_id             TEXT NOT NULL,
  recall_search_id      TEXT NOT NULL,
  warehouse_id          TEXT NOT NULL,
  action_date           TIMESTAMPTZ,
  row_key               TEXT NOT NULL,
  product_name          TEXT,
  fsn                   TEXT,
  listing_id            TEXT,
  sku_id                TEXT,
  model_id              TEXT,
  style_code            TEXT,
  size                  TEXT,
  color                 TEXT,
  isbn                  TEXT,
  brand                 TEXT,
  requested_quantity    NUMERIC(12,2),
  dispatched_quantity   NUMERIC(12,2),
  delivered_quantity    NUMERIC(12,2),
  wsn                   TEXT,
  order_id              TEXT,
  return_id             TEXT,
  investigation_reason  TEXT,
  return_reason         TEXT,
  spf                   TEXT,
  raw_row               JSONB NOT NULL DEFAULT '{}'::jsonb,
  job_id                INT REFERENCES recall_scrape_jobs(id),
  appended_at           TIMESTAMPTZ,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (recall_id, row_key)
);
CREATE INDEX IF NOT EXISTS idx_recall_detail_recall ON flipkart_recall_detail_rows(recall_id);
CREATE INDEX IF NOT EXISTS idx_recall_detail_appended ON flipkart_recall_detail_rows(appended_at DESC);
