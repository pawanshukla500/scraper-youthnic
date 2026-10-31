-- In-app email delivery history for MailerSend and the temporary Mailgun fallback.
-- Message bodies and credentials are deliberately not stored.

CREATE TABLE IF NOT EXISTS email_delivery_log (
  id               BIGSERIAL PRIMARY KEY,
  provider         TEXT NOT NULL,
  message_id       TEXT,
  kind             TEXT,
  subject          TEXT NOT NULL,
  sender           TEXT,
  recipients       JSONB NOT NULL DEFAULT '[]'::jsonb,
  cc               JSONB NOT NULL DEFAULT '[]'::jsonb,
  bcc              JSONB NOT NULL DEFAULT '[]'::jsonb,
  attachment_names JSONB NOT NULL DEFAULT '[]'::jsonb,
  status           TEXT NOT NULL,
  response_status  INT,
  error_message    TEXT,
  provider_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  provider_created_at TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_email_delivery_created
  ON email_delivery_log(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_email_delivery_status
  ON email_delivery_log(status, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_email_delivery_provider_message
  ON email_delivery_log(provider, message_id)
  WHERE message_id IS NOT NULL;
