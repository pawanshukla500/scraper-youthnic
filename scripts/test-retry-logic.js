const assert = require('assert');

// Test the core decision logic
function evaluateRetry({ activeJob, successJob, failedJobs, maxRetries = 12, retryIntervalMs = 3600000, nowIstHour = 10, scheduledHour = 6 }) {
  if (activeJob) {
    return { shouldRetry: false, reason: 'job_currently_running', activeJobId: activeJob.id };
  }
  if (successJob) {
    return { shouldRetry: false, reason: 'completed_today', jobId: successJob.id };
  }
  const failureCount = failedJobs.length;
  if (failureCount >= maxRetries) {
    return { shouldRetry: false, reason: 'max_retries_exceeded', failureCount, maxRetries };
  }
  const lastFailed = failedJobs[0];
  if (lastFailed && lastFailed.finished_at) {
    const elapsedMs = Date.now() - new Date(lastFailed.finished_at).getTime();
    if (elapsedMs < retryIntervalMs) {
      const remainingMs = retryIntervalMs - elapsedMs;
      return {
        shouldRetry: false,
        reason: 'waiting_retry_interval',
        remainingMinutes: Math.ceil(remainingMs / 60000),
        failureCount
      };
    }
    return {
      shouldRetry: true,
      reason: 'retry_interval_elapsed',
      attemptNumber: failureCount + 1,
      failureCount
    };
  }
  if (failedJobs.length === 0 && nowIstHour >= scheduledHour) {
    return { shouldRetry: true, reason: 'scheduled_time_missed', attemptNumber: 1 };
  }
  return { shouldRetry: false, reason: 'awaiting_scheduled_time' };
}

// Case 1: Job already succeeded today
const r1 = evaluateRetry({ successJob: { id: 9, status: 'success' }, failedJobs: [] });
assert.strictEqual(r1.shouldRetry, false);
assert.strictEqual(r1.reason, 'completed_today');
console.log('✓ Case 1 passed: Succeeded today returns shouldRetry: false');

// Case 2: Job currently running
const r2 = evaluateRetry({ activeJob: { id: 10, status: 'running' }, successJob: null, failedJobs: [] });
assert.strictEqual(r2.shouldRetry, false);
assert.strictEqual(r2.reason, 'job_currently_running');
console.log('✓ Case 2 passed: Active job running returns shouldRetry: false');

// Case 3: Job failed 15 minutes ago (still in 1-hour wait window)
const fifteenMinsAgo = new Date(Date.now() - 15 * 60 * 1000).toISOString();
const r3 = evaluateRetry({ successJob: null, failedJobs: [{ finished_at: fifteenMinsAgo, status: 'failed' }] });
assert.strictEqual(r3.shouldRetry, false);
assert.strictEqual(r3.reason, 'waiting_retry_interval');
assert.strictEqual(r3.remainingMinutes, 45);
console.log('✓ Case 3 passed: Failed 15m ago waits remaining ~45m');

// Case 4: Job failed 65 minutes ago (1 hour passed -> RETRY!)
const sixtyFiveMinsAgo = new Date(Date.now() - 65 * 60 * 1000).toISOString();
const r4 = evaluateRetry({ successJob: null, failedJobs: [{ finished_at: sixtyFiveMinsAgo, status: 'failed' }] });
assert.strictEqual(r4.shouldRetry, true);
assert.strictEqual(r4.reason, 'retry_interval_elapsed');
assert.strictEqual(r4.attemptNumber, 2);
console.log('✓ Case 4 passed: Failed 65m ago triggers retry (attempt 2)');

// Case 5: No job ran today and hour is 10 AM (missed 6 AM schedule)
const r5 = evaluateRetry({ successJob: null, failedJobs: [], nowIstHour: 10, scheduledHour: 6 });
assert.strictEqual(r5.shouldRetry, true);
assert.strictEqual(r5.reason, 'scheduled_time_missed');
console.log('✓ Case 5 passed: Missed scheduled time triggers recovery run');

// Case 6: Max retries exceeded
const r6 = evaluateRetry({ successJob: null, failedJobs: Array(12).fill({ finished_at: sixtyFiveMinsAgo, status: 'failed' }), maxRetries: 12 });
assert.strictEqual(r6.shouldRetry, false);
assert.strictEqual(r6.reason, 'max_retries_exceeded');
console.log('✓ Case 6 passed: Max retries cap respected');

console.log('ALL RETRY UNIT TESTS PASSED SUCCESSFULLY!');
