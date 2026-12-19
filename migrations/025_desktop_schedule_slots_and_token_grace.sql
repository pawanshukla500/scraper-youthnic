-- ============================================================================
-- Migration: 025_desktop_schedule_slots_and_token_grace.sql
-- 1) desktop_schedule_runs: one row per task, day AND occurrence (run_slot), so a cron schedule that fires
--    several times a day (e.g. "0 9,15 * * *") is not limited to one run per day. Daily time-based tasks keep
--    run_slot = '' and behave exactly as before.
-- 2) desktop_devices: the previous bearer token stays valid for 24 h after a rotation, so two concurrent
--    requests (or a lost response) can never lock an unattended desktop out.
-- Idempotent.
-- ============================================================================

ALTER TABLE IF EXISTS desktop_schedule_runs ADD COLUMN IF NOT EXISTS run_slot TEXT NOT NULL DEFAULT '';

DO $$
BEGIN
  IF to_regclass('public.desktop_schedule_runs') IS NOT NULL
     AND NOT EXISTS (
       SELECT 1
         FROM pg_index i
         JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
        WHERE i.indrelid = 'public.desktop_schedule_runs'::regclass
          AND i.indisprimary
          AND a.attname = 'run_slot'
     ) THEN
    ALTER TABLE desktop_schedule_runs DROP CONSTRAINT IF EXISTS desktop_schedule_runs_pkey;
    ALTER TABLE desktop_schedule_runs ADD PRIMARY KEY (task, run_date, run_slot);
  END IF;
END $$;

ALTER TABLE IF EXISTS desktop_devices
  ADD COLUMN IF NOT EXISTS prev_token_hash TEXT,
  ADD COLUMN IF NOT EXISTS prev_token_valid_until TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_desktop_devices_prev_token
  ON desktop_devices(prev_token_hash) WHERE prev_token_hash IS NOT NULL;
