'use strict';
require('dotenv').config();
const { spawn } = require('child_process');
const assert = require('assert');
const path = require('path');

const WEB_PORT = 8080;
const WORKER_PORT = 48291;
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'returnorders@vbexports.co.in';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'Xchange4SCAPER$';

let webProcess = null;
let workerProcess = null;
let webCookie = null;
let testPassed = 0;
let testFailed = 0;

function logTest(name, ok, detail = '') {
  if (ok) {
    console.log(`  ✓ PASS: ${name} ${detail ? '(' + detail + ')' : ''}`);
    testPassed++;
  } else {
    console.error(`  ✗ FAIL: ${name} ${detail ? '- ' + detail : ''}`);
    testFailed++;
  }
}

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForServer(url, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (res.ok) return true;
    } catch (_) {}
    await sleep(400);
  }
  return false;
}

async function startServers() {
  console.log('[*] Spawning local Web Dashboard and Desktop Worker servers...');
  
  // 1. Web Dashboard
  webProcess = spawn('node', ['src/index.js'], {
    cwd: path.resolve(__dirname, '..'),
    env: { ...process.env, PORT: String(WEB_PORT), NODE_ENV: 'production' },
    stdio: 'ignore'
  });

  // 2. Desktop Worker
  workerProcess = spawn('node', ['desktop-worker/src/server.js'], {
    cwd: path.resolve(__dirname, '..'),
    env: { ...process.env, PORT: String(WORKER_PORT) },
    stdio: 'ignore'
  });

  const webReady = await waitForServer(`http://localhost:${WEB_PORT}/healthz`);
  assert(webReady, 'Web Dashboard failed to initialize on port ' + WEB_PORT);
  console.log(`  [+] Web Dashboard live on http://localhost:${WEB_PORT}`);

  const workerReady = await waitForServer(`http://127.0.0.1:${WORKER_PORT}/api/status`);
  assert(workerReady, 'Desktop Worker failed to initialize on port ' + WORKER_PORT);
  console.log(`  [+] Desktop Worker live on http://127.0.0.1:${WORKER_PORT}`);
}

async function authenticateWeb() {
  console.log('\n[*] Authenticating with Web Dashboard as admin...');
  const res = await fetch(`http://localhost:${WEB_PORT}/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `email=${encodeURIComponent(ADMIN_EMAIL)}&password=${encodeURIComponent(ADMIN_PASSWORD)}`,
    redirect: 'manual'
  });

  const setCookie = res.headers.get('set-cookie');
  if (setCookie) {
    webCookie = setCookie.split(';')[0];
    logTest('Web Dashboard Login (/login)', true, 'Cookie obtained');
  } else {
    logTest('Web Dashboard Login (/login)', false, `Status ${res.status}`);
  }
}

async function authenticateWorker() {
  console.log('\n[*] Authenticating with Desktop Worker API...');
  const res = await fetch(`http://127.0.0.1:${WORKER_PORT}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD })
  });

  const data = await res.json();
  const ok = res.status === 200 && data.success === true;
  logTest('Desktop Worker Login (/api/auth/login)', ok, data.user ? `${data.user.email} (${data.user.role})` : data.error);
}

async function testDesktopWorkerDirectApis() {
  console.log('\n[*] Testing Desktop Worker Direct Management & Scraper Control APIs...');

  // 1. Status
  try {
    const res = await fetch(`http://127.0.0.1:${WORKER_PORT}/api/status`);
    const data = await res.json();
    logTest('Desktop Worker GET /api/status', res.status === 200 && data.db?.ok, `DB Latency: ${data.db?.latencyMs}ms`);
  } catch (e) {
    logTest('Desktop Worker GET /api/status', false, e.message);
  }

  // 2. Stats
  try {
    const res = await fetch(`http://127.0.0.1:${WORKER_PORT}/api/stats`);
    const data = await res.json();
    logTest('Desktop Worker GET /api/stats', res.status === 200, `Offers: ${data.totalOffers}, Unique Listings: ${data.totalUniqueListings}`);
  } catch (e) {
    logTest('Desktop Worker GET /api/stats', false, e.message);
  }

  // 3. Staging Status
  try {
    const res = await fetch(`http://127.0.0.1:${WORKER_PORT}/api/staging/status`);
    const data = await res.json();
    logTest('Desktop Worker GET /api/staging/status', res.status === 200, `Pending files: ${data.totalPending}`);
  } catch (e) {
    logTest('Desktop Worker GET /api/staging/status', false, e.message);
  }

  // 4. Seller Login Status
  try {
    const res = await fetch(`http://127.0.0.1:${WORKER_PORT}/api/login/status`);
    const data = await res.json();
    logTest('Desktop Worker GET /api/login/status', res.status === 200, `Session: ${data.isLoggedIn ? 'Active' : 'Unauthenticated'}`);
  } catch (e) {
    logTest('Desktop Worker GET /api/login/status', false, e.message);
  }

  // 5. Offers Scraper Control (Start & Stop)
  try {
    const startRes = await fetch(`http://127.0.0.1:${WORKER_PORT}/api/offers/start`, { method: 'POST' });
    const startData = await startRes.json();
    logTest('Desktop Worker POST /api/offers/start', startRes.ok && startData.success, startData.message || startData.error);
    await sleep(400);
    const stopRes = await fetch(`http://127.0.0.1:${WORKER_PORT}/api/offers/stop`, { method: 'POST' });
    const stopData = await stopRes.json();
    logTest('Desktop Worker POST /api/offers/stop', stopRes.ok && stopData.success, stopData.message || stopData.error);
  } catch (e) {
    logTest('Desktop Worker Offers Start/Stop', false, e.message);
  }

  // 6. Prices Scraper Control (Start & Stop)
  try {
    const startRes = await fetch(`http://127.0.0.1:${WORKER_PORT}/api/prices/start`, { method: 'POST' });
    const startData = await startRes.json();
    logTest('Desktop Worker POST /api/prices/start', startRes.ok && startData.success, startData.message || startData.error);
    await sleep(400);
    const stopRes = await fetch(`http://127.0.0.1:${WORKER_PORT}/api/prices/stop`, { method: 'POST' });
    const stopData = await stopRes.json();
    logTest('Desktop Worker POST /api/prices/stop', stopRes.ok && stopData.success, stopData.message || stopData.error);
  } catch (e) {
    logTest('Desktop Worker Prices Start/Stop', false, e.message);
  }

  // 7. Recall Scraper Control (Start & Stop)
  try {
    const startRes = await fetch(`http://127.0.0.1:${WORKER_PORT}/api/recalls/start`, { method: 'POST' });
    const startData = await startRes.json();
    logTest('Desktop Worker POST /api/recalls/start', startRes.ok && startData.success, startData.message);
    await sleep(400);
    const stopRes = await fetch(`http://127.0.0.1:${WORKER_PORT}/api/recalls/stop`, { method: 'POST' });
    const stopData = await stopRes.json();
    logTest('Desktop Worker POST /api/recalls/stop', stopRes.ok && stopData.success, stopData.message);
  } catch (e) {
    logTest('Desktop Worker Recalls Start/Stop', false, e.message);
  }

  // 8. Active Listings Control (Start & Stop)
  try {
    const startRes = await fetch(`http://127.0.0.1:${WORKER_PORT}/api/active-listings/start`, { method: 'POST' });
    const startData = await startRes.json();
    logTest('Desktop Worker POST /api/active-listings/start', startRes.ok && startData.success, startData.message);
    await sleep(400);
    const stopRes = await fetch(`http://127.0.0.1:${WORKER_PORT}/api/active-listings/stop`, { method: 'POST' });
    const stopData = await stopRes.json();
    logTest('Desktop Worker POST /api/active-listings/stop', stopRes.ok && stopData.success, stopData.message);
  } catch (e) {
    logTest('Desktop Worker Active Listings Start/Stop', false, e.message);
  }

  // 9. Amazon Scraper Control (Start & Stop)
  try {
    const startRes = await fetch(`http://127.0.0.1:${WORKER_PORT}/api/amazon/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ asins: ['B08N5WRWNW'], mode: 'fast' })
    });
    const startData = await startRes.json();
    logTest('Desktop Worker POST /api/amazon/start', startRes.ok && startData.success, startData.message);
    await sleep(400);
    const stopRes = await fetch(`http://127.0.0.1:${WORKER_PORT}/api/amazon/stop`, { method: 'POST' });
    const stopData = await stopRes.json();
    logTest('Desktop Worker POST /api/amazon/stop', stopRes.ok && stopData.success, stopData.message);
  } catch (e) {
    logTest('Desktop Worker Amazon Start/Stop', false, e.message);
  }

  // 10. Myntra Scraper Control (Start & Stop)
  try {
    const startRes = await fetch(`http://127.0.0.1:${WORKER_PORT}/api/myntra/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ maxPages: 1, maxProducts: 5 })
    });
    const startData = await startRes.json();
    logTest('Desktop Worker POST /api/myntra/start', startRes.ok && startData.success, startData.message);
    await sleep(400);
    const stopRes = await fetch(`http://127.0.0.1:${WORKER_PORT}/api/myntra/stop`, { method: 'POST' });
    const stopData = await stopRes.json();
    logTest('Desktop Worker POST /api/myntra/stop', stopRes.ok && stopData.success, stopData.message);
  } catch (e) {
    logTest('Desktop Worker Myntra Start/Stop', false, e.message);
  }

  // 11. Reviews Scraper Control (Start & Stop)
  try {
    const startRes = await fetch(`http://127.0.0.1:${WORKER_PORT}/api/reviews/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ marketplace: 'flipkart', identifiers: ['TSHGR7YHYZHVZXUZ'], maxPages: 1 })
    });
    const startData = await startRes.json();
    logTest('Desktop Worker POST /api/reviews/start', startRes.ok && startData.success, startData.message);
    await sleep(400);
    const stopRes = await fetch(`http://127.0.0.1:${WORKER_PORT}/api/reviews/stop`, { method: 'POST' });
    const stopData = await stopRes.json();
    logTest('Desktop Worker POST /api/reviews/stop', stopRes.ok && stopData.success, stopData.message);
  } catch (e) {
    logTest('Desktop Worker Reviews Start/Stop', false, e.message);
  }
}

async function waitForJobClaim(db, table, jobId, maxWaitMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    const row = await db.query(`SELECT status FROM ${table} WHERE id = $1`, [jobId]);
    const status = row.rows[0]?.status;
    if (status === 'running' || status === 'completed' || status === 'success' || status === 'cancelled') {
      return { claimed: true, status };
    }
    await sleep(350);
  }
  const finalRow = await db.query(`SELECT status FROM ${table} WHERE id = $1`, [jobId]);
  return { claimed: false, status: finalRow.rows[0]?.status || 'unknown' };
}

async function testWebToDesktopEndToEndTriggers() {
  console.log('\n[*] Testing Web Dashboard -> Desktop Worker End-to-End Triggers (One by One)...');
  const db = require('../desktop-worker/src/db/db-client');

  const headers = {
    'Content-Type': 'application/json',
    'Cookie': webCookie || ''
  };

  // 1. Flipkart Offers Trigger
  try {
    const res = await fetch(`http://localhost:${WEB_PORT}/api/scrape`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ triggeredBy: 'test-suite' })
    });
    const data = await res.json();
    const ok = res.status === 202 && data.ok === true && data.jobId;
    logTest('Web API: Trigger Flipkart Offers (/api/scrape)', ok, `Job #${data.jobId}`);

    if (data.jobId) {
      const { claimed, status } = await waitForJobClaim(db, 'scrape_jobs', data.jobId);
      logTest('Desktop Worker: Auto-claimed Flipkart Offer Job', claimed, `Status: ${status}`);
      await fetch(`http://127.0.0.1:${WORKER_PORT}/api/offers/stop`, { method: 'POST' }).catch(() => {});
      await db.query(`UPDATE scrape_jobs SET status = 'cancelled' WHERE id = $1`, [data.jobId]);
    }
  } catch (e) {
    logTest('Web API: Trigger Flipkart Offers', false, e.message);
  }

  // 2. Flipkart Price Scrape Trigger
  try {
    const res = await fetch(`http://localhost:${WEB_PORT}/api/price-scrape`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ triggeredBy: 'test-suite' })
    });
    const data = await res.json();
    const ok = res.status === 202 && data.ok === true && data.jobId;
    logTest('Web API: Trigger Price Scrape (/api/price-scrape)', ok, `Job #${data.jobId}`);

    if (data.jobId) {
      const { claimed, status } = await waitForJobClaim(db, 'price_scrape_jobs', data.jobId);
      logTest('Desktop Worker: Auto-claimed Price Scrape Job', claimed, `Status: ${status}`);
      await fetch(`http://127.0.0.1:${WORKER_PORT}/api/prices/stop`, { method: 'POST' }).catch(() => {});
      await db.query(`UPDATE price_scrape_jobs SET status = 'cancelled' WHERE id = $1`, [data.jobId]);
    }
  } catch (e) {
    logTest('Web API: Trigger Price Scrape', false, e.message);
  }

  // 3. FBF Recall Scrape Trigger
  try {
    const res = await fetch(`http://localhost:${WEB_PORT}/api/recall-scrape`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ triggeredBy: 'test-suite' })
    });
    const data = await res.json();
    const ok = res.status === 202 && data.ok === true && data.jobId;
    logTest('Web API: Trigger FBF Recall Scrape (/api/recall-scrape)', ok, `Job #${data.jobId}`);

    if (data.jobId) {
      const { claimed, status } = await waitForJobClaim(db, 'recall_scrape_jobs', data.jobId);
      logTest('Desktop Worker: Auto-claimed FBF Recall Job', claimed, `Status: ${status}`);
      await fetch(`http://127.0.0.1:${WORKER_PORT}/api/recalls/stop`, { method: 'POST' }).catch(() => {});
      await db.query(`UPDATE recall_scrape_jobs SET status = 'cancelled' WHERE id = $1`, [data.jobId]);
    }
  } catch (e) {
    logTest('Web API: Trigger FBF Recall Scrape', false, e.message);
  }

  // 4. Flipkart Active Listings Scrape Trigger
  try {
    const res = await fetch(`http://localhost:${WEB_PORT}/api/listings-active/start`, {
      method: 'POST',
      headers,
      body: JSON.stringify({})
    });
    const data = await res.json();
    const ok = (res.status === 200 || res.status === 202) && data.ok === true && data.jobId;
    logTest('Web API: Trigger Active Listings Scrape (/api/listings-active/start)', ok, `Job #${data.jobId}`);

    if (data.jobId) {
      const { claimed, status } = await waitForJobClaim(db, 'active_listing_jobs', data.jobId);
      logTest('Desktop Worker: Auto-claimed Active Listings Job', claimed, `Status: ${status}`);
      await fetch(`http://127.0.0.1:${WORKER_PORT}/api/active-listings/stop`, { method: 'POST' }).catch(() => {});
      await db.query(`UPDATE active_listing_jobs SET status = 'cancelled' WHERE id = $1`, [data.jobId]);
    }
  } catch (e) {
    logTest('Web API: Trigger Active Listings Scrape', false, e.message);
  }

  // 5. Amazon ASIN Scraper Trigger
  try {
    const res = await fetch(`http://localhost:${WEB_PORT}/api/amazon/asin-scraper/start`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        asins: ['B08N5WRWNW'],
        mode: 'fast',
        workers: 1
      })
    });
    const data = await res.json();
    const ok = (res.status === 200 || res.status === 202) && data.ok === true && data.jobId;
    logTest('Web API: Trigger Amazon ASIN Scrape (/api/amazon/asin-scraper/start)', ok, `Job #${data.jobId}`);

    if (data.jobId) {
      const { claimed, status } = await waitForJobClaim(db, 'amazon_asin_scrape_jobs', data.jobId);
      logTest('Desktop Worker: Auto-claimed Amazon ASIN Job', claimed, `Status: ${status}`);
      await fetch(`http://127.0.0.1:${WORKER_PORT}/api/amazon/stop`, { method: 'POST' }).catch(() => {});
      await db.query(`UPDATE amazon_asin_scrape_jobs SET status = 'cancelled' WHERE id = $1`, [data.jobId]);
    }
  } catch (e) {
    logTest('Web API: Trigger Amazon ASIN Scrape', false, e.message);
  }

  // 6. Myntra Scraper Trigger
  try {
    const res = await fetch(`http://localhost:${WEB_PORT}/api/myntra/scrape`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        categoryIds: ['kurta-set'],
        maxPages: 1,
        maxProducts: 5,
        force: true
      })
    });
    const data = await res.json();
    const ok = (res.status === 200 || res.status === 202) && Boolean(data.jobId);
    logTest('Web API: Trigger Myntra Scrape (/api/myntra/scrape)', ok, data.jobId ? `Job #${data.jobId}` : (data.error || JSON.stringify(data)));

    if (data.jobId) {
      const { claimed, status } = await waitForJobClaim(db, 'myntra_scrape_jobs', data.jobId);
      logTest('Desktop Worker: Auto-claimed Myntra Job', claimed, `Status: ${status}`);
      await fetch(`http://127.0.0.1:${WORKER_PORT}/api/myntra/stop`, { method: 'POST' }).catch(() => {});
      await db.query(`UPDATE myntra_scrape_jobs SET status = 'cancelled' WHERE id = $1`, [data.jobId]);
    }
  } catch (e) {
    logTest('Web API: Trigger Myntra Scrape', false, e.message);
  }

  // 7. Reviews Scraper Trigger
  try {
    const res = await fetch(`http://localhost:${WEB_PORT}/api/reviews/start`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        marketplace: 'flipkart',
        identifiers: ['TSHGR7YHYZHVZXUZ'],
        lookbackDays: 7,
        maxPages: 1
      })
    });
    const data = await res.json();
    const ok = (res.status === 200 || res.status === 202) && data.jobId;
    logTest('Web API: Trigger Reviews Scrape (/api/reviews/start)', ok, `Job #${data.jobId}`);

    if (data.jobId) {
      const { claimed, status } = await waitForJobClaim(db, 'review_scrape_jobs', data.jobId);
      logTest('Desktop Worker: Auto-claimed Reviews Job', claimed, `Status: ${status}`);
      await fetch(`http://127.0.0.1:${WORKER_PORT}/api/reviews/stop`, { method: 'POST' }).catch(() => {});
      await db.query(`UPDATE review_scrape_jobs SET status = 'cancelled' WHERE id = $1`, [data.jobId]);
    }
  } catch (e) {
    logTest('Web API: Trigger Reviews Scrape', false, e.message);
  }
}

async function cleanup() {
  console.log('\n[*] Cleaning up servers & test jobs...');
  try {
    const db = require('../desktop-worker/src/db/db-client');
    const testTriggers = ['test-suite', 'desktop-manual'];
    const tables = [
      'scrape_jobs',
      'price_scrape_jobs',
      'recall_scrape_jobs',
      'active_listing_jobs',
      'amazon_asin_scrape_jobs',
      'myntra_scrape_jobs',
      'review_scrape_jobs'
    ];
    for (const t of tables) {
      await db.query(`UPDATE ${t} SET status = 'cancelled', finished_at = now() WHERE status = 'running' AND triggered_by = ANY($1)`, [testTriggers]).catch(() => {});
    }
  } catch (_) {}

  if (webProcess) {
    try { webProcess.kill('SIGKILL'); } catch (_) {}
  }
  if (workerProcess) {
    try { workerProcess.kill('SIGKILL'); } catch (_) {}
  }

  try {
    const { execSync } = require('child_process');
    execSync(`powershell -NoProfile -Command "Get-NetTCPConnection -LocalPort ${WEB_PORT}, ${WORKER_PORT} -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }"`);
  } catch (_) {}
}

async function main() {
  console.log('================================================================');
  console.log('   FULL END-TO-END SUITE: WEB DASHBOARD <-> DESKTOP WORKER      ');
  console.log('================================================================');

  try {
    try {
      const { execSync } = require('child_process');
      execSync(`powershell -NoProfile -Command "Get-NetTCPConnection -LocalPort ${WEB_PORT}, ${WORKER_PORT} -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }"`);
    } catch (_) {}

    await startServers();
    await authenticateWeb();
    await authenticateWorker();
    await testDesktopWorkerDirectApis();
    await testWebToDesktopEndToEndTriggers();
  } catch (err) {
    console.error('Fatal test harness error:', err);
    testFailed++;
  } finally {
    await cleanup();
  }

  console.log('\n================================================================');
  console.log(` RESULTS: ${testPassed} PASSED, ${testFailed} FAILED`);
  console.log('================================================================\n');

  process.exit(testFailed > 0 ? 1 : 0);
}

main();
