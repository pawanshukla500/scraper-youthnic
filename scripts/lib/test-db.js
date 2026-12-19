'use strict';

/**
 * Shared test database bootstrap.
 *
 * Creates (or resets) a throwaway PostgreSQL database, applies every file in
 * /migrations, and returns its connection URL. Tests never touch the
 * developer's real database.
 *
 *   const { createTestDatabase } = require('./lib/test-db');
 *   const { url, drop } = await createTestDatabase('my_suite');
 *   process.env.DATABASE_URL = url;
 *   ...
 *   await drop();
 *
 * Admin connection resolution order:
 *   1. TEST_PG_ADMIN_URL  (e.g. postgresql://user:pass@127.0.0.1:5432/postgres)
 *   2. PG_USER / PG_PASS  against 127.0.0.1:${PG_PORT||5432} (same defaults as
 *      scripts/pg-embedded-start.js, which is the documented local Postgres)
 *   3. postgres / postgres (GitHub Actions service container)
 *
 * No Postgres reachable => throws with instructions. Never silently skips.
 */

const fs = require('fs');
const path = require('path');
const { Client } = require('pg');

const MIGRATIONS_DIR = path.join(__dirname, '..', '..', 'migrations');

function adminCandidates() {
  const out = [];
  if (process.env.TEST_PG_ADMIN_URL) out.push(process.env.TEST_PG_ADMIN_URL);
  const port = process.env.PG_PORT || '5432';
  const host = process.env.PG_HOST || '127.0.0.1';
  const localUser = process.env.PG_USER || 'pawanshukla';
  const localPass = process.env.PG_PASS || 'Xchange4SQL$';
  out.push(`postgresql://${encodeURIComponent(localUser)}:${encodeURIComponent(localPass)}@${host}:${port}/postgres`);
  out.push(`postgresql://postgres:postgres@${host}:${port}/postgres`);
  return out;
}

async function connectAdmin() {
  let lastErr = null;
  for (const url of adminCandidates()) {
    const client = new Client({ connectionString: url, connectionTimeoutMillis: 4000 });
    try {
      await client.connect();
      return { client, url };
    } catch (err) {
      lastErr = err;
      try { await client.end(); } catch (_) {}
    }
  }
  throw new Error(
    `No PostgreSQL reachable for tests (${lastErr && lastErr.message}). ` +
    'Start one with `node scripts/pg-embedded-start.js` or set TEST_PG_ADMIN_URL.'
  );
}

function withDatabase(adminUrl, dbName) {
  const u = new URL(adminUrl);
  u.pathname = `/${dbName}`;
  return u.toString();
}

function safeName(name) {
  const n = String(name || 'suite').toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 40);
  return `t_${n}`;
}

/** Databases are per process (t_<name>_<pid>) so concurrent test runs - ours or another tool's - never drop each other's. */
function uniqueName(name) {
  return `${safeName(name)}_${process.pid}`;
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/** Drop t_*_<pid> databases whose owning process is gone (crashed runs). */
async function sweepStale(client) {
  const { rows } = await client.query(`SELECT datname FROM pg_database WHERE datname ~ '^t_.*_[0-9]+$'`);
  for (const { datname } of rows) {
    const pid = Number(datname.slice(datname.lastIndexOf('_') + 1));
    if (!pid || pid === process.pid || pidAlive(pid)) continue;
    try {
      await client.query(`DROP DATABASE IF EXISTS "${datname}" WITH (FORCE)`);
    } catch (_) {
      /* someone else is cleaning it, or it is in use: leave it */
    }
  }
}

async function applyMigrations(url) {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      id TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
    const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
    for (const file of files) {
      const id = file.replace(/\.sql$/, '');
      const done = await client.query('SELECT 1 FROM schema_migrations WHERE id = $1', [id]);
      if (done.rowCount) continue;
      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (id) VALUES ($1)', [id]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${file} failed on test database: ${err.message}`);
      }
    }
  } finally {
    await client.end();
  }
}

/**
 * @param {string} name   suite name (becomes database t_<name>)
 * @param {{migrate?: boolean, reset?: boolean}} [opts]
 * @returns {Promise<{url: string, dbName: string, adminUrl: string, drop: () => Promise<void>}>}
 */
async function createTestDatabase(name, { migrate = true, reset = true } = {}) {
  const dbName = uniqueName(name);
  const { client, url: adminUrl } = await connectAdmin();
  try {
    await sweepStale(client);
    const exists = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName]);
    if (exists.rowCount && reset) {
      await client.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
        [dbName]
      );
      await client.query(`DROP DATABASE IF EXISTS "${dbName}"`);
    }
    if (!exists.rowCount || reset) {
      await client.query(`CREATE DATABASE "${dbName}"`);
    }
  } finally {
    await client.end();
  }
  const url = withDatabase(adminUrl, dbName);
  if (migrate) await applyMigrations(url);

  async function drop() {
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    try {
      await admin.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
        [dbName]
      );
      await admin.query(`DROP DATABASE IF EXISTS "${dbName}"`);
    } finally {
      await admin.end();
    }
  }

  return { url, dbName, adminUrl, drop };
}

module.exports = { createTestDatabase, applyMigrations, adminCandidates };
