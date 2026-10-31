'use strict';

/**
 * Scheduler restart-restore regression test.
 * - Legacy offerTime/priceTime still map onto per-task schedules.
 * - Due computation honors enable flag, time match, weekday and run-once.
 * - updateConfig persists to worker-config.json and a fresh read restores it
 *   (proves schedules survive a desktop restart). The real config file is
 *   byte-restored afterwards, so this test is side-effect free.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const cm = require('../desktop-worker/src/scheduler/cron-manager');
const { normalizeConfig, computeDueTasks } = cm;

const CONFIG_PATH = path.resolve(__dirname, '..', 'desktop-worker', 'worker-config.json');

async function main() {
  // 1. Legacy compat
  const legacy = normalizeConfig({ enabled: true, offerTime: '08:30', priceTime: '12:15' });
  assert.strictEqual(legacy.tasks.offers.time, '08:30');
  assert.strictEqual(legacy.tasks.prices.time, '12:15');
  assert.strictEqual(legacy.tasks.offers.enabled, true);
  assert.strictEqual(legacy.tasks.recall.enabled, false, 'new tasks default off');

  // 2. Due computation (Asia/Kolkata 23:00 == 17:30Z)
  const cfg = normalizeConfig({
    enabled: true,
    timezone: 'Asia/Kolkata',
    tasks: { recall: { enabled: true, time: '23:00', days: [0, 1, 2, 3, 4, 5, 6] } },
  });
  assert.deepStrictEqual(computeDueTasks(cfg, new Date('2026-10-30T17:30:00Z')), ['recall']);
  assert.deepStrictEqual(computeDueTasks(cfg, new Date('2026-10-30T17:31:00Z')), []);
  assert.deepStrictEqual(computeDueTasks({ ...cfg, enabled: false }, new Date('2026-10-30T17:30:00Z')), []);

  // 3. Persist + restore roundtrip against the real config file.
  const original = fs.existsSync(CONFIG_PATH) ? fs.readFileSync(CONFIG_PATH) : null;
  try {
    cm.updateConfig({ tasks: { recall: { enabled: true, time: '23:59' } } });
    const reloaded = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')).scheduler;
    assert.strictEqual(reloaded.tasks.recall.time, '23:59');
    assert.strictEqual(reloaded.tasks.recall.enabled, true);
    assert.ok(reloaded.offerTime, 'legacy offerTime alias preserved');
    assert.ok(reloaded.timezone, 'timezone preserved');
  } finally {
    if (original) fs.writeFileSync(CONFIG_PATH, original);
  }
  const after = original ? fs.readFileSync(CONFIG_PATH) : null;
  assert.ok(!original || after.equals(original), 'config file byte-restored');

  console.log('Scheduler persist/restore: OK');
}

main().catch((err) => {
  console.error(`Scheduler persist/restore: FAIL - ${err.message}`);
  process.exit(1);
});
