-- Ops: alert log + optional settings keys

CREATE TABLE IF NOT EXISTS alert_log (
  id         BIGSERIAL PRIMARY KEY,
  kind       TEXT NOT NULL,
  message    TEXT NOT NULL,
  meta       JSONB DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_alert_log_created ON alert_log(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_alert_log_kind ON alert_log(kind);

INSERT INTO app_settings (key, value, updated_at)
VALUES ('price_proxy', '', now())
ON CONFLICT (key) DO NOTHING;
