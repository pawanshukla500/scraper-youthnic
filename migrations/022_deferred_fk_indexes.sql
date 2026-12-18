-- ============================================================================
-- Migration: 022_deferred_fk_indexes.sql
-- Foreign-key and report indexes for tables created after migration 003.
-- These statements were part of 003_optimize_foreign_keys_and_reports.sql,
-- which failed on a fresh database because flipkart_recall_candidates (012),
-- app_settings (008) and listing_selling_prices (007) did not exist yet.
-- Idempotent: databases that already have the indexes are unaffected.
-- ============================================================================

CREATE INDEX IF NOT EXISTS idx_recall_candidates_first_job
  ON flipkart_recall_candidates(first_seen_job_id);

CREATE INDEX IF NOT EXISTS idx_recall_candidates_last_job
  ON flipkart_recall_candidates(last_seen_job_id);

CREATE INDEX IF NOT EXISTS idx_recall_detail_rows_job_id
  ON flipkart_recall_detail_rows(job_id);

CREATE INDEX IF NOT EXISTS idx_app_settings_updated_by
  ON app_settings(updated_by);

-- Composite index for selling-price range scans (price changes & history)
CREATE INDEX IF NOT EXISTS idx_listing_prices_lid_date
  ON listing_selling_prices(listing_id, price_date DESC);
