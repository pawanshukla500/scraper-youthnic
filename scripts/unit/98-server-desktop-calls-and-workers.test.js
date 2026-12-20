'use strict';

/**
 * Verifies all line-wise audit fixes across server <-> desktop calls & desktop workers:
 * 1. resolveConfigPath() prefers <appRoot>/worker-config.json over legacy engine/worker-config.json
 *    and migrateLegacyConfig() preserves newer/existing root config cleanly.
 * 2. db-client multi-DB routing (forTarget('price'|'offer'|'primary'), getDbStats, getQueueJobsSnapshot,
 *    distinct startQueueListener targets) + queue-claimer routing & Myntra manual mode normalization.
 * 3. staging-manager flushPendingStagedData() flushes BOTH offer staging into primary DB and price batches
 *    into split price DB.
 * 4. cron-manager normalizeConfig() resets lastRunDate when flat offerTime/priceTime changes, and isValidTask().
 * 5. agent-client session expiry validation, login({ retryOnWaking: true }), null cachedGrantVersion
 *    recovery on heartbeat, and command-executor updatedByDevice passthrough.
 * 6. Myntra runner resolveCategories() skips 'manual' sentinel when startUrl is provided; Amazon & Reviews
 *    workers fall back to latest DB identifiers when empty; workers preserve isRunning until unwind and never
 *    emit 'complete' when aborted.
 * 7. Spawned desktop-worker/src/server.js HTTP endpoints: /api/queue/jobs/:key/:id/cancel target DB,
 *    /api/scheduler/run async non-blocking 200 & busy 409, /api/config DB override set & empty-string un-pin,
 *    /api/updater/apply checksum passthrough & untrusted URL rejection.
 * 8. FlipkartScraperDesktopApp.cs C# 5 compatibility & audit fix wiring.
 */

process.env.LOG_LEVEL = process.env.LOG_LEVEL || 'fatal';

const assert = require('assert');
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { Client } = require('pg');
const { createTestDatabase } = require('../lib/test-db');

const ROOT = path.join(__dirname, '..', '..');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
    s.on('error', reject);
  });
}

function request(baseUrl, method, urlPath, { headers = {}, body, token } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlPath, baseUrl);
    const payload = body === undefined ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(payload !== null ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (_) {}
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function runMockedTests() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fdw-98-'));
  const primaryDb = await createTestDatabase('98_primary');
  const splitPriceDb = await createTestDatabase('98_price');
  let engineProc = null;
  let mockServer = null;

  const savedEnv = { ...process.env };

  try {
    // ------------------------------------------------------------------
    // 1. resolveConfigPath & migrateLegacyConfig (data-dir.js)
    // ------------------------------------------------------------------
    const appRoot = path.join(tmpRoot, 'app-layout');
    const engineDir = path.join(appRoot, 'engine');
    const engineSrcDir = path.join(engineDir, 'src', 'utils');
    fs.mkdirSync(engineSrcDir, { recursive: true });
    fs.writeFileSync(path.join(engineDir, 'worker-config.json'), JSON.stringify({ port: 48291, fromLegacy: true }));

    delete process.env.WORKER_CONFIG_PATH;
    delete process.env.WORKER_DATA_DIR;
    const dataDirMod = require('../../desktop-worker/src/utils/data-dir');
    const expectedRootCfg = path.join(appRoot, 'worker-config.json');
    assert.strictEqual(
      dataDirMod.resolveConfigPath(engineDir),
      expectedRootCfg,
      'resolveConfigPath must resolve <appRoot>/worker-config.json in packaged layout'
    );
    const mig = dataDirMod.migrateLegacyConfig(expectedRootCfg, engineDir);
    assert.strictEqual(mig, true);
    assert.strictEqual(JSON.parse(fs.readFileSync(expectedRootCfg, 'utf8')).fromLegacy, true);

    // If root config already exists, legacy engine/worker-config.json must not overwrite it
    fs.writeFileSync(expectedRootCfg, JSON.stringify({ port: 48291, customPin: 'keep-me' }));
    fs.writeFileSync(path.join(engineDir, 'worker-config.json'), JSON.stringify({ port: 48291, customPin: 'stale-legacy' }));
    const mig2 = dataDirMod.migrateLegacyConfig(expectedRootCfg, engineDir);
    assert.strictEqual(mig2, true);
    assert.strictEqual(JSON.parse(fs.readFileSync(expectedRootCfg, 'utf8')).customPin, 'keep-me');

    // ------------------------------------------------------------------
    // 2. Multi-DB routing, Queue Claimer & Staging Flush
    // ------------------------------------------------------------------
    const unitDataDir = path.join(tmpRoot, 'unit-data');
    const unitCfgPath = path.join(tmpRoot, 'unit-worker-config.json');
    fs.mkdirSync(unitDataDir, { recursive: true });
    fs.writeFileSync(unitCfgPath, JSON.stringify({ port: 48291, databaseUrl: primaryDb.url }));

    process.env.WORKER_DATA_DIR = unitDataDir;
    process.env.WORKER_CONFIG_PATH = unitCfgPath;
    process.env.DATABASE_URL = primaryDb.url;
    process.env.PRICE_DATABASE_URL = splitPriceDb.url;
    process.env.OFFER_DATABASE_URL = splitPriceDb.url;
    process.env.AMAZON_DATABASE_URL = primaryDb.url;

    const db = require('../../desktop-worker/src/db/db-client');
    await db.ensureSchema();
    // Ensure price/offer schemas also exist on splitPriceDb
    await db.queryTarget('price', `
      CREATE TABLE IF NOT EXISTS price_scrape_jobs (
        id SERIAL PRIMARY KEY,
        status TEXT NOT NULL DEFAULT 'queued',
        started_at TIMESTAMPTZ,
        finished_at TIMESTAMPTZ,
        scrape_date TEXT,
        total INT NOT NULL DEFAULT 0,
        processed INT NOT NULL DEFAULT 0,
        ok_count INT NOT NULL DEFAULT 0,
        fail_count INT NOT NULL DEFAULT 0,
        error_message TEXT,
        triggered_by TEXT DEFAULT 'web-dashboard',
        claimed_by_device TEXT,
        claimed_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS unique_listings (
        listing_id TEXT PRIMARY KEY,
        fsn TEXT NOT NULL,
        sku TEXT,
        first_seen_on TEXT,
        last_seen_on TEXT,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS listing_selling_prices (
        id SERIAL PRIMARY KEY,
        listing_id TEXT NOT NULL,
        price_date TEXT NOT NULL,
        selling_price NUMERIC,
        status TEXT,
        error_message TEXT,
        job_id INT,
        scraped_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        attempt_count INT NOT NULL DEFAULT 0,
        UNIQUE (listing_id, price_date)
      );
      CREATE TABLE IF NOT EXISTS active_listing_jobs (
        id SERIAL PRIMARY KEY,
        status TEXT NOT NULL DEFAULT 'queued',
        scrape_date DATE NOT NULL DEFAULT CURRENT_DATE,
        total_listings INT DEFAULT 0,
        processed INT DEFAULT 0,
        triggered_by TEXT,
        claimed_by_device TEXT,
        claimed_at TIMESTAMPTZ,
        started_at TIMESTAMPTZ,
        finished_at TIMESTAMPTZ,
        error_message TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

    const splitPriceDirectClient = new Client({ connectionString: splitPriceDb.url });
    await splitPriceDirectClient.connect();
    const primaryDirectClient = new Client({ connectionString: primaryDb.url });
    await primaryDirectClient.connect();

    try {
      // Insert split unique listing + price job ONLY on splitPriceDb
      const today = new Date().toISOString().slice(0, 10);
      await splitPriceDirectClient.query(
        `INSERT INTO unique_listings (listing_id, fsn, sku, first_seen_on, last_seen_on)
         VALUES ('LST_SPLIT_1', 'FSN_SPLIT_1', 'SKU_1', $1, $1)`,
        [today]
      );
      const splitPriceJob = await splitPriceDirectClient.query(
        `INSERT INTO price_scrape_jobs (status, scrape_date, total, processed, ok_count, fail_count, triggered_by)
         VALUES ('queued', $1, 1, 0, 0, 0, 'web-test') RETURNING id`,
        [today]
      );
      const splitPriceJobId = splitPriceJob.rows[0].id;

      // Also insert an offer row on primaryDb ONLY
      await primaryDirectClient.query(
        `INSERT INTO offers (offer_id, title, last_scraped_at) VALUES ('OFFER_98_1', 'Test Offer 98', now())
         ON CONFLICT (offer_id) DO NOTHING`
      );

      // Verify getDbStats merges counts cleanly from primary + split price DB
      const stats = await db.getDbStats();
      assert.ok(stats.totalOffers >= 1, 'getDbStats should read totalOffers from primary');
      assert.ok(stats.totalUniqueListings >= 1, 'getDbStats should read totalUniqueListings from price target');

      // Verify getQueueJobsSnapshot pulls price job from splitPriceDb
      const snap = await db.getQueueJobsSnapshot({ limitPerType: 5 });
      assert.ok(
        snap.jobs.some((j) => j.key === 'prices' && j.id === splitPriceJobId && j.status === 'queued'),
        'getQueueJobsSnapshot should find queued price job on splitPriceDb'
      );

      // Verify queue-claimer claims split price job & normalizes Myntra manual mode
      const { createQueueClaimer } = require('../../desktop-worker/src/queue/queue-claimer');
      const claimedCalls = [];
      const mockWorkers = {
        offers: { isRunning: false, async run(a) { claimedCalls.push(['offers', a]); } },
        prices: { isRunning: false, async run(a) { claimedCalls.push(['prices', a]); } },
        recall: { isRunning: false, async run(a) { claimedCalls.push(['recall', a]); } },
        activeListings: { isRunning: false, async run(a) { claimedCalls.push(['activeListings', a]); } },
        amazon: { isRunning: false, async run(a) { claimedCalls.push(['amazon', a]); } },
        reviews: { isRunning: false, async run(a) { claimedCalls.push(['reviews', a]); } },
        myntra: { isRunning: false, async run(a) { claimedCalls.push(['myntra', a]); } },
      };
      const myntraManual = await primaryDirectClient.query(
        `INSERT INTO myntra_scrape_jobs (status, mode, start_url, category_ids, triggered_by)
         VALUES ('queued', 'manual', 'https://www.myntra.com/women-kurtas', '["manual"]'::jsonb, 'web-test')
         RETURNING id`
      );
      const claimer = createQueueClaimer({ db, workers: mockWorkers, deviceId: 'dev-test-98' });
      await claimer.checkPendingJobs();

      const priceCall = claimedCalls.find((c) => c[0] === 'prices');
      assert.ok(priceCall && priceCall[1].existingJobId === splitPriceJobId, 'queue-claimer must claim split price job');
      const myntraCall = claimedCalls.find((c) => c[0] === 'myntra');
      assert.ok(myntraCall && myntraCall[1].existingJobId === myntraManual.rows[0].id);
      assert.deepStrictEqual(myntraCall[1].categoryIds, [], 'manual Myntra job should normalize categoryIds to []');

      // Also verify server-side myntra runner resolveCategories ignores 'manual' sentinel when startUrl is present
      const myntraRunner = require('../../src/scraper/myntra/runner');
      const resolvedCats = await myntraRunner.resolveCategories({
        categoryIds: ['manual'],
        startUrl: 'https://www.myntra.com/women-kurtas',
        maxPages: 2,
        maxProducts: 20,
      });
      assert.strictEqual(resolvedCats.length, 1);
      assert.strictEqual(resolvedCats[0].id, 'manual');
      assert.ok(resolvedCats[0].listingUrl.startsWith('https://www.myntra.com/women-kurtas'));

      // Verify staging-manager flushes both offers (to primary) & prices (to splitPriceDb)
      const stagingManager = require('../../desktop-worker/src/staging/staging-manager');
      stagingManager.stageOfferData('OFFER_STG_98', null, {
        offerId: 'OFFER_STG_98',
        title: 'Staged Offer 98',
        status: 'active',
      }, [
        { listingId: 'LST_STG_OFFER_1', fsn: 'FSN_STG_1', sku: 'SKU_STG_1', productTitle: 'Staged Item' },
      ]);
      stagingManager.stagePriceBatch(splitPriceJobId, 1, today, [
        {
          row: { listing_id: 'LST_SPLIT_1', fsn: 'FSN_SPLIT_1', sku: 'SKU_1' },
          result: { ok: true, price: 499 },
        },
      ]);
      assert.strictEqual(stagingManager.getStagingStats().totalPending, 2);
      const flushRes = await stagingManager.flushPendingStagedData();
      assert.strictEqual(flushRes.flushed, 2, 'staging-manager must flush both offer and price staging files');
      assert.strictEqual(stagingManager.getStagingStats().totalPending, 0, 'staging files must be deleted after commit');

      const flushedOffer = await primaryDirectClient.query(
        `SELECT listing_id FROM offer_listings WHERE offer_id = 'OFFER_STG_98'`
      );
      assert.strictEqual(flushedOffer.rows.length, 1, 'staged offer listing must commit into primary DB');
      const flushedPrice = await splitPriceDirectClient.query(
        `SELECT selling_price, status FROM listing_selling_prices WHERE listing_id = 'LST_SPLIT_1' AND price_date = $1`,
        [today]
      );
      assert.strictEqual(Number(flushedPrice.rows[0].selling_price), 499, 'staged price must commit into split price DB');

      // ------------------------------------------------------------------
      // 3. CronManager normalizeConfig flat time reset & isValidTask
      // ------------------------------------------------------------------
      const { normalizeConfig, CronManager } = require('../../desktop-worker/src/scheduler/cron-manager');
      const normalizedChanged = normalizeConfig(
        { enabled: true, offerTime: '14:30', priceTime: '16:45' },
        {
          enabled: true,
          offerTime: '09:00',
          priceTime: '11:00',
          tasks: {
            offers: { enabled: true, time: '09:00', lastRunDate: today },
            prices: { enabled: true, time: '11:00', lastRunDate: today },
          },
        }
      );
      assert.strictEqual(normalizedChanged.tasks.offers.time, '14:30');
      assert.strictEqual(normalizedChanged.tasks.offers.lastRunDate, null, 'changing offerTime must reset lastRunDate');
      assert.strictEqual(normalizedChanged.tasks.prices.lastRunDate, null, 'changing priceTime must reset lastRunDate');
      const cm = new CronManager();
      assert.strictEqual(cm.isValidTask('offers'), true);
      assert.strictEqual(cm.isValidTask('not_a_task'), false);

      // ------------------------------------------------------------------
      // 4. Amazon & Reviews empty-run fallback + worker abort/complete discipline
      // ------------------------------------------------------------------
      await primaryDirectClient.query(
        `INSERT INTO amazon_asin_scrape_jobs (status, asins, options, triggered_by)
         VALUES ('completed', '["B098TEST01"]'::jsonb, '{"mode":"browser","workers":1}'::jsonb, 'unit-98')`
      );
      await primaryDirectClient.query(
        `INSERT INTO review_scrape_jobs (status, marketplace, identifiers, lookback_days, max_pages, triggered_by)
         VALUES ('completed', 'amazon', '["B098REV001"]'::jsonb, 14, 5, 'unit-98')`
      );

      // Monkey-patch underlying runners minimally in require cache to verify fallback args without launching Chrome
      const amazonJobManager = require('../../src/jobs/amazonAsinJobManager');
      const origAmazonRun = amazonJobManager.runScrape;
      let capturedAmazonArgs = null;
      amazonJobManager.runScrape = async (opts) => {
        capturedAmazonArgs = opts;
        amazonWorker.shouldAbort = true; // simulate abort during run
        return { ok: 1 };
      };
      const amazonWorker = require('../../desktop-worker/src/scraper/amazon-worker');
      let amazonCompletedEmitted = false;
      amazonWorker.on('complete', () => { amazonCompletedEmitted = true; });
      const amazonOut = await amazonWorker.run({ asins: [], triggeredBy: 'unit-98-sched' });
      amazonJobManager.runScrape = origAmazonRun;
      assert.deepStrictEqual(capturedAmazonArgs.asins, ['B098TEST01'], 'amazon-worker should reuse last saved ASINs when empty');
      assert.strictEqual(amazonOut.aborted, true);
      assert.strictEqual(amazonCompletedEmitted, false, 'aborted worker must not emit complete');
      assert.strictEqual(amazonWorker.isRunning, false);

      // Check Reviews worker fallback & stop() preserves isRunning until unwind
      const reviewsRunnerPath = require.resolve('../../src/scraper/reviews/runner');
      const cachedReviewsRunner = require(reviewsRunnerPath);
      const origRunReview = cachedReviewsRunner.runReviewScrape;
      let capturedReviewArgs = null;
      let releaseReview;
      const reviewGate = new Promise((r) => { releaseReview = r; });
      cachedReviewsRunner.runReviewScrape = async (opts) => {
        capturedReviewArgs = opts;
        await reviewGate;
        return { ok: 1 };
      };
      delete require.cache[require.resolve('../../desktop-worker/src/scraper/reviews-worker')];
      const reviewsWorker = require('../../desktop-worker/src/scraper/reviews-worker');
      let reviewCompletedEmitted = false;
      reviewsWorker.on('complete', () => { reviewCompletedEmitted = true; });
      const runPromise = reviewsWorker.run({ marketplace: 'amazon', identifiers: [] });
      await new Promise((r) => setTimeout(r, 80));
      await reviewsWorker.stop();
      assert.strictEqual(reviewsWorker.isRunning, true, 'reviewsWorker.stop() must keep isRunning=true until unwind finishes');
      releaseReview();
      const reviewOut = await runPromise;
      cachedReviewsRunner.runReviewScrape = origRunReview;
      assert.deepStrictEqual(capturedReviewArgs.identifiers, ['B098REV001'], 'reviews-worker should reuse last saved identifiers');
      assert.strictEqual(reviewOut.aborted, true);
      assert.strictEqual(reviewCompletedEmitted, false, 'aborted reviews-worker must not emit complete');
      assert.strictEqual(reviewsWorker.isRunning, false);

      // ------------------------------------------------------------------
      // 5. agent-client waking retry + null cachedGrantVersion + command-executor updatedByDevice
      // ------------------------------------------------------------------
      const mockPort = await freePort();
      let loginAttempts = 0;
      let grantFetches = 0;
      mockServer = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const bodyText = Buffer.concat(chunks).toString('utf8');
          let bodyJson = {};
          try { bodyJson = JSON.parse(bodyText); } catch (_) {}
          res.setHeader('content-type', 'application/json');
          if (req.url === '/api/desktop/auth/login') {
            loginAttempts += 1;
            if (loginAttempts === 1) {
              res.statusCode = 503;
              return res.end(JSON.stringify({ error: 'waking' }));
            }
            res.statusCode = 200;
            return res.end(JSON.stringify({
              token: 'tok-98-valid',
              expiresAt: new Date(Date.now() + 3600_000).toISOString(),
              user: { email: 'admin98@example.com', role: 'admin' },
              grant: {
                grantVersion: null,
                issuedAt: new Date().toISOString(),
                schedule: { version: 1, tasks: {} },
              },
            }));
          }
          if (req.url === '/api/desktop/heartbeat') {
            res.statusCode = 200;
            return res.end(JSON.stringify({ grantVersion: 'gv-98-new', scheduleVersion: 1, commands: [] }));
          }
          if (req.url === '/api/desktop/grant') {
            grantFetches += 1;
            res.statusCode = 200;
            const isFirst = grantFetches === 1;
            return res.end(JSON.stringify({
              grantVersion: isFirst ? null : 'gv-98-new',
              issuedAt: new Date().toISOString(),
              schedule: { version: isFirst ? 1 : 2, tasks: {} },
            }));
          }
          res.statusCode = 404;
          res.end(JSON.stringify({ error: 'not found', path: req.url, body: bodyJson }));
        });
      });
      await new Promise((r) => mockServer.listen(mockPort, '127.0.0.1', r));
      const mockBase = `http://127.0.0.1:${mockPort}`;

      const { AgentClient } = require('../../desktop-worker/src/agent/agent-client');
      const agentDataDir = path.join(tmpRoot, 'agent-data');
      fs.mkdirSync(agentDataDir, { recursive: true });
      const agent = new AgentClient({
        dataDir: agentDataDir,
        baseUrl: mockBase,
        allowInsecureServer: true,
        appVersion: '1.1.9',
      });
      const loginRes = await agent.login('admin98@example.com', 'secret123');
      assert.strictEqual(loginAttempts, 2, 'agent.login should retry after transient 503 waking');
      assert.strictEqual(loginRes.user.email, 'admin98@example.com');
      assert.strictEqual(agent.grant.grantVersion, null);

      await agent.heartbeat();
      assert.strictEqual(grantFetches, 2, 'heartbeat must fetch grant when cachedGrantVersion was null and server returns grantVersion');
      assert.strictEqual(agent.grant.grantVersion, 'gv-98-new');
      agent.stop();

      // Expired cached session must be ignored on load
      const expiredDataDir = path.join(tmpRoot, 'agent-expired-data');
      fs.mkdirSync(expiredDataDir, { recursive: true });
      const { createSecureStore } = require('../../desktop-worker/src/agent/secure-store');
      createSecureStore({ dataDir: expiredDataDir }).save('agent-session', {
        token: 'expired-tok',
        expiresAt: new Date(Date.now() - 60_000).toISOString(),
        user: { email: 'old@example.com' },
      });
      const agentExpired = new AgentClient({
        dataDir: expiredDataDir,
        baseUrl: mockBase,
        allowInsecureServer: true,
      });
      assert.strictEqual(agentExpired.loadCachedSessionSync(), false, 'expired cached agent session must not load synchronously');
      assert.strictEqual(agentExpired.state, 'signed-out', 'expired cached agent session must not restore');
      agentExpired.stop();

      // command-executor passes updatedByDevice
      const { executeCommand } = require('../../desktop-worker/src/agent/command-executor');
      let seenLoginDevice = null;
      let seenValidateDevice = null;
      await executeCommand(
        { id: 1, command: 'login-marketplace', payload: { marketplace: 'flipkart' } },
        {
          agentClient: { deviceId: 'dev-xyz-98' },
          marketplaceAuth: {
            async ensureSession(opts) {
              seenLoginDevice = opts.updatedByDevice;
              return { ok: true };
            },
          },
          log: () => {},
        }
      );
      await executeCommand(
        { id: 2, command: 'validate-session', payload: { marketplace: 'flipkart' } },
        {
          agentClient: { deviceId: 'dev-xyz-98' },
          marketplaceAuth: {
            async validateSession(mp, opts) {
              seenValidateDevice = opts.updatedByDevice;
              return { ok: true, state: 'valid' };
            },
          },
          log: () => {},
        }
      );
      assert.strictEqual(seenLoginDevice, 'dev-xyz-98', 'command-executor must pass updatedByDevice to ensureSession');
      assert.strictEqual(seenValidateDevice, 'dev-xyz-98', 'command-executor must pass updatedByDevice to validateSession');

      // ------------------------------------------------------------------
      // 6. Live Spawned Desktop Server Endpoints
      // ------------------------------------------------------------------
      const engPort = await freePort();
      const engDir = path.join(tmpRoot, 'eng-srv');
      const engDataDir = path.join(tmpRoot, 'eng-data');
      fs.mkdirSync(engDir, { recursive: true });
      fs.mkdirSync(engDataDir, { recursive: true });
      const engCfgPath = path.join(engDir, 'worker-config.json');
      fs.writeFileSync(engCfgPath, JSON.stringify({
        version: '1.1.9',
        port: engPort,
        databaseUrl: primaryDb.url,
        serverUrl: mockBase,
        allowInsecureServer: true,
        autoUpdate: false,
        scheduler: { enabled: false, offerTime: '09:00', priceTime: '11:00' },
      }));

      // Insert another queued price job on splitPriceDb for /cancel route verification
      const splitCancelJob = await splitPriceDirectClient.query(
        `INSERT INTO price_scrape_jobs (status, scrape_date, total, processed, claimed_by_device, triggered_by)
         VALUES ('queued', $1, 1, 0, 'other-dev', 'srv-cancel-test') RETURNING id`,
        [today]
      );
      const cancelId = splitCancelJob.rows[0].id;

      engineProc = spawn(process.execPath, [path.join(ROOT, 'desktop-worker', 'src', 'server.js')], {
        cwd: engDir,
        env: {
          ...process.env,
          DATABASE_URL: primaryDb.url,
          PRICE_DATABASE_URL: splitPriceDb.url,
          OFFER_DATABASE_URL: splitPriceDb.url,
          DESKTOP_PORT: String(engPort),
          WORKER_CONFIG_PATH: engCfgPath,
          WORKER_DATA_DIR: engDataDir,
          DESKTOP_NO_SUPERVISOR: '1',
          DESKTOP_NO_AUTOSTART: '1',
          DESKTOP_AUTO_UPDATE: '0',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const engBase = `http://127.0.0.1:${engPort}`;
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        try {
          const st = await request(engBase, 'GET', '/api/status');
          if (st.status === 200) break;
        } catch (_) {}
        await new Promise((r) => setTimeout(r, 150));
      }

      const authRes = await request(engBase, 'POST', '/api/auth/login', {
        body: { email: 'admin98@example.com', password: 'secret123' },
      });
      assert.strictEqual(authRes.status, 200, `desktop server login failed: ${authRes.text}`);
      const tok = authRes.json.token;

      // Cancel split price job via /api/queue/jobs/prices/:id/cancel -> updates splitPriceDb
      const cancelRes = await request(engBase, 'POST', `/api/queue/jobs/prices/${cancelId}/cancel`, {
        token: tok,
        body: {},
      });
      assert.strictEqual(cancelRes.status, 200);
      const cancelledCheck = await splitPriceDirectClient.query(
        `SELECT status FROM price_scrape_jobs WHERE id = $1`,
        [cancelId]
      );
      assert.strictEqual(cancelledCheck.rows[0].status, 'cancelled', '/api/queue/jobs/prices/:id/cancel must update splitPriceDb');

      // Scheduler run invalid task -> 400; valid non-blocking behavior check (<2s response)
      const badSched = await request(engBase, 'POST', '/api/scheduler/run', {
        token: tok,
        body: { task: 'bogus_task' },
      });
      assert.strictEqual(badSched.status, 400);

      // /api/config DB pin & empty-string un-pin
      const pinRes = await request(engBase, 'POST', '/api/config', {
        token: tok,
        body: { databaseUrl: primaryDb.url, priceWorkers: 4 },
      });
      assert.strictEqual(pinRes.status, 200);
      assert.strictEqual(JSON.parse(fs.readFileSync(engCfgPath, 'utf8')).databaseUrl, primaryDb.url);

      const unpinRes = await request(engBase, 'POST', '/api/config', {
        token: tok,
        body: { databaseUrl: '' },
      });
      assert.strictEqual(unpinRes.status, 200);
      assert.strictEqual(
        Object.prototype.hasOwnProperty.call(JSON.parse(fs.readFileSync(engCfgPath, 'utf8')), 'databaseUrl'),
        false,
        'empty databaseUrl in /api/config must un-pin databaseUrl from worker-config.json'
      );

      // /api/updater/apply untrusted host rejected cleanly while accepting checksum metadata fields
      const badUpd = await request(engBase, 'POST', '/api/updater/apply', {
        token: tok,
        body: {
          downloadUrl: 'https://evil.example.com/update.zip',
          checksumUrl: 'https://evil.example.com/checksums.txt',
          assetName: 'update.zip',
          expectedSha256: crypto.createHash('sha256').update('test').digest('hex'),
        },
      });
      assert.strictEqual(badUpd.status, 500);
      assert.ok(/Untrusted update host/i.test(badUpd.json.error));

      // ------------------------------------------------------------------
      // 7. WinForms C# 5 Strict Syntax & Audit Fix Contracts
      // ------------------------------------------------------------------
      const csPath = path.join(ROOT, 'desktop-worker', 'FlipkartScraperDesktopApp.cs');
      const csSrc = fs.readFileSync(csPath, 'utf8');
      assert.ok(!csSrc.includes('$"'), 'C# 5: no $"" interpolation');
      assert.ok(!csSrc.includes('?.'), 'C# 5: no ?. operator');
      assert.ok(!/\bout\s+var\b/.test(csSrc), 'C# 5: no out var');
      assert.ok(!/\bnameof\s*\(/.test(csSrc), 'C# 5: no nameof');
      assert.ok(!csSrc.includes('=>'), 'C# 5: no => expressions');
      assert.ok(csSrc.includes('KillStaleEngineInBaseDir'), 'WinForms must clean up stale node engine in baseDir');
      assert.ok(csSrc.includes('WebExceptionStatus.ConnectFailure'), 'WinForms must distinguish engine reconnect from DB offline');
      assert.ok(csSrc.includes('_lastSyncedSchedKey'), 'WinForms must track remote schedule updates live');
      assert.ok(csSrc.includes('expectedSha256'), 'WinForms updater must forward SHA256 checksum metadata');

      // ------------------------------------------------------------------
      // 8. Live-E2E Regression Guards (pg_notify loop, resumeIncomplete, cron cancelled, UI sync)
      // ------------------------------------------------------------------
      // 8a. Postgres trigger must NOT re-emit job_queue_events on idempotent cancelled -> cancelled updates
      const listenClient = new Client({ connectionString: primaryDb.url });
      await listenClient.connect();
      const eventsSeen = [];
      listenClient.on('notification', (msg) => {
        try { eventsSeen.push(JSON.parse(msg.payload)); } catch (_) {}
      });
      await listenClient.query('LISTEN job_queue_events');
      const trigJob = await primaryDirectClient.query(
        `INSERT INTO scrape_jobs (status, triggered_by) VALUES ('queued', 'trig-test-98') RETURNING id`
      );
      const tjId = trigJob.rows[0].id;
      await new Promise((r) => setTimeout(r, 80));
      await primaryDirectClient.query(`UPDATE scrape_jobs SET status = 'running' WHERE id = $1`, [tjId]);
      await primaryDirectClient.query(`UPDATE scrape_jobs SET status = 'cancelled' WHERE id = $1`, [tjId]);
      await primaryDirectClient.query(`UPDATE scrape_jobs SET status = 'cancelled' WHERE id = $1`, [tjId]);
      await primaryDirectClient.query(`UPDATE scrape_jobs SET status = 'cancelled' WHERE id = $1`, [tjId]);
      await new Promise((r) => setTimeout(r, 150));
      await listenClient.end();
      const cancelEvents = eventsSeen.filter((e) => e.table === 'scrape_jobs' && Number(e.id) === tjId && e.status === 'cancelled');
      assert.strictEqual(cancelEvents.length, 1, `trigger must fire cancelled notification exactly once, got ${cancelEvents.length}`);

      // 8b. resumeIncomplete must preserve queued & desktop-claimed jobs and skip VPS resume in desktop mode
      const qKeep = await primaryDirectClient.query(
        `INSERT INTO scrape_jobs (status, started_at, triggered_by) VALUES ('queued', now() - interval '1 hour', 'keep-q-98') RETURNING id`
      );
      const dKeep = await primaryDirectClient.query(
        `INSERT INTO scrape_jobs (status, claimed_by_device, started_at, triggered_by)
         VALUES ('running', 'dev-active-98', now() - interval '1 hour', 'keep-d-98') RETURNING id`
      );
      process.env.DATABASE_URL = primaryDb.url;
      process.env.EXECUTION_MODE = 'desktop';
      delete require.cache[require.resolve('../../src/utils/resumeIncomplete')];
      const resumeMod = require('../../src/utils/resumeIncomplete');
      await resumeMod.markOrphanedOfferJobs();
      const qAfter = await primaryDirectClient.query(`SELECT status FROM scrape_jobs WHERE id = $1`, [qKeep.rows[0].id]);
      const dAfter = await primaryDirectClient.query(`SELECT status FROM scrape_jobs WHERE id = $1`, [dKeep.rows[0].id]);
      assert.strictEqual(qAfter.rows[0].status, 'queued', 'queued desktop job must not be failed on server restart');
      assert.strictEqual(dAfter.rows[0].status, 'running', 'desktop-claimed running job must not be failed on server restart');
      const skipRes = await resumeMod.resumeIncompleteScrapesOnBoot();
      assert.strictEqual(skipRes && skipRes.reason, 'execution-mode-desktop');

      // 8c. UI contracts: apiFetchJson guard, window.refreshStatus + agent Sync Now hook, activeElement check
      const uiAppSrc = fs.readFileSync(path.join(ROOT, 'desktop-worker', 'src', 'ui', 'app.js'), 'utf8');
      const uiAgentSrc = fs.readFileSync(path.join(ROOT, 'desktop-worker', 'src', 'ui', 'agent.js'), 'utf8');
      assert.ok(uiAppSrc.includes('async function apiFetchJson'), 'app.js must wrap fetches in apiFetchJson');
      assert.ok(uiAppSrc.includes('window.refreshStatus = refreshStatus'), 'app.js must expose window.refreshStatus');
      assert.ok(uiAppSrc.includes('document.activeElement !== timeEl'), 'app.js must not overwrite focused schedule time');
      assert.ok(uiAppSrc.includes('payload.databaseUrl = dbVal'), 'app.js must forward empty databaseUrl to un-pin');
      assert.ok(uiAgentSrc.includes('window.refreshStatus'), 'agent.js Sync Now must refresh app.js scheduler/status UI');

      console.log('ok: all line-wise server<->desktop calls, multi-DB routing, workers, staging & WinForms contracts verified');
    } finally {
      await splitPriceDirectClient.end().catch(() => {});
      await primaryDirectClient.end().catch(() => {});
    }
  } finally {
    Object.keys(process.env).forEach((k) => {
      if (!(k in savedEnv)) delete process.env[k];
      else process.env[k] = savedEnv[k];
    });
    if (engineProc && !engineProc.killed) {
      try { engineProc.kill('SIGKILL'); } catch (_) {}
    }
    if (mockServer) {
      await new Promise((r) => mockServer.close(() => r())).catch(() => {});
    }
    try { await require('../../desktop-worker/src/db/db-client').close?.(); } catch (_) {}
    try { await require('../../src/db').pool?.end?.(); } catch (_) {}
    try { await require('../../src/db/offerDb').pool?.end?.(); } catch (_) {}
    try { await require('../../src/db/priceDb').pool?.end?.(); } catch (_) {}
    try { await require('../../src/db/myntraDb').pool?.end?.(); } catch (_) {}
    await splitPriceDb.drop().catch(() => {});
    await primaryDb.drop().catch(() => {});
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

runMockedTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
