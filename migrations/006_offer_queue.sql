-- Persist full offer-ID queue for each scrape job (collected before detail scrape)
ALTER TABLE scrape_jobs
  ADD COLUMN IF NOT EXISTS offer_queue JSONB NOT NULL DEFAULT '[]'::jsonb;
