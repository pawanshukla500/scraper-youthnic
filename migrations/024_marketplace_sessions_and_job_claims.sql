-- ============================================================================
-- Migration: 024_marketplace_sessions_and_job_claims.sql
-- 1) marketplace_sessions: persisted login cookies/localStorage per marketplace
--    account (Flipkart / Amazon / Myntra) + login attempt cool-down state.
-- 2) claimed_by_device / claimed_at on every queue-backed job table so a desktop
--    can re-queue its own orphaned 'running' rows after a crash.
-- See docs/DESKTOP_AGENT_PROTOCOL.md. Idempotent; ALTER ... IF EXISTS covers
-- tables that only exist after an app-level ensureSchema().
-- ============================================================================

CREATE TABLE IF NOT EXISTS marketplace_sessions (
  id                 BIGSERIAL PRIMARY KEY,
  marketplace        TEXT NOT NULL,
  account_key        TEXT NOT NULL,
  cookies_json       JSONB NOT NULL DEFAULT '[]'::jsonb,
  local_storage      JSONB NOT NULL DEFAULT '{}'::jsonb,
  user_agent         TEXT,
  state              TEXT NOT NULL DEFAULT 'missing'
                     CHECK (state IN ('valid','expired','missing','needs_manual','login_failed')),
  login_method       TEXT,
  fail_count         INT NOT NULL DEFAULT 0,
  next_attempt_at    TIMESTAMPTZ,
  last_error         TEXT,
  last_login_at      TIMESTAMPTZ,
  last_validated_at  TIMESTAMPTZ,
  updated_by_device  TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (marketplace, account_key)
);
CREATE INDEX IF NOT EXISTS idx_marketplace_sessions_mp ON marketplace_sessions(marketplace, updated_at DESC);

ALTER TABLE IF EXISTS scrape_jobs             ADD COLUMN IF NOT EXISTS claimed_by_device TEXT, ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;
ALTER TABLE IF EXISTS price_scrape_jobs       ADD COLUMN IF NOT EXISTS claimed_by_device TEXT, ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;
ALTER TABLE IF EXISTS recall_scrape_jobs      ADD COLUMN IF NOT EXISTS claimed_by_device TEXT, ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;
ALTER TABLE IF EXISTS active_listing_jobs     ADD COLUMN IF NOT EXISTS claimed_by_device TEXT, ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;
ALTER TABLE IF EXISTS amazon_asin_scrape_jobs ADD COLUMN IF NOT EXISTS claimed_by_device TEXT, ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;
ALTER TABLE IF EXISTS review_scrape_jobs      ADD COLUMN IF NOT EXISTS claimed_by_device TEXT, ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;
ALTER TABLE IF EXISTS myntra_scrape_jobs      ADD COLUMN IF NOT EXISTS claimed_by_device TEXT, ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;
