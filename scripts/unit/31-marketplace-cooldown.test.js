'use strict';

/**
 * Regression: once an automatic-login cool-down has expired, the NEXT failure must escalate the back-off
 * (1h -> 4h -> 12h) instead of being swallowed because an old next_attempt_at is still stored.
 * Real headless Chrome against the fake marketplace; throwaway DB; nothing leaves loopback.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const DESKTOP = path.join(ROOT, 'desktop-worker', 'src');

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-cooldown-'));
  process.env.WORKER_DATA_DIR = tmpRoot;
  process.env.LOG_LEVEL = process.env.LOG_LEVEL || 'fatal';
  const { createTestDatabase } = require('../lib/test-db');
  const created = await createTestDatabase('mp_cooldown31');
  process.env.DATABASE_URL = created.url;
  const { startFakeMarketplace } = require('../lib/fake-marketplace');
  const fake = await startFakeMarketplace();
  process.env.MARKETPLACE_FAKE_BASE_URL = fake.url;

  try {
    const browserService = require(path.join(DESKTOP, 'scraper', 'browser-service'));
    if (!browserService.resolveBrowserPath()) {
      console.log('31-marketplace-cooldown: SKIPPED (no Chrome/Edge available)');
      return;
    }
    const auth = require(path.join(DESKTOP, 'auth', 'marketplace-auth'));
    const db = require(path.join(DESKTOP, 'db', 'db-client'));
    await auth.clearSession('fake').catch(() => {});

    const bad = { email: fake.username, password: 'definitely-wrong' };
    const attempt = () => auth.ensureSession({ marketplace: 'fake', headless: true, allowManual: false, credentials: bad, notify: () => {} });

    const first = await attempt();
    assert.strictEqual(first.ok, false);
    let st = await auth.getSessionStatus('fake');
    assert.strictEqual(st.failCount, 1);
    const wait1 = new Date(st.nextAttemptAt).getTime() - Date.now();
    assert.ok(wait1 > 59 * 60e3 && wait1 <= 60 * 60e3 + 5e3, `first back-off ~1h, got ${wait1}`);

    // The cool-down passes (time travel in the database) and the password is still wrong.
    await db.query(`UPDATE marketplace_sessions SET next_attempt_at = now() - interval '1 minute' WHERE marketplace = 'fake'`);
    const second = await attempt();
    assert.strictEqual(second.ok, false);
    st = await auth.getSessionStatus('fake');
    assert.strictEqual(st.failCount, 2, 'second failure is counted');
    const wait2 = new Date(st.nextAttemptAt).getTime() - Date.now();
    assert.ok(wait2 > 3.9 * 3600e3 && wait2 <= 4 * 3600e3 + 5e3, `second back-off ~4h, got ${wait2}`);

    await db.query(`UPDATE marketplace_sessions SET next_attempt_at = now() - interval '1 minute' WHERE marketplace = 'fake'`);
    await attempt();
    await db.query(`UPDATE marketplace_sessions SET next_attempt_at = now() - interval '1 minute' WHERE marketplace = 'fake'`);
    await attempt();
    st = await auth.getSessionStatus('fake');
    assert.strictEqual(st.failCount, 4);
    const wait4 = new Date(st.nextAttemptAt).getTime() - Date.now();
    assert.ok(wait4 > 11.9 * 3600e3 && wait4 <= 12 * 3600e3 + 5e3, `back-off is capped at 12h, got ${wait4}`);

    await auth.clearSession('fake').catch(() => {});
    await db.pool.end().catch(() => {});
    console.log('31-marketplace-cooldown: OK');
  } finally {
    await fake.close().catch(() => {});
    await created.drop().catch(() => {});
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error('31-marketplace-cooldown failed:', err && err.stack ? err.stack : err);
    process.exit(1);
  }
);
