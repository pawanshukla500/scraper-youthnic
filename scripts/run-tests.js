'use strict';

const { spawnSync } = require('child_process');
const path = require('path');

const tests = [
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

for (const test of tests) {
  const result = spawnSync(process.execPath, [path.join(__dirname, '..', test)], {
    stdio: 'inherit',
    cwd: path.join(__dirname, '..'),
    env: process.env,
  });
  if (result.status !== 0) {
    process.exit(result.status || 1);
  }
}
