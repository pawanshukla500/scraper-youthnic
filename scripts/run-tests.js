'use strict';

/**
 * Test runner.
 *
 * - Boots one throwaway PostgreSQL database (migrations applied) and exposes it
 *   as DATABASE_URL unless the caller already provided one.
 * - Runs the legacy explicit list, then every scripts/unit/*.test.js (sorted).
 *   Each file is its own process and receives the same env.
 * - Exits non-zero on the first failure, printing which test failed.
 *
 *   npm test                       # everything
 *   node scripts/run-tests.js unit # only scripts/unit/*.test.js
 *   node scripts/run-tests.js foo  # only test files whose path includes "foo"
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');

const LEGACY_TESTS = [
  'scripts/test-mailersend.js',
  'scripts/test-myntra-parser.js',
  'scripts/test-admin-views.js',
  'scripts/test-recall-files.js',
  'scripts/test-recall-otp-handoff.js',
  'scripts/test-ratecard-upsert.js',
  'scripts/test-scheduler-persist.js',
  'scripts/test-otp-relay.js',
  'scripts/test-desktop-ui-wiring.js',
  'scripts/test-login-sequencing.js',
];

function discoverUnitTests() {
  const dir = path.join(__dirname, 'unit');
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.test.js'))
    .sort()
    .map((f) => `scripts/unit/${f}`);
}

async function main() {
  const filter = process.argv[2] || '';
  let tests = [...LEGACY_TESTS, ...discoverUnitTests()];
  if (filter === 'unit') tests = discoverUnitTests();
  else if (filter) tests = tests.filter((t) => t.includes(filter));

  const env = { ...process.env };
  let dropDb = null;
  if (!env.DATABASE_URL) {
    const { createTestDatabase } = require('./lib/test-db');
    const db = await createTestDatabase('suite');
    env.DATABASE_URL = db.url;
    env.TEST_DATABASE_URL = db.url;
    dropDb = db.drop;
    console.log(`[tests] using throwaway database ${db.dbName}`);
  }
  env.DESKTOP_NO_AUTOSTART = env.DESKTOP_NO_AUTOSTART || '1';
  env.SESSION_SECRET = env.SESSION_SECRET || 'test-session-secret-0123456789abcdef0123456789';
  env.NODE_ENV = env.NODE_ENV || 'test';

  let failed = null;
  const started = Date.now();
  for (const test of tests) {
    const t0 = Date.now();
    console.log(`\n=== ${test}`);
    const result = spawnSync(process.execPath, [path.join(ROOT, test)], {
      stdio: 'inherit',
      cwd: ROOT,
      env,
    });
    if (result.status !== 0) {
      failed = { test, status: result.status || 1 };
      console.error(`\n[tests] FAILED: ${test} (exit ${failed.status}) after ${Date.now() - t0}ms`);
      break;
    }
    console.log(`--- ok ${test} (${Date.now() - t0}ms)`);
  }

  if (dropDb) {
    try { await dropDb(); } catch (_) {}
  }
  if (failed) process.exit(failed.status);
  console.log(`\n[tests] ${tests.length} test file(s) passed in ${Date.now() - started}ms`);
}

main().catch((err) => {
  console.error('[tests] runner error:', err.message);
  process.exit(1);
});
