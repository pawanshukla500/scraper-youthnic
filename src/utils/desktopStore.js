'use strict';

/**
 * Persistence for the desktop agent control plane (Protocol §1): devices,
 * commands, schedule runs and marketplace sessions. DDL mirrors migrations
 * 023/024 so the routes also work on a database where ensureAppSchema ran
 * but the migration files were never applied.
 */

const db = require('../db');
const logger = require('./logger');

const COMMANDS = [
  'run-task',
  'login-marketplace',
  'validate-session',
  'sync-grant',
  'flush-staging',
  'check-update',
];

const MARKETPLACES = ['flipkart', 'amazon', 'myntra'];

const SCHEMA_SQL = `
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
ALTER TABLE desktop_schedule_runs ADD COLUMN IF NOT EXISTS run_slot TEXT NOT NULL DEFAULT '';
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
     WHERE i.indrelid = 'public.desktop_schedule_runs'::regclass AND i.indisprimary AND a.attname = 'run_slot'
  ) THEN
    ALTER TABLE desktop_schedule_runs DROP CONSTRAINT IF EXISTS desktop_schedule_runs_pkey;
    ALTER TABLE desktop_schedule_runs ADD PRIMARY KEY (task, run_date, run_slot);
  END IF;
END $$;
ALTER TABLE desktop_devices
  ADD COLUMN IF NOT EXISTS prev_token_hash TEXT,
  ADD COLUMN IF NOT EXISTS prev_token_valid_until TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_desktop_devices_prev_token ON desktop_devices(prev_token_hash) WHERE prev_token_hash IS NOT NULL;
`;

let schemaPromise = null;

function ensureDesktopSchema() {
  if (!schemaPromise) {
    schemaPromise = db.query(SCHEMA_SQL).catch((err) => {
      schemaPromise = null;
      throw err;
    });
  }
  return schemaPromise;
}

const SECRET_KEY_RE = /pass|secret|token|cookie|authorization|api[_-]?key|service[_-]?account/i;

/** Deep-copy a heartbeat/result payload dropping secret-looking keys (Protocol §0.4). */
function stripSecrets(value) {
  if (Array.isArray(value)) return value.map(stripSecrets);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_KEY_RE.test(k)) continue;
      out[k] = stripSecrets(v);
    }
    return out;
  }
  return value;
}

async function upsertDeviceLogin({ deviceId, userId, deviceName, platform, appVersion, tokenHash, expiresAt, ip }) {
  await ensureDesktopSchema();
  const { rows } = await db.query(
    `INSERT INTO desktop_devices
       (device_id, user_id, device_name, platform, app_version, token_hash, token_expires_at, revoked_at, last_seen_at, last_ip)
     VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, now(), $8)
     ON CONFLICT (device_id) DO UPDATE SET
       user_id = EXCLUDED.user_id,
       device_name = EXCLUDED.device_name,
       platform = EXCLUDED.platform,
       app_version = EXCLUDED.app_version,
       token_hash = EXCLUDED.token_hash,
       token_expires_at = EXCLUDED.token_expires_at,
       revoked_at = NULL,
       last_seen_at = now(),
       last_ip = EXCLUDED.last_ip
     RETURNING id, device_id, device_name, platform, app_version, token_expires_at, created_at`,
    [deviceId, userId, deviceName || '', platform || null, appVersion || null, tokenHash, expiresAt, ip || null]
  );
  return rows[0];
}

async function findDeviceByTokenHash(tokenHash) {
  await ensureDesktopSchema();
  const { rows } = await db.query(
    `SELECT d.id, d.device_id, d.device_name, d.platform, d.app_version,
            d.token_hash, d.token_expires_at, d.revoked_at, d.last_seen_at,
            (d.token_hash <> $1) AS via_previous_token,
            u.id AS user_id, u.name AS user_name, u.email AS user_email, u.role AS user_role
     FROM desktop_devices d
     JOIN users u ON u.id = d.user_id
     WHERE d.token_hash = $1
        OR (d.prev_token_hash = $1 AND d.prev_token_valid_until > now())`,
    [tokenHash]
  );
  return rows[0] || null;
}

async function touchDeviceSeen(deviceId, ip) {
  await db.query(
    `UPDATE desktop_devices SET last_seen_at = now(), last_ip = COALESCE($2, last_ip) WHERE device_id = $1`,
    [deviceId, ip || null]
  );
}

async function rotateDeviceToken(deviceId, tokenHash, expiresAt) {
  await db.query(
    `UPDATE desktop_devices
        SET prev_token_hash = token_hash, prev_token_valid_until = now() + interval '24 hours',
            token_hash = $2, token_expires_at = $3, last_seen_at = now()
      WHERE device_id = $1 AND revoked_at IS NULL`,
    [deviceId, tokenHash, expiresAt]
  );
}

async function revokeDevice(deviceId) {
  await ensureDesktopSchema();
  const { rows } = await db.query(
    `UPDATE desktop_devices SET revoked_at = now() WHERE device_id = $1 RETURNING device_id`,
    [deviceId]
  );
  return rows.length > 0;
}

async function setDeviceStatus(deviceId, status) {
  await db.query(`UPDATE desktop_devices SET status = $2::jsonb WHERE device_id = $1`, [
    deviceId,
    JSON.stringify(stripSecrets(status || {})),
  ]);
}

async function listDevices() {
  await ensureDesktopSchema();
  const { rows } = await db.query(
    `SELECT d.device_id, d.device_name, d.platform, d.app_version,
            d.token_expires_at, d.revoked_at, d.created_at, d.last_seen_at, d.last_ip, d.status,
            u.id AS user_id, u.name AS user_name, u.email AS user_email, u.role AS user_role
     FROM desktop_devices d JOIN users u ON u.id = d.user_id
     ORDER BY d.last_seen_at DESC NULLS LAST, d.created_at DESC`
  );
  return rows;
}

async function createCommand({ deviceId = null, command, payload = {}, createdBy = null }) {
  await ensureDesktopSchema();
  const { rows } = await db.query(
    `INSERT INTO desktop_commands (device_id, command, payload, created_by)
     VALUES ($1, $2, $3::jsonb, $4) RETURNING id`,
    [deviceId || null, command, JSON.stringify(payload || {}), createdBy]
  );
  return Number(rows[0].id);
}

/**
 * Atomically deliver pending commands for this device (or broadcast commands
 * with no device). Pending commands older than 15 minutes expire instead.
 */
async function claimCommandsForDevice(deviceId) {
  await ensureDesktopSchema();
  return db.withTransaction(async (client) => {
    await client.query(
      `UPDATE desktop_commands SET status = 'expired'
       WHERE status = 'pending' AND created_at < now() - interval '15 minutes'`
    );
    const { rows } = await client.query(
      `SELECT id, command, payload FROM desktop_commands
       WHERE status = 'pending' AND (device_id IS NULL OR device_id = $1)
       ORDER BY id FOR UPDATE SKIP LOCKED LIMIT 10`,
      [deviceId]
    );
    for (const row of rows) {
      await client.query(
        `UPDATE desktop_commands SET status = 'delivered', delivered_at = now(), delivered_to = $2 WHERE id = $1`,
        [row.id, deviceId]
      );
    }
    return rows.map((r) => ({ id: Number(r.id), command: r.command, payload: r.payload || {} }));
  });
}

async function finishCommand(id, deviceId, status, result) {
  const { rows } = await db.query(
    `UPDATE desktop_commands
     SET status = $3, finished_at = now(), result = $4::jsonb
     WHERE id = $1 AND delivered_to = $2 AND status = 'delivered'
     RETURNING id`,
    [id, deviceId, status, JSON.stringify(stripSecrets(result || {}))]
  );
  return rows.length > 0;
}

async function listCommands(limit = 50) {
  await ensureDesktopSchema();
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
  const { rows } = await db.query(
    `SELECT id, device_id, delivered_to, command, payload, status, result,
            created_by, created_at, delivered_at, finished_at
     FROM desktop_commands ORDER BY id DESC LIMIT $1`,
    [safeLimit]
  );
  return rows;
}

async function listSessionMeta() {
  await ensureDesktopSchema();
  const { rows } = await db.query(
    `SELECT marketplace, account_key, user_agent, state, login_method,
            fail_count, next_attempt_at, last_error, last_login_at,
            last_validated_at, updated_by_device, created_at, updated_at,
            COALESCE(jsonb_array_length(cookies_json), 0) AS cookie_count
     FROM marketplace_sessions
     ORDER BY marketplace, account_key`
  );
  return rows;
}

/** Validated-shape cookie import (admin API §6): stores cookies, state 'valid'. */
async function upsertSessionCookies({ marketplace, accountKey, cookies, localStorage, userAgent, updatedByDevice }) {
  await ensureDesktopSchema();
  const { rows } = await db.query(
    `INSERT INTO marketplace_sessions
       (marketplace, account_key, cookies_json, local_storage, user_agent, state,
        login_method, last_validated_at, updated_by_device, updated_at)
     VALUES ($1, $2, $3::jsonb, $4::jsonb, $5, 'valid', 'imported', now(), $6, now())
     ON CONFLICT (marketplace, account_key) DO UPDATE SET
       cookies_json = EXCLUDED.cookies_json,
       local_storage = EXCLUDED.local_storage,
       user_agent = EXCLUDED.user_agent,
       state = 'valid',
       login_method = 'imported',
       last_validated_at = now(),
       updated_by_device = EXCLUDED.updated_by_device,
       updated_at = now()
     RETURNING marketplace, account_key, state, updated_at`,
    [
      marketplace,
      accountKey,
      JSON.stringify(cookies),
      JSON.stringify(localStorage || {}),
      userAgent || null,
      updatedByDevice || null,
    ]
  );
  return rows[0];
}

async function listScheduleRuns(limit = 50) {
  await ensureDesktopSchema();
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
  const { rows } = await db.query(
    `SELECT task, to_char(run_date, 'YYYY-MM-DD') AS run_date, run_slot, device_id, status, started_at, finished_at, error
     FROM desktop_schedule_runs ORDER BY started_at DESC LIMIT $1`,
    [safeLimit]
  );
  return rows;
}

module.exports = {
  COMMANDS,
  MARKETPLACES,
  ensureDesktopSchema,
  stripSecrets,
  upsertDeviceLogin,
  findDeviceByTokenHash,
  touchDeviceSeen,
  rotateDeviceToken,
  revokeDevice,
  setDeviceStatus,
  listDevices,
  createCommand,
  claimCommandsForDevice,
  finishCommand,
  listCommands,
  listSessionMeta,
  upsertSessionCookies,
  listScheduleRuns,
  _logger: logger,
};
