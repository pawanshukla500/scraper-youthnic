'use strict';

/**
 * Desktop worker database wiring (auto-discovered by scripts/run-tests.js):
 *  1. an unreachable or misconfigured database returns an actionable hint
 *  2. a worker-config.json without databaseUrl still resolves to a database
 *  3. a scheduled run whose worker fails is recorded as failed, not success
 */

const assert = require('assert');
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const CONFIG_PATH = path.join(ROOT, 'desktop-worker', 'worker-config.json');
const DB_CLIENT = path.join(ROOT, 'desktop-worker', 'src', 'db', 'db-client.js');
const CRON_MANAGER = path.join(ROOT, 'desktop-worker', 'src', 'scheduler', 'cron-manager.js');
const REFUSED_URL = 'postgresql://postgres:postgres@127.0.0.1:1/flipkart';

async function main() {
  let dropTestDb = null;
  if (!process.env.DATABASE_URL) {
    const { createTestDatabase } = require('../lib/test-db');
    const created = await createTestDatabase('desktop_db_config');
    process.env.DATABASE_URL = created.url;
    dropTestDb = created.drop;
  }
  const goodUrl = process.env.DATABASE_URL;
  const db = require(DB_CLIENT);
  const cron = require(CRON_MANAGER);
  db.updateDatabaseUrl(goodUrl);
  const configBefore = fs.existsSync(CONFIG_PATH) ? fs.readFileSync(CONFIG_PATH) : null;

  try {
    const refused = await db.testConnection(REFUSED_URL);
    assert.strictEqual(refused.ok, false);
    assert.match(refused.hint, /Nothing is accepting PostgreSQL connections at 127\.0\.0\.1:1/);

    const missing = new URL(goodUrl);
    missing.pathname = '/desktop_db_config_missing';
    const missingRes = await db.testConnection(missing.toString());
    assert.match(missingRes.hint, /does not exist/);
    console.log('ok: connection failures carry an actionable hint');

    fs.writeFileSync(CONFIG_PATH, JSON.stringify({ version: '1.0.0', port: 48291, scheduler: { enabled: true } }));
    const resolved = execFileSync(process.execPath, ['-e', `console.log(require(${JSON.stringify(DB_CLIENT)}).getDatabaseUrl())`], {
      env: { ...process.env, DATABASE_URL: goodUrl },
      encoding: 'utf8',
    }).trim();
    assert.strictEqual(resolved, goodUrl);
    console.log('ok: a config file without databaseUrl falls back to DATABASE_URL');

    fs.rmSync(CONFIG_PATH, { force: true });
    cron.persist();
    const written = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    assert.ok(written.version && written.port && written.scheduler, 'persist writes a complete scheduler config');
    console.log('ok: scheduler persist writes a complete config when none exists');

    db.updateDatabaseUrl(REFUSED_URL);
    await assert.rejects(cron.runTaskManually('prices', 'desktop-db-config-test'), /ECONNREFUSED/);
    assert.match(cron.getStatus().tasks.prices.lastResult, /^failed: .*ECONNREFUSED/);
    console.log('ok: a failed scheduled run is recorded as failed');
  } finally {
    db.updateDatabaseUrl(goodUrl);
    if (configBefore) fs.writeFileSync(CONFIG_PATH, configBefore);
    else fs.rmSync(CONFIG_PATH, { force: true });
    if (dropTestDb) await dropTestDb();
  }
  console.log('desktop DB config checks passed');
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error('desktop DB config test failed:', err && err.message ? err.message : err);
    process.exit(1);
  }
);
