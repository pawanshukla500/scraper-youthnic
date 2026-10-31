-- App settings (Flipkart seller credentials editable from admin UI)

CREATE TABLE IF NOT EXISTS app_settings (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by  INT REFERENCES users(id)
);

-- Seed from nothing here; boot code copies from .env if missing
