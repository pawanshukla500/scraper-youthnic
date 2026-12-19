-- ============================================================================
-- Migration: 023_desktop_agent.sql
-- Server-provisioned desktop agent: registered devices (bearer-token auth),
-- web -> desktop commands, and the distributed run-once-per-day schedule lock.
-- See docs/DESKTOP_AGENT_PROTOCOL.md. Idempotent.
-- ============================================================================

CREATE TABLE IF NOT EXISTS desktop_devices (
  id                BIGSERIAL PRIMARY KEY,
  device_id         TEXT NOT NULL UNIQUE,
  user_id           INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_name       TEXT NOT NULL DEFAULT '',
  platform          TEXT,
  app_version       TEXT,
  token_hash        TEXT NOT NULL,
  token_expires_at  TIMESTAMPTZ NOT NULL,
  revoked_at        TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at      TIMESTAMPTZ,
  last_ip           TEXT,
  status            JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS idx_desktop_devices_user ON desktop_devices(user_id);
CREATE INDEX IF NOT EXISTS idx_desktop_devices_token ON desktop_devices(token_hash);
CREATE INDEX IF NOT EXISTS idx_desktop_devices_seen ON desktop_devices(last_seen_at DESC);

CREATE TABLE IF NOT EXISTS desktop_commands (
  id            BIGSERIAL PRIMARY KEY,
  device_id     TEXT,
  command       TEXT NOT NULL,
  payload       JSONB NOT NULL DEFAULT '{}'::jsonb,
  status        TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending','delivered','done','failed','expired')),
  created_by    INT REFERENCES users(id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  delivered_at  TIMESTAMPTZ,
  delivered_to  TEXT,
  finished_at   TIMESTAMPTZ,
  result        JSONB
);
CREATE INDEX IF NOT EXISTS idx_desktop_commands_pending
  ON desktop_commands(status, device_id, id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_desktop_commands_created_by ON desktop_commands(created_by);

CREATE TABLE IF NOT EXISTS desktop_schedule_runs (
  task         TEXT NOT NULL,
  run_date     DATE NOT NULL,
  device_id    TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'running'
               CHECK (status IN ('running','success','failed','skipped')),
  started_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at  TIMESTAMPTZ,
  error        TEXT,
  PRIMARY KEY (task, run_date)
);
CREATE INDEX IF NOT EXISTS idx_desktop_schedule_runs_started ON desktop_schedule_runs(started_at DESC);
