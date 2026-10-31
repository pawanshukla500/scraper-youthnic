-- 021: Cross-process OTP relay for desktop-claimed recall runs.
-- The web dashboard POSTs the code here; the desktop worker that actually
-- runs the browser polls this table and delivers the code to its in-process
-- otp-bus. Rows are claimed exactly once (consumed_at).
CREATE TABLE IF NOT EXISTS recall_otp_relay (
  id         SERIAL PRIMARY KEY,
  job_id     INTEGER NOT NULL,
  code       TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  consumed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_recall_otp_relay_open ON recall_otp_relay(job_id) WHERE consumed_at IS NULL;
