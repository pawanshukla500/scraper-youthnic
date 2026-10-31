'use strict';

/**
 * Cross-process OTP relay test.
 * Proves a code submitted from the web dashboard (recall_otp_relay row)
 * reaches a desktop-claimed run: claimRelayedOtp delivers it to the same
 * in-process otp-bus the runner blocks on, and marks the row consumed.
 * Uses a fake job id; the row is removed afterwards.
 */

const assert = require('assert');
const path = require('path');

const JOB_ID = 424242;

async function main() {
  require('dotenv').config();
  const db = require('../src/db/offerDb');
  await db.ensureSchema();

  const rootSrc = path.resolve(__dirname, '..', 'src');
  const otpBus = require(path.join(rootSrc, 'utils', 'otp-bus'));
  const recallWorker = require('../desktop-worker/src/scraper/recall-worker');

  await db.query('DELETE FROM recall_otp_relay WHERE job_id = $1', [JOB_ID]);
  await db.query('INSERT INTO recall_otp_relay (job_id, code) VALUES ($1, $2)', [JOB_ID, ' 987654 ']);

  recallWorker.isRunning = true;
  recallWorker.currentJobId = JOB_ID;
  try {
    const pending = otpBus.waitForOtp(`recall:${JOB_ID}`, 5000).then((code) => code);
    const handled = await recallWorker.claimRelayedOtp();
    assert.strictEqual(handled, 1, 'expected exactly one relayed code claimed');
    assert.strictEqual(await pending, '987654', 'code must arrive trimmed');

    const again = await recallWorker.claimRelayedOtp();
    assert.strictEqual(again, 0, 'consumed rows must not be re-delivered');

    // Rows for jobs not running here are left alone.
    await db.query('INSERT INTO recall_otp_relay (job_id, code) VALUES ($1, $2)', [JOB_ID + 1, '000000']);
    const skipped = await recallWorker.claimRelayedOtp();
    assert.strictEqual(skipped, 0, 'foreign job rows must not be claimed');
  } finally {
    recallWorker.isRunning = false;
    recallWorker.currentJobId = null;
    await db.query('DELETE FROM recall_otp_relay WHERE job_id IN ($1, $2)', [JOB_ID, JOB_ID + 1]);
  }

  const left = await db.query('SELECT COUNT(*)::int AS n FROM recall_otp_relay WHERE job_id IN ($1, $2)', [JOB_ID, JOB_ID + 1]);
  assert.strictEqual(left.rows[0].n, 0, 'relay rows cleaned up');

  console.log('OTP relay: OK');
}

main().catch((err) => {
  console.error(`OTP relay: FAIL - ${err.message}`);
  process.exit(1);
});
