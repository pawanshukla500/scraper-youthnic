'use strict';

/**
 * Office / local Postgres — sync target for scrape data when online.
 * Uses OFFICE_DATABASE_URL (falls back to legacy DATABASE_URL only if
 * OFFICE_DATABASE_URL is unset AND DATABASE_URL is not Neon).
 */

const { Pool } = require('pg');
const config = require('../config');
const logger = require('../utils/logger');

const connectionString = config.officeDatabaseUrl;
const enabled = Boolean(connectionString);

const pool = enabled
  ? new Pool({
      connectionString,
      max: 5,
      idleTimeoutMillis: 20_000,
      connectionTimeoutMillis: 8_000,
      ssl: /sslmode=require/i.test(connectionString)
        ? { rejectUnauthorized: false }
        : undefined,
    })
  : null;

if (pool) {
  pool.on('error', (err) => {
    logger.error({ err }, 'Unexpected office DB pool error');
  });
}

async function query(text, params) {
  if (!pool) throw new Error('Office DB not configured (set OFFICE_DATABASE_URL)');
  return pool.query(text, params);
}

async function ping() {
  if (!pool) return false;
  try {
    await pool.query('SELECT 1');
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  pool,
  query,
  ping,
  enabled,
  connectionString: connectionString
    ? connectionString.replace(/:[^:@/]+@/, ':***@')
    : null,
};
