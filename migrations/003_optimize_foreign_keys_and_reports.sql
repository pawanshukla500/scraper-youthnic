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

-- 2. Composite Performance Index for Offer Details & Daily Report Extraction
CREATE INDEX IF NOT EXISTS idx_offer_listings_offer_date 
  ON offer_listings(offer_id, scrape_date DESC);

-- Indexes on tables created by later migrations (recall, app_settings,
-- listing_selling_prices) are in 022_deferred_fk_indexes.sql, so this file
-- also applies cleanly to a fresh database.
