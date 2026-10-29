-- ============================================================================
-- Migration: 003_optimize_foreign_keys_and_reports.sql
-- Agency Database Optimizer: Index Foreign Keys and Optimize Report Scans
-- ============================================================================

-- 1. Index Unindexed Foreign Keys to prevent Sequential Scans on DELETE / CASCADE / JOIN
CREATE INDEX IF NOT EXISTS idx_offer_listings_job_id 
  ON offer_listings(job_id);

CREATE INDEX IF NOT EXISTS idx_offers_last_job_id 
  ON offers(last_job_id);

CREATE INDEX IF NOT EXISTS idx_listing_first_seen_first_job_id 
  ON listing_first_seen(first_job_id);

CREATE INDEX IF NOT EXISTS idx_recall_candidates_first_job 
  ON flipkart_recall_candidates(first_seen_job_id);

CREATE INDEX IF NOT EXISTS idx_recall_candidates_last_job 
  ON flipkart_recall_candidates(last_seen_job_id);

CREATE INDEX IF NOT EXISTS idx_recall_detail_rows_job_id 
  ON flipkart_recall_detail_rows(job_id);

CREATE INDEX IF NOT EXISTS idx_app_settings_updated_by 
  ON app_settings(updated_by);

-- 2. Composite Performance Index for Offer Details & Daily Report Extraction
CREATE INDEX IF NOT EXISTS idx_offer_listings_offer_date 
  ON offer_listings(offer_id, scrape_date DESC);

-- 3. Composite Index for Selling Prices Range Scans (Used in price changes & history)
CREATE INDEX IF NOT EXISTS idx_listing_prices_lid_date 
  ON listing_selling_prices(listing_id, price_date DESC);
