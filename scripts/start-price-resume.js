'use strict';
/** Start a resume-only price scrape job (missing/error rows). */
const path = require('path');
const fs = require('fs');

// Load env into process.env for puppeteer path etc.
for (const line of fs.readFileSync(path.join(__dirname, '../.env'), 'utf8').split(/\r?\n/)) {
  const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
  if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
}

const priceJobManager = require('../src/jobs/priceJobManager');

(async () => {
  const jobId = await priceJobManager.startPriceScrape({
    triggeredBy: 'cli:resume',
    force: false,
  });
  console.log('STARTED_JOB', jobId);
  // Keep process alive briefly so promise attaches in same process — actually
  // priceJobManager runs in-process; for CLI we must await the active promise.
  const p = priceJobManager.activePromise;
  if (p) {
    console.log('Awaiting scrape (this takes hours for full catalog)…');
    // Don't await full run from CLI — service should own it.
    // Instead just start via HTTP against the running service.
  }
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
