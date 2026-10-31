-- Track when a listing first appeared in an offer (for "new Listing/FSN/SKU" analysis)

CREATE TABLE IF NOT EXISTS listing_first_seen (
  offer_id      TEXT NOT NULL REFERENCES offers(offer_id) ON DELETE CASCADE,
  listing_id    TEXT NOT NULL,
  fsn           TEXT,
  sku           TEXT,
  first_seen_on DATE NOT NULL,
  first_job_id  INT REFERENCES scrape_jobs(id),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (offer_id, listing_id)
);

CREATE INDEX IF NOT EXISTS idx_listing_first_seen_date ON listing_first_seen(first_seen_on DESC);
CREATE INDEX IF NOT EXISTS idx_listing_first_seen_sku ON listing_first_seen(sku);
CREATE INDEX IF NOT EXISTS idx_listing_first_seen_fsn ON listing_first_seen(fsn);
