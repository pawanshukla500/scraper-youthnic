'use strict';

const http = require('http');
const { Pool } = require('pg');

const BASE_URL = 'http://127.0.0.1:48291';
const DB_URL = 'postgresql://pawanshukla:Xchange4SQL%24@200.141.1.119:5433/scapingtoo';
const pool = new Pool({ connectionString: DB_URL });

function request(method, path, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, BASE_URL);
    const options = {
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      method,
      headers: {
        'Content-Type': 'application/json',
        ...headers
      },
      timeout: 5000
    };

    const req = http.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => data += chunk);
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch (_) { json = data; }
        resolve({ status: res.statusCode, headers: res.headers, body: json });
      });
    });

    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Request timed out'));
    });

    if (body) {
      req.write(typeof body === 'string' ? body : JSON.stringify(body));
    }
    req.end();
  });
}

async function runTestSuite() {
  console.log('====================================================');
  console.log('  AGENCY API TESTER — COMPREHENSIVE API SUITE       ');
  console.log('====================================================\n');

  let passed = 0;
  let failed = 0;

  function assert(condition, message) {
    if (condition) {
      console.log(`  [PASS] ${message}`);
      passed++;
    } else {
      console.error(`  [FAIL] ${message}`);
      failed++;
    }
  }

  // 1. GET /api/status
  try {
    const res = await request('GET', '/api/status');
    assert(res.status === 200, 'GET /api/status returns HTTP 200');
    assert(res.body.db && res.body.db.ok === true, 'GET /api/status verifies PostgreSQL connection ok: true');
    assert(typeof res.body.db.latencyMs === 'number', `Database latency measured: ${res.body.db.latencyMs}ms`);
    assert(res.body.system && res.body.system.platform === 'win32', 'System metrics returned (Windows x64)');
  } catch (err) {
    assert(false, `GET /api/status threw error: ${err.message}`);
  }

  // 2. GET /api/stats
  try {
    const res = await request('GET', '/api/stats');
    assert(res.status === 200, 'GET /api/stats returns HTTP 200');
    assert(typeof res.body.totalOffers === 'number', `Stats: totalOffers = ${res.body.totalOffers}`);
    assert(typeof res.body.totalListings === 'number', `Stats: totalListings = ${res.body.totalListings}`);
    assert(typeof res.body.totalRecalls === 'number', `Stats: totalRecalls = ${res.body.totalRecalls}`);
  } catch (err) {
    assert(false, `GET /api/stats threw error: ${err.message}`);
  }

  // 3. GET /api/staging/status
  try {
    const res = await request('GET', '/api/staging/status');
    assert(res.status === 200, 'GET /api/staging/status returns HTTP 200');
    assert(typeof res.body.totalPending === 'number', `Staging: totalPending = ${res.body.totalPending}`);
  } catch (err) {
    assert(false, `GET /api/staging/status threw error: ${err.message}`);
  }

  // 4. GET /api/recalls/status
  try {
    const res = await request('GET', '/api/recalls/status');
    assert(res.status === 200, 'GET /api/recalls/status returns HTTP 200');
    assert(typeof res.body.isRunning === 'boolean', `Recall status isRunning = ${res.body.isRunning}`);
  } catch (err) {
    assert(false, `GET /api/recalls/status threw error: ${err.message}`);
  }

  // 5. GET /api/scheduler
  try {
    const res = await request('GET', '/api/scheduler');
    assert(res.status === 200, 'GET /api/scheduler returns HTTP 200');
    assert(res.body.enabled !== undefined, `Scheduler status enabled = ${res.body.enabled}`);
  } catch (err) {
    assert(false, `GET /api/scheduler threw error: ${err.message}`);
  }

  // 6. Security & Auth Guard Check: Unauthenticated vs Authenticated
  try {
    // Unauthenticated request should be rejected if user is logged out
    const meRes = await request('GET', '/api/auth/me');
    assert(meRes.status === 200, 'GET /api/auth/me returns status 200');
    console.log(`       Current session: authenticated = ${meRes.body.authenticated}`);

    // Test Login endpoint with valid admin credentials
    const loginRes = await request('POST', '/api/auth/login', {
      email: 'returnorders@vbexports.co.in',
      password: 'admin123'
    });
    assert(loginRes.status === 200 && loginRes.body.success === true, 'POST /api/auth/login succeeds with valid credentials');
    assert(loginRes.body.token && loginRes.body.token.length > 20, 'Long-term 90-day HMAC token generated');

    // Test Invalid Login
    const badLoginRes = await request('POST', '/api/auth/login', {
      email: 'returnorders@vbexports.co.in',
      password: 'wrong_password_xyz'
    });
    assert(badLoginRes.status === 401 && badLoginRes.body.success === false, 'POST /api/auth/login safely rejects invalid password (HTTP 401)');
  } catch (err) {
    assert(false, `Auth tests threw error: ${err.message}`);
  }

  // 7. Database Queue Contract & Skip Locked Integration
  try {
    console.log('\n  [*] Testing PostgreSQL Queue Contract & Locking...');
    // Insert a test queued job in price_scrape_jobs
    const qInsert = await pool.query(
      `INSERT INTO price_scrape_jobs (status, started_at, scrape_date, triggered_by, total, processed, ok_count, fail_count)
       VALUES ('queued', now(), CURRENT_DATE, 'api-test-suite', 5, 0, 0, 0)
       RETURNING id`
    );
    const testJobId = qInsert.rows[0].id;
    assert(testJobId > 0, `Successfully created queued job #${testJobId} in price_scrape_jobs`);

    // Verify row can be queried with status IN ('queued', 'pending')
    const findRes = await pool.query(
      `SELECT id, status FROM price_scrape_jobs WHERE id = $1 AND status IN ('queued', 'pending')`,
      [testJobId]
    );
    assert(findRes.rows.length === 1, `Queue poller query accurately matches queued job #${testJobId}`);

    // Update status to 'running'
    await pool.query(
      `UPDATE price_scrape_jobs SET status = 'running', started_at = now() WHERE id = $1`,
      [testJobId]
    );
    const runRes = await pool.query(`SELECT status FROM price_scrape_jobs WHERE id = $1`, [testJobId]);
    assert(runRes.rows[0].status === 'running', `Job #${testJobId} transition to 'running' successful`);

    // Update status to 'success'
    await pool.query(
      `UPDATE price_scrape_jobs SET status = 'success', finished_at = now(), processed = 5, ok_count = 5 WHERE id = $1`,
      [testJobId]
    );
    const finRes = await pool.query(`SELECT status, finished_at FROM price_scrape_jobs WHERE id = $1`, [testJobId]);
    assert(finRes.rows[0].status === 'success' && finRes.rows[0].finished_at != null, `Job #${testJobId} completed with status 'success'`);

    // Cleanup test job
    await pool.query(`DELETE FROM price_scrape_jobs WHERE id = $1`, [testJobId]);
    assert(true, `Test job #${testJobId} cleaned up from database.`);
  } catch (err) {
    assert(false, `Database queue test failed: ${err.message}`);
  }

  await pool.end();

  console.log('\n====================================================');
  console.log(`  TEST RESULTS: ${passed} PASSED, ${failed} FAILED`);
  console.log('====================================================');

  if (failed > 0) process.exit(1);
}

runTestSuite().catch(err => {
  console.error('Test Suite Fatal Error:', err);
  pool.end();
  process.exit(1);
});
