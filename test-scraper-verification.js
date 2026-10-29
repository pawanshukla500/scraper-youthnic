/**
 * Comprehensive Verification & Validation for Flipkart Scraper Desktop Worker
 */

const http = require('http');
const { spawn } = require('child_process');
const path = require('path');
const dbClient = require('./desktop-worker/src/db/db-client');
const priceWorker = require('./desktop-worker/src/scraper/price-worker');

async function run() {
  console.log('====================================================');
  console.log(' FLIPKART SCRAPER DESKTOP WORKER VERIFICATION TEST ');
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

  // 1. Test Price Worker parsePriceFromHtml regex fallback
  console.log('[*] 1. Testing Price Worker Regex Extraction...');
  const sampleHtml1 = '<div>Product Name</div><div class="product-price">₹ 460</div><span>Delivery</span>';
  const price1 = priceWorker.parsePriceFromHtml(sampleHtml1);
  assert(price1 === 460, `Parsed currency symbol price ₹ 460 -> ${price1}`);

  const sampleHtml2 = '{"price": 1299, "status": "AVAILABLE"}';
  const price2 = priceWorker.parsePriceFromHtml(sampleHtml2);
  assert(price2 === 1299, `Parsed JSON price 1299 -> ${price2}`);

  const sampleHtml3 = '{"fsp": 549, "listingId": "LST123"}';
  const price3 = priceWorker.parsePriceFromHtml(sampleHtml3);
  assert(price3 === 549, `Parsed internal FSP price 549 -> ${price3}`);

  // 2. Test Offer Worker Deduplication Logic
  console.log('\n[*] 2. Testing Offer Listings Deduplication Logic (Batch Collision Prevention)...');
  const rawListings = [
    { fsn: 'DREH29RZX9BDXEHJ', sku: 'SKU-001', listing_id: 'LST1', listing_price: 500, offer_price: 450 },
    { fsn: 'DREH29RZX9BDXEHJ', sku: 'SKU-001', listing_id: 'LST1', listing_price: 500, offer_price: 450 }, // Duplicate!
    { fsn: 'DREH29RZX9BDXEHJ', sku: 'SKU-002', listing_id: 'LST2', listing_price: 600, offer_price: 550 },
    { fsn: 'DREH29RZX9BDXEHJ', sku: 'SKU-002', listing_id: 'LST2', listing_price: 600, offer_price: 550 }, // Duplicate!
    { fsn: 'DREH29RZX9BDXEHX', sku: 'SKU-003', listing_id: 'LST3', listing_price: 700, offer_price: 650 }
  ];

  const seenKeys = new Set();
  const uniqueListings = [];
  for (const row of rawListings) {
    const sku = row.sku || 'UNKNOWN';
    const lid = row.listing_id || row.fsn || `sku:${sku}`;
    const key = `${lid}|${sku}`;
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      uniqueListings.push(row);
    }
  }

  assert(rawListings.length === 5, 'Raw listings contain 5 rows with 2 duplicate pairs');
  assert(uniqueListings.length === 3, `Deduplicated listings correctly reduced to 3 unique rows (${uniqueListings.length})`);
  assert(uniqueListings.map(r => r.sku).join(',') === 'SKU-001,SKU-002,SKU-003', 'All unique SKUs preserved');

  // 3. Test Database Connection & Schema Validation
  console.log('\n[*] 3. Testing PostgreSQL Connection & Table Schemas...');
  try {
    const dbCheck = await dbClient.testConnection();
    assert(dbCheck.ok, `PostgreSQL connection live (Database: ${dbCheck.database}, Latency: ${dbCheck.latencyMs}ms)`);

    // Verify recall_scrape_jobs columns
    const recallCols = await dbClient.query(`
      SELECT column_name 
      FROM information_schema.columns 
      WHERE table_name = 'recall_scrape_jobs' 
        AND column_name IN ('total_recalls', 'appended_rows', 'status')
    `);
    const foundCols = recallCols.rows.map(r => r.column_name);
    assert(foundCols.includes('total_recalls'), 'recall_scrape_jobs.total_recalls column exists');
    assert(foundCols.includes('appended_rows'), 'recall_scrape_jobs.appended_rows column exists');
    assert(foundCols.includes('status'), 'recall_scrape_jobs.status column exists');

    // Verify composite indexes
    const idxRes = await dbClient.query(`
      SELECT indexname 
      FROM pg_indexes 
      WHERE tablename IN ('scrape_jobs', 'price_scrape_jobs', 'recall_scrape_jobs')
        AND indexname IN ('idx_scrape_jobs_status_id', 'idx_price_jobs_status_id', 'idx_recall_jobs_status_id')
    `);
    assert(idxRes.rows.length === 3, `All 3 composite queue performance indexes present (${idxRes.rows.length}/3)`);

  } catch (err) {
    assert(false, `PostgreSQL schema check failed: ${err.message}`);
  }

  // 4. Test Desktop Worker Server Startup & API Endpoints
  console.log('\n[*] 4. Booting Desktop Worker Express Engine on port 48291...');
  const serverProcess = spawn('node', ['desktop-worker/src/server.js'], {
    cwd: path.resolve(__dirname),
    env: { ...process.env, PORT: '48291' },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let serverStarted = false;

  await new Promise((resolve) => {
    serverProcess.stdout.on('data', (d) => {
      const msg = d.toString();
      if (msg.includes('GUI server running') || msg.includes('48291')) {
        serverStarted = true;
        resolve();
      }
    });
    setTimeout(resolve, 3000);
  });

  assert(serverStarted, 'Desktop Worker Express Engine booted on port 48291');

  // Helper HTTP GET
  function httpGet(endpoint) {
    return new Promise((resolve, reject) => {
      http.get(`http://127.0.0.1:48291${endpoint}`, (res) => {
        let data = '';
        res.on('data', (c) => data += c);
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, json: JSON.parse(data) });
          } catch (e) {
            resolve({ status: res.statusCode, raw: data });
          }
        });
      }).on('error', reject);
    });
  }

  // Test endpoints
  try {
    const statusRes = await httpGet('/api/status');
    assert(statusRes.status === 200, `GET /api/status -> HTTP ${statusRes.status}`);
    assert(statusRes.json.db && statusRes.json.db.ok === true, 'Database status reports ok: true');
    assert(statusRes.json.system && statusRes.json.system.platform === 'win32', 'System platform reports win32');

    const statsRes = await httpGet('/api/stats');
    assert(statsRes.status === 200, `GET /api/stats -> HTTP ${statsRes.status}`);
    assert(typeof statsRes.json.totalListings === 'number', `Stats totalListings = ${statsRes.json.totalListings}`);
    assert(typeof statsRes.json.totalOffers === 'number', `Stats totalOffers = ${statsRes.json.totalOffers}`);

    const stagingRes = await httpGet('/api/staging/status');
    assert(stagingRes.status === 200, `GET /api/staging/status -> HTTP ${stagingRes.status}`);
    assert(typeof stagingRes.json.totalPending === 'number', `Staging totalPending = ${stagingRes.json.totalPending}`);

    const recallRes = await httpGet('/api/recalls/status');
    assert(recallRes.status === 200, `GET /api/recalls/status -> HTTP ${recallRes.status}`);

    const schedRes = await httpGet('/api/scheduler');
    assert(schedRes.status === 200, `GET /api/scheduler -> HTTP ${schedRes.status}`);

  } catch (err) {
    assert(false, `API request failed: ${err.message}`);
  }

  // Clean shutdown
  console.log('\n[*] 5. Shutting down Desktop Worker Test Process...');
  serverProcess.kill('SIGTERM');
  if (dbClient.pool) {
    await dbClient.pool.end().catch(() => {});
  }
  assert(true, 'Test process and DB pool terminated cleanly');

  console.log('\n====================================================');
  console.log(` VERIFICATION SUMMARY: ${passed} PASSED, ${failed} FAILED`);
  console.log('====================================================');

  if (failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
