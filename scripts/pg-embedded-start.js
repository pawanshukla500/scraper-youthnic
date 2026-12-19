'use strict';
/**
 * Local-only helper: starts an embedded Postgres on 127.0.0.1:5432 with the
 * exact credentials the project's .env expects, then creates the `scapingtoo`
 * database (idempotent). Stays running until killed.
 *
 *   node scripts/pg-embedded-start.js
 *
 * Stop: Ctrl+C (Windows console) or `taskkill /F /IM node.exe`.
 */
const path = require('path');
const fs = require('fs');
const EmbeddedPostgres = require('embedded-postgres').default;
const { Client } = require('pg');

const DATA_DIR = process.env.PG_DATA_DIR || (process.platform === 'win32'
  ? path.join(process.env.TEMP || 'C:\\Temp', 'scaper-pg-data')
  : path.join(__dirname, '..', 'data', 'pg-embedded'));
fs.mkdirSync(DATA_DIR, { recursive: true });

const DB_NAME = process.env.PG_DB || 'scapingtoo';
const DB_USER = process.env.PG_USER || 'pawanshukla';
const DB_PASS = process.env.PG_PASS || 'Xchange4SQL$';

const pg = new EmbeddedPostgres({
  databaseDir: DATA_DIR,
  user: DB_USER,
  password: DB_PASS,
  port: 5432,
  persistent: true,
  onLog: (msg) => process.stdout.write('[pg] ' + msg + '\n'),
  onError: (err) => process.stderr.write('[pg-err] ' + (err && err.message ? err.message : err) + '\n'),
});

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function ensureDatabaseExists() {
  const admin = new Client({
    host: '127.0.0.1',
    port: 5432,
    user: DB_USER,
    password: DB_PASS,
    database: 'postgres',
  });
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      await admin.connect();
      break;
    } catch (err) {
      if (attempt === 29) throw err;
      await sleep(500);
    }
  }
  try {
    const { rows } = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [DB_NAME]);
    if (rows.length === 0) {
      // CREATE DATABASE can't be parameterised — quote the identifier safely
      const safe = DB_NAME.replace(/"/g, '""');
      await admin.query(`CREATE DATABASE "${safe}"`);
      console.log('created database', DB_NAME);
    } else {
      console.log('database', DB_NAME, 'already exists');
    }
  } finally {
    await admin.end().catch(() => {});
  }
}

async function main() {
  const alreadyInit = fs.existsSync(path.join(DATA_DIR, 'PG_VERSION'));
  console.log('data dir:', DATA_DIR, alreadyInit ? '(already initialised)' : '(first run, will init)');
  if (!alreadyInit) await pg.initialise();
  console.log('starting Postgres on 127.0.0.1:5432 …');
  await pg.start();
  // Give Postgres a moment to bind the port
  await sleep(700);
  await ensureDatabaseExists();
  console.log('READY on 127.0.0.1:5432');
  console.log('  user:', DB_USER, '/ password:', DB_PASS);
  console.log('  database:', DB_NAME);
  console.log('press Ctrl+C to stop');
  process.on('SIGINT', async () => { try { await pg.stop(); } catch (_) {} process.exit(0); });
  process.on('SIGTERM', async () => { try { await pg.stop(); } catch (_) {} process.exit(0); });
}

main().catch((err) => {
  console.error('FATAL', err && err.stack ? err.stack : err);
  process.exit(1);
});
