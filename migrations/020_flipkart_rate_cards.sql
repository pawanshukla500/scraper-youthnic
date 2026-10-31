-- 020: Flipkart rate-card persistence.
-- Stores per-FSN fee tables scraped from the Seller Hub rate card
-- (commission, fixed fee, reverse shipping, collection fee, pick & pack)
-- keyed by (fsn, fulfillment, section). Upserts compare rows_json first so
-- unchanged data is never rewritten.
CREATE TABLE IF NOT EXISTS flipkart_rate_cards (
  fsn          TEXT NOT NULL,
  fulfillment  TEXT NOT NULL CHECK (fulfillment IN ('seller', 'fbf')),
  section      TEXT NOT NULL CHECK (section IN ('commission', 'fixed_fee', 'reverse_shipping_fee', 'collection_fee', 'pick_pack')),
  rows_json    JSONB NOT NULL DEFAULT '[]'::jsonb,
  scraped_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (fsn, fulfillment, section)
);
CREATE INDEX IF NOT EXISTS idx_rate_cards_fsn ON flipkart_rate_cards(fsn);
CREATE INDEX IF NOT EXISTS idx_rate_cards_scraped ON flipkart_rate_cards(scraped_at DESC);
