'use strict';

/**
 * Regression test: desktop recall OTP handoff.
 *
 * The Seller Hub login inside a desktop-claimed recall run blocks on
 * otpBus.waitForOtp(`recall:${jobId}`). The desktop UI submits the code via
 * POST /api/recalls/otp -> recallWorker.submitOtp, which must resolve the
 * SAME otp-bus module instance the runner waits on. This test proves that
 * wiring without launching a browser.
 */

const path = require('path');

process.env.DESKTOP_NO_AUTOSTART = '1';

(async () => {
  const rootSrc = path.resolve(__dirname, '..', 'src');
  const otpBus = require(path.join(rootSrc, 'utils', 'otp-bus'));
  const recallWorker = require('../desktop-worker/src/scraper/recall-worker');

  // Simulate an active recall job awaiting OTP.
  recallWorker.isRunning = true;
  recallWorker.currentJobId = 4242;

  const pending = otpBus.waitForOtp('recall:4242', 5000).then((code) => `RECEIVED:${code}`);
  const res = recallWorker.submitOtp(4242, ' 654321 ');
  if (!res || res.jobId !== 4242) {
    throw new Error('submitOtp did not acknowledge job #4242');
  }
  const outcome = await pending;
  if (outcome !== 'RECEIVED:654321') {
    throw new Error(`OTP handoff mismatch: ${outcome}`);
  }

  // Validation paths must reject cleanly.
  for (const bad of [{ jobId: 4242 }, { code: '123' }, { jobId: 'abc', code: '123' }]) {
    let threw = false;
    try {
      recallWorker.submitOtp(bad.jobId, bad.code);
    } catch (_) {
      threw = true;
    }
    if (!threw) throw new Error(`submitOtp accepted invalid input: ${JSON.stringify(bad)}`);
  }

  // Must refuse when no matching active job.
  recallWorker.currentJobId = 7777;
  let refused = false;
  try {
    recallWorker.submitOtp(4242, '123456');
  } catch (_) {
    refused = true;
  }
  if (!refused) throw new Error('submitOtp accepted a code for a non-active job');

  recallWorker.isRunning = false;
  recallWorker.currentJobId = null;

  console.log('Recall OTP handoff: OK');
})().catch((err) => {
  console.error(`Recall OTP handoff: FAIL - ${err.message}`);
  process.exit(1);
});
