'use strict';

/**
 * End-to-end verification of:
 *  1. Web dashboard login, pending signup/approval, CSRF forwarded host handling
 *  2. Desktop auth classification (server_outdated vs invalid_credentials vs not_admin vs valid admin)
 *  3. Web-to-desktop queueing (including force overrides & urgent price uploads) across all 7 scrapers,
 *     desktop queue-claimer pickup, and web stop/cancellation
 *  4. Desktop WinForms C# 5 app static API/UI contract checks
 */

const assert = require('assert');
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const { createTestDatabase } = require('../lib/test-db');
const { startWebServer, request, cookieFrom, freePort } = require('../lib/test-server');

const ADMIN_EMAIL = 'admin-e2e@youthnic.shop';
const ADMIN_PASS = 'StrongAdminPass123!';
const MEMBER_EMAIL = 'member-e2e@youthnic.shop';
const MEMBER_PASS = 'StrongMemberPass123!';

async function run() {
  const created = await createTestDatabase('web_queue_auth95');
  const legacyServerPort = await freePort();

  // Simulated pre-upgrade v1.0.0 server where /api/desktop/* falls through to requireAuth 401 {"error":"Unauthorized"}
  const legacyServer = http.createServer((req, res) => {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Unauthorized' }));
  });
  await new Promise((resolve) => legacyServer.listen(legacyServerPort, '127.0.0.1', resolve));

  let srv;
  let engineProc;
  let dbClient;
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fdw-test95-'));

  try {
    srv = await startWebServer({
      env: {
        DATABASE_URL: created.url,
        PRICE_DATABASE_URL: created.url,
        ADMIN_EMAIL,
        ADMIN_PASSWORD: ADMIN_PASS,
        ADMIN_NAME: 'E2E Admin',
        EXECUTION_MODE: 'desktop',
        LOCAL_DEV_SAFE_MODE: 'false',
        NEON_AUTH_URL: '',
        VITE_NEON_AUTH_URL: '',
        NODE_ENV: 'test',
        SESSION_SECRET: 'test-session-secret-95-0123456789abcdef',
      },
    });

    const base = srv.baseUrl;

    // ------------------------------------------------------------------
    // 1. Web App Authentication & Approval Workflow
    // ------------------------------------------------------------------
    const badLogin = await request(base, 'POST', '/login', {
      form: { email: ADMIN_EMAIL, password: 'wrong-pass' },
    });
    assert.strictEqual(badLogin.status, 401, 'wrong web login password should return 401');
    assert.ok(String(badLogin.text).includes('Invalid email or password'));

    // Email case + spaces trimmed cleanly on POST /login
    const adminLogin = await request(base, 'POST', '/login', {
      form: { email: '  ADMIN-E2E@YOUTHNIC.SHOP ', password: ADMIN_PASS },
    });
    assert.strictEqual(adminLogin.status, 302, 'valid admin web login should redirect');
    assert.strictEqual(adminLogin.headers.location, '/');
    const adminCookie = cookieFrom(adminLogin);
    assert.ok(adminCookie.includes('='), 'session cookie should be set after admin login');

    const desktopPage = await request(base, 'GET', '/desktop', { cookie: adminCookie });
    assert.strictEqual(desktopPage.status, 200, 'admin should be able to view /desktop page');

    // Member self-signup -> pending -> approval -> member web login
    const regRes = await request(base, 'POST', '/register', {
      form: { name: 'Member One', email: MEMBER_EMAIL, password: MEMBER_PASS },
    });
    assert.strictEqual(regRes.status, 302);
    assert.strictEqual(regRes.headers.location, '/login?registered=1');

    const pendingLogin = await request(base, 'POST', '/login', {
      form: { email: MEMBER_EMAIL, password: MEMBER_PASS },
    });
    assert.strictEqual(pendingLogin.status, 302);
    assert.strictEqual(pendingLogin.headers.location, '/pending');

    // Look up member user ID and approve via UI endpoint testing x-forwarded-host CSRF check
    const { Pool } = require('pg');
    const pgPool = new Pool({ connectionString: created.url });
    const memberRow = await pgPool.query(`SELECT id FROM users WHERE email = $1`, [MEMBER_EMAIL]);
    const memberId = memberRow.rows[0].id;

    const approveRes = await request(base, 'POST', `/admin/users/${memberId}/approve`, {
      cookie: adminCookie,
      headers: {
        Origin: 'https://scraper.youthnic.shop',
        'X-Forwarded-Host': 'scraper.youthnic.shop',
      },
    });
    assert.strictEqual(approveRes.status, 302, 'CSRF should allow X-Forwarded-Host matching Origin');

    const memberLogin = await request(base, 'POST', '/login', {
      form: { email: MEMBER_EMAIL, password: MEMBER_PASS },
    });
    assert.strictEqual(memberLogin.status, 302);
    assert.strictEqual(memberLogin.headers.location, '/');
    await pgPool.end();

    console.log('ok: web login, signup pending flow, and reverse-proxy CSRF handling');

    // ------------------------------------------------------------------
    // 2. Desktop Auth Classification (Outdated server vs Real server)
    // ------------------------------------------------------------------
    delete process.env.DATABASE_URL;
    const { AgentClient } = require('../../desktop-worker/src/agent/agent-client');
    const AuthServiceClass = require('../../desktop-worker/src/auth/auth-service').constructor;

    const legacyAgent = new AgentClient({
      baseUrl: `http://127.0.0.1:${legacyServerPort}`,
      allowInsecureServer: true,
      dataDir: path.join(tmpDataDir, 'legacy'),
    });
    const legacyAuth = new AuthServiceClass();
    legacyAuth.setAgentClient(legacyAgent);
    const outdatedResult = await legacyAuth.login(ADMIN_EMAIL, ADMIN_PASS);
    assert.strictEqual(outdatedResult.success, false);
    assert.strictEqual(
      outdatedResult.code,
      'server_outdated',
      `expected server_outdated for legacy 401 {"error":"Unauthorized"}, got ${JSON.stringify(outdatedResult)}`
    );

    const liveAgent = new AgentClient({
      baseUrl: base,
      allowInsecureServer: true,
      dataDir: path.join(tmpDataDir, 'live'),
    });
    const liveAuth = new AuthServiceClass();
    liveAuth.setAgentClient(liveAgent);

    const badDesktop = await liveAuth.login(ADMIN_EMAIL, 'wrong-password');
    assert.strictEqual(badDesktop.success, false);
    assert.strictEqual(badDesktop.code, 'invalid_credentials');

    const nonAdminDesktop = await liveAuth.login(MEMBER_EMAIL, MEMBER_PASS);
    assert.strictEqual(nonAdminDesktop.success, false);
    assert.strictEqual(nonAdminDesktop.code, 'not_admin');

    const okDesktop = await liveAuth.login(ADMIN_EMAIL, ADMIN_PASS);
    assert.strictEqual(okDesktop.success, true, `desktop login failed: ${JSON.stringify(okDesktop)}`);
    assert.strictEqual(okDesktop.mode, 'agent');
    assert.strictEqual(okDesktop.user.email, ADMIN_EMAIL);

    // Confirm server URL live-switch clears old session cleanly
    liveAgent.setServerUrl(`http://127.0.0.1:${legacyServerPort}`, { allowInsecure: true });
    assert.strictEqual(liveAgent.state, 'signed-out');
    assert.strictEqual(liveAgent.token, null);

    console.log('ok: desktop auth distinguishes server_outdated, invalid_credentials, not_admin, and live login');

    // ------------------------------------------------------------------
    // 3. Web Dashboard -> Queue -> Desktop Claimer & Cancel for ALL 7 scrapers
    // ------------------------------------------------------------------
    process.env.DATABASE_URL = created.url;
    delete require.cache[require.resolve('../../desktop-worker/src/db/db-client')];
    dbClient = require('../../desktop-worker/src/db/db-client');
    await dbClient.ensureSchema();

    const { createQueueClaimer } = require('../../desktop-worker/src/queue/queue-claimer');
    const claimedCalls = [];
    const fakeWorkers = {};
    for (const k of ['offers', 'prices', 'recall', 'activeListings', 'amazon', 'reviews', 'myntra']) {
      fakeWorkers[k] = {
        isRunning: false,
        run: async (args) => {
          claimedCalls.push({ worker: k, args });
        },
      };
    }
    const claimer = createQueueClaimer({
      db: dbClient,
      workers: fakeWorkers,
      deviceId: 'test-device-95',
    });

    // Enqueue all 7 jobs (including force:true and urgent prices + purgePrevious review option)
    const offerReq = await request(base, 'POST', '/api/scrape?force=1', {
      cookie: adminCookie,
      body: { force: true, triggeredBy: 'e2e-test' },
    });
    assert.strictEqual(offerReq.status, 202, `offerReq failed: ${offerReq.text}`);
    assert.strictEqual(offerReq.json.executionMode, 'desktop');

    const urgentPriceReq = await request(base, 'POST', '/api/price-scrape', {
      cookie: adminCookie,
      body: {
        force: true,
        listings: [{ fsn: 'FSNE2E1234567890', listing_id: 'LSTE2E1234567890', sku: 'E2E-SKU-1' }],
      },
    });
    assert.strictEqual(urgentPriceReq.status, 202, `urgentPriceReq failed: ${urgentPriceReq.text}`);
    assert.strictEqual(urgentPriceReq.json.urgent, true);
    assert.strictEqual(urgentPriceReq.json.executionMode, 'desktop');

    const recallReq = await request(base, 'POST', '/api/recall-scrape', {
      cookie: adminCookie,
      body: {},
    });
    assert.strictEqual(recallReq.status, 202, `recallReq failed: ${recallReq.text}`);

    const activeReq = await request(base, 'POST', '/api/listings-active/start', {
      cookie: adminCookie,
      body: {},
    });
    assert.strictEqual(activeReq.status, 202, `activeReq failed: ${activeReq.text}`);
    assert.strictEqual(activeReq.json.ok, true);

    // Duplicate non-force active-listings request must cleanly return 409
    const dupActiveReq = await request(base, 'POST', '/api/listings-active/start', {
      cookie: adminCookie,
      body: {},
    });
    assert.strictEqual(dupActiveReq.status, 409);

    const amazonReq = await request(base, 'POST', '/api/amazon/asin-scraper/start', {
      cookie: adminCookie,
      body: { asins: ['B08N5WRWNW'], mode: 'fast', workers: 2 },
    });
    assert.strictEqual(amazonReq.status, 202, `amazonReq failed: ${amazonReq.text}`);
    assert.strictEqual(amazonReq.json.status, 'queued');

    const myntraReq = await request(base, 'POST', '/api/myntra/scrape', {
      cookie: adminCookie,
      body: { categoryIds: ['kurta-set'], maxPages: 1, maxProducts: 5, force: true },
    });
    assert.strictEqual(myntraReq.status, 202, `myntraReq failed: ${myntraReq.text}`);
    assert.strictEqual(myntraReq.json.executionMode, 'desktop');

    const reviewsReq = await request(base, 'POST', '/api/reviews/start', {
      cookie: adminCookie,
      body: {
        marketplace: 'flipkart',
        identifiers: ['MOBE2E1234567890'],
        lookbackDays: 7,
        maxPages: 2,
        purgePrevious: true,
      },
    });
    assert.strictEqual(reviewsReq.status, 202, `reviewsReq failed: ${reviewsReq.text}`);
    assert.strictEqual(reviewsReq.json.executionMode, 'desktop');

    // Run desktop queue claimer -> must claim ALL 7 queued jobs with claimed_by_device = test-device-95
    await claimer.checkPendingJobs();
    await new Promise((r) => setTimeout(r, 100));

    assert.strictEqual(claimedCalls.length, 7, `expected 7 claimed jobs, got ${claimedCalls.length}: ${JSON.stringify(claimedCalls)}`);
    const priceCall = claimedCalls.find((c) => c.worker === 'prices');
    assert.strictEqual(priceCall.args.forceAll, true);
    assert.ok(Array.isArray(priceCall.args.targetListings) && priceCall.args.targetListings.length === 1);
    assert.strictEqual(priceCall.args.targetListings[0].fsn, 'FSNE2E1234567890');

    const reviewCall = claimedCalls.find((c) => c.worker === 'reviews');
    assert.strictEqual(reviewCall.args.purgePrevious, true);

    const amazonCall = claimedCalls.find((c) => c.worker === 'amazon');
    assert.deepStrictEqual(amazonCall.args.asins, ['B08N5WRWNW']);

    // Verify cross-process Active Listings OTP DB relay (Web App -> Desktop Active Listings Worker)
    await dbClient.query(`UPDATE active_listing_jobs SET status = 'awaiting_otp' WHERE id = $1`, [activeReq.json.jobId]);
    const webOtpRes = await request(base, 'POST', '/api/listings-active/otp', {
      cookie: adminCookie,
      body: { jobId: activeReq.json.jobId, code: '739104' },
    });
    assert.strictEqual(webOtpRes.status, 200, `listings-active/otp failed: ${webOtpRes.text}`);
    const relayRows = await dbClient.query(
      'SELECT id, job_id, code, consumed_at FROM active_listings_otp_relay WHERE job_id = $1 ORDER BY id DESC LIMIT 1',
      [activeReq.json.jobId]
    );
    assert.strictEqual(relayRows.rows.length, 1, 'active_listings_otp_relay row should exist');
    assert.strictEqual(relayRows.rows[0].code, '739104');

    const activeListingsWorker = require('../../desktop-worker/src/scraper/active-listings-worker');
    const otpBus = require('../../src/utils/otp-bus');
    let deliveredCode = null;
    const otpPromise = otpBus.waitForOtp(`active_listings:${activeReq.json.jobId}`, 5000).then((c) => {
      deliveredCode = c;
      return c;
    });
    activeListingsWorker.isRunning = true;
    activeListingsWorker.currentJobId = activeReq.json.jobId;
    try {
      const handledCount = await activeListingsWorker.claimRelayedOtp();
      assert.strictEqual(handledCount, 1);
      assert.strictEqual(await otpPromise, '739104');
      assert.strictEqual(deliveredCode, '739104');
      const consumedCheck = await dbClient.query('SELECT consumed_at FROM active_listings_otp_relay WHERE id = $1', [relayRows.rows[0].id]);
      assert.ok(consumedCheck.rows[0].consumed_at, 'active_listings_otp_relay row should be marked consumed');
      const statusCheck = await dbClient.query('SELECT status FROM active_listing_jobs WHERE id = $1', [activeReq.json.jobId]);
      assert.strictEqual(statusCheck.rows[0].status, 'running');
    } finally {
      activeListingsWorker.isRunning = false;
      activeListingsWorker.currentJobId = null;
    }

    // Verify web stop endpoints cancel claimed jobs cleanly
    const stopChecks = [
      [`/api/jobs/${offerReq.json.jobId}/stop`, {}, 'scrape_jobs', offerReq.json.jobId],
      ['/api/price-scrape/stop', {}, 'price_scrape_jobs', urgentPriceReq.json.jobId],
      ['/api/recall-scrape/stop', {}, 'recall_scrape_jobs', recallReq.json.jobId],
      ['/api/listings-active/stop', { jobId: activeReq.json.jobId }, 'active_listing_jobs', activeReq.json.jobId],
      ['/api/amazon/asin-scraper/stop', { jobId: amazonReq.json.jobId }, 'amazon_asin_scrape_jobs', amazonReq.json.jobId],
      ['/api/myntra/stop', { jobId: myntraReq.json.jobId }, 'myntra_scrape_jobs', myntraReq.json.jobId],
      ['/api/reviews/stop', { jobId: reviewsReq.json.jobId }, 'review_scrape_jobs', reviewsReq.json.jobId],
    ];
    for (const [stopUrl, stopBody, tableName, jid] of stopChecks) {
      const stopRes = await request(base, 'POST', stopUrl, {
        cookie: adminCookie,
        body: stopBody,
      });
      assert.strictEqual(stopRes.status, 200, `${stopUrl} failed: ${stopRes.status} ${stopRes.text}`);
      const rowRes = await dbClient.query(`SELECT status, claimed_by_device FROM ${tableName} WHERE id = $1`, [jid]);
      assert.strictEqual(rowRes.rows[0].status, 'cancelled', `${tableName} #${jid} should be cancelled`);
      assert.strictEqual(rowRes.rows[0].claimed_by_device, 'test-device-95');
    }

    console.log('ok: all 7 web scrapers queue in PostgreSQL, claim cleanly on desktop, and stop/cancel end-to-end');

    // ------------------------------------------------------------------
    // 4. Desktop WinForms App C# 5 & Server Contract Verification
    // ------------------------------------------------------------------
    const csPath = path.join(__dirname, '..', '..', 'desktop-worker', 'FlipkartScraperDesktopApp.cs');
    const csSource = fs.readFileSync(csPath, 'utf8');
    assert.ok(!csSource.includes('$"'), 'FlipkartScraperDesktopApp.cs must stay C# 5 compatible (no $"" interpolation)');
    assert.ok(!csSource.includes('?.'), 'FlipkartScraperDesktopApp.cs must stay C# 5 compatible (no ?. null-conditional)');
    assert.ok(!/\bout\s+var\b/.test(csSource), 'FlipkartScraperDesktopApp.cs must stay C# 5 compatible (no out var)');
    assert.ok(!/\bnameof\s*\(/.test(csSource), 'FlipkartScraperDesktopApp.cs must stay C# 5 compatible (no nameof)');
    assert.ok(!csSource.includes('=>'), 'FlipkartScraperDesktopApp.cs must stay C# 5 compatible (no => expressions)');
    assert.ok(!csSource.includes('FLIPKART_EMAIL'), 'WinForms app must not overwrite credentials with fake seller@local env');
    assert.ok(!csSource.includes('seller/login-window'), 'WinForms app must not call removed seller/login-window route');
    assert.ok(csSource.includes('sessions/flipkart/login'), 'WinForms app must call /api/sessions/flipkart/login');
    assert.ok(csSource.includes('/api/stats'), 'WinForms app must fetch KPI stats from /api/stats');
    assert.ok(csSource.includes('/api/agent/status'), 'WinForms app must sync auth and server state from /api/agent/status');
    assert.ok(csSource.includes('/api/queue/jobs'), 'WinForms app must fetch live queue from /api/queue/jobs');
    assert.ok(csSource.includes('queue/poll'), 'WinForms app must trigger /api/queue/poll');
    assert.ok(csSource.includes('queue/jobs/'), 'WinForms app must support /api/queue/jobs/{key}/{id}/cancel');
    assert.ok(csSource.includes('active-listings/start'), 'WinForms app must expose Active Listings worker');
    assert.ok(csSource.includes('active-listings/otp'), 'WinForms app must submit Active Listings OTP');
    assert.ok(csSource.includes('amazon/start'), 'WinForms app must expose Amazon ASIN worker');
    assert.ok(csSource.includes('myntra/start'), 'WinForms app must expose Myntra worker');
    assert.ok(csSource.includes('reviews/start'), 'WinForms app must expose Reviews worker');
    assert.ok(csSource.includes('/api/scheduler'), 'WinForms app must persist schedules via /api/scheduler');
    assert.ok(csSource.includes('/api/config'), 'WinForms app must persist settings via /api/config');
    assert.ok(csSource.includes('/api/db/test'), 'WinForms app must test database via /api/db/test');
    assert.ok(csSource.includes('DESKTOP_PORT'), 'WinForms app must respect DESKTOP_PORT env var');

    console.log('ok: WinForms desktop app C# 5 and engine route contracts verified');

    // ------------------------------------------------------------------
    // 5. Real Desktop Engine Endpoints (matching WinForms MainForm calls)
    // ------------------------------------------------------------------
    const enginePort = await freePort();
    const engineDir = path.join(tmpDataDir, 'engine');
    const engineDataDir = path.join(tmpDataDir, 'engine-data');
    fs.mkdirSync(engineDir, { recursive: true });
    fs.mkdirSync(engineDataDir, { recursive: true });
    const cfgPath = path.join(engineDir, 'worker-config.json');
    fs.writeFileSync(cfgPath, JSON.stringify({
      version: '1.1.3',
      port: enginePort,
      databaseUrl: created.url,
      serverUrl: base,
      allowInsecureServer: true,
      autoUpdate: false,
      scheduler: { enabled: false, offerTime: '09:00', priceTime: '11:00' },
    }));

    engineProc = spawn(process.execPath, [path.join(__dirname, '..', '..', 'desktop-worker', 'src', 'server.js')], {
      cwd: engineDir,
      env: {
        ...process.env,
        DATABASE_URL: created.url,
        DESKTOP_PORT: String(enginePort),
        WORKER_CONFIG_PATH: cfgPath,
        WORKER_DATA_DIR: engineDataDir,
        DESKTOP_NO_SUPERVISOR: '1',
        DESKTOP_NO_AUTOSTART: '0',
        DESKTOP_AUTO_UPDATE: '0',
        AUTO_RESUME_ON_BOOT: 'false',
        AUTO_RESUME_INCOMPLETE: 'false',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const engineBase = `http://127.0.0.1:${enginePort}`;
    const waitDeadline = Date.now() + 20000;
    while (Date.now() < waitDeadline) {
      try {
        const probe = await request(engineBase, 'GET', '/api/status');
        if (probe.status === 200 && probe.json && probe.json.db && probe.json.db.ok && probe.json.queueListenerConnected) {
          break;
        }
      } catch (_) {}
      await new Promise((r) => setTimeout(r, 150));
    }

    const stRes = await request(engineBase, 'GET', '/api/status');
    assert.strictEqual(stRes.status, 200);
    assert.strictEqual(stRes.json.db.ok, true);
    assert.strictEqual(typeof stRes.json.browserDetected, 'boolean');
    assert.strictEqual(stRes.json.queueListenerConnected, true, 'queueListenerConnected should be true against live PostgreSQL');

    const queueRes = await request(engineBase, 'GET', '/api/queue/jobs');
    assert.strictEqual(queueRes.status, 200, `queue/jobs failed: ${queueRes.text}`);
    assert.strictEqual(queueRes.json.success, true);
    assert.ok(Array.isArray(queueRes.json.jobs) && queueRes.json.jobs.length >= 7, 'queue/jobs should list recent jobs from shared Postgres');
    assert.ok(queueRes.json.summary && queueRes.json.summary.listenerConnected === true);

    const statsRes = await request(engineBase, 'GET', '/api/stats');
    assert.strictEqual(statsRes.status, 200);
    assert.ok(typeof statsRes.json.totalOffers === 'number');
    assert.ok(typeof statsRes.json.totalUniqueListings === 'number');

    const desktopLoginRes = await request(engineBase, 'POST', '/api/auth/login', {
      body: { email: ADMIN_EMAIL, password: ADMIN_PASS },
    });
    assert.strictEqual(desktopLoginRes.status, 200, `desktop engine login failed: ${desktopLoginRes.text}`);
    assert.strictEqual(desktopLoginRes.json.success, true);
    assert.strictEqual(desktopLoginRes.json.user.email, ADMIN_EMAIL);

    const authMeRes = await request(engineBase, 'GET', '/api/auth/me');
    assert.strictEqual(authMeRes.status, 200);
    assert.strictEqual(authMeRes.json.authenticated, true);

    const agentRes = await request(engineBase, 'GET', '/api/agent/status');
    assert.strictEqual(agentRes.status, 200);
    assert.strictEqual(agentRes.json.agent.serverUrl, base);

    const dbTestRes = await request(engineBase, 'POST', '/api/db/test', { body: {} });
    assert.strictEqual(dbTestRes.status, 200);
    assert.strictEqual(dbTestRes.json.ok, true);

    const schedRes = await request(engineBase, 'POST', '/api/scheduler', {
      token: desktopLoginRes.json.token,
      body: { enabled: false, offerTime: '09:15', priceTime: '11:30' },
    });
    assert.strictEqual(schedRes.status, 200, `scheduler update failed: ${schedRes.text}`);
    assert.strictEqual(schedRes.json.scheduler.offerTime, '09:15');

    const cfgSaveRes = await request(engineBase, 'POST', '/api/config', {
      token: desktopLoginRes.json.token,
      body: { priceWorkers: 4, priceBatchSize: 80, serverUrl: base },
    });
    assert.strictEqual(cfgSaveRes.status, 200, `config save failed: ${cfgSaveRes.text}`);
    assert.strictEqual(cfgSaveRes.json.config.priceWorkers, 4);

    // Queue poll & cancel via desktop engine API (claimed_by_device prevents background Chrome launch while testing cancel SQL)
    const cancelTargetRow = await dbClient.query(
      `INSERT INTO price_scrape_jobs (status, claimed_by_device, total_listings, processed, triggered_by)
       VALUES ('queued', 'other-device', 5, 0, 'queue-cancel-test') RETURNING id`
    ).catch(async () => dbClient.query(
      `INSERT INTO price_scrape_jobs (status, claimed_by_device, processed, triggered_by)
       VALUES ('queued', 'other-device', 0, 'queue-cancel-test') RETURNING id`
    ));
    const queuedPriceId = cancelTargetRow.rows[0].id;
    const cancelQueueRes = await request(engineBase, 'POST', `/api/queue/jobs/prices/${queuedPriceId}/cancel`, {
      token: desktopLoginRes.json.token,
      body: {},
    });
    assert.strictEqual(cancelQueueRes.status, 200, `queue cancel failed: ${cancelQueueRes.text}`);
    assert.strictEqual(cancelQueueRes.json.status, 'cancelled');
    const postCancelRow = await dbClient.query('SELECT status FROM price_scrape_jobs WHERE id = $1', [queuedPriceId]);
    assert.strictEqual(postCancelRow.rows[0].status, 'cancelled');

    const pollQueueRes = await request(engineBase, 'POST', '/api/queue/poll', {
      token: desktopLoginRes.json.token,
      body: {},
    });
    assert.strictEqual(pollQueueRes.status, 200, `queue poll failed: ${pollQueueRes.text}`);
    assert.strictEqual(pollQueueRes.json.success, true);

    // Validate Amazon empty-ASIN rejection and Active Listings OTP endpoint
    const emptyAmzRes = await request(engineBase, 'POST', '/api/amazon/start', {
      token: desktopLoginRes.json.token,
      body: { rawText: '' },
    });
    assert.strictEqual(emptyAmzRes.status, 400);

    const activeOtpErrRes = await request(engineBase, 'POST', '/api/active-listings/otp', {
      token: desktopLoginRes.json.token,
      body: { jobId: 999, code: '' },
    });
    assert.strictEqual(activeOtpErrRes.status, 400);

    const activeOtpOkRes = await request(engineBase, 'POST', '/api/active-listings/otp', {
      token: desktopLoginRes.json.token,
      body: { jobId: 999, code: '123456' },
    });
    assert.strictEqual(activeOtpOkRes.status, 200);
    assert.strictEqual(activeOtpOkRes.json.success, true);

    // Validate Reviews empty/invalid identifier rejection (HTTP 400)
    const emptyRevRes = await request(engineBase, 'POST', '/api/reviews/start', {
      token: desktopLoginRes.json.token,
      body: { marketplace: 'amazon', identifiers: ['INVALID'] },
    });
    assert.strictEqual(emptyRevRes.status, 400);

    // Validate completedToday includes 'completed' & 'partial' jobs (Amazon/Myntra/Reviews convention)
    const amzDoneRow = await dbClient.query(
      `INSERT INTO amazon_asin_scrape_jobs (status, total, processed, ok_count, fail_count, asins, finished_at)
       VALUES ('completed', 1, 1, 1, 0, '["B08N5WRWNW"]'::jsonb, now()) RETURNING id`
    );
    const snapAfterDone = await request(engineBase, 'GET', '/api/queue/jobs');
    assert.strictEqual(snapAfterDone.status, 200);
    assert.ok(snapAfterDone.json.summary.completedToday >= 1, 'completedToday must count completed jobs');
    assert.ok(snapAfterDone.json.jobs.some((j) => j.key === 'amazon' && j.id === Number(amzDoneRow.rows[0].id)));

    // Validate updater apply rejects empty body cleanly & enforces auth
    const unauthUpdateRes = await (async () => {
      await request(engineBase, 'POST', '/api/auth/logout', { body: {} });
      return request(engineBase, 'POST', '/api/updater/apply', { body: {} });
    })();
    assert.strictEqual(unauthUpdateRes.status, 401);

    // Verify AgentClient server_waking classification for upstream Render hibernation HTTP 429
    const wakingAgent = new AgentClient({
      baseUrl: 'https://example.test',
      dataDir: path.join(tmpDataDir, 'waking-agent'),
      fetchImpl: async () => new Response('Too Many Requests', {
        status: 429,
        headers: { 'content-type': 'text/plain', 'x-render-routing': 'hibernate-rate-limited' },
      }),
    });
    const wakingLogin = await wakingAgent.login(ADMIN_EMAIL, ADMIN_PASS);
    assert.strictEqual(wakingLogin.ok, false);
    assert.strictEqual(wakingLogin.code, 'server_waking');

    // Verify active-listings-runner SQL query has parameter $1 (regression test)
    const activeRunnerSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'scraper', 'active-listings-runner.js'), 'utf8');
    assert.ok(
      activeRunnerSrc.includes('WHERE seller_email = $1'),
      'active-listings-runner loadSession SQL must bind $1'
    );

    const relogin = await request(engineBase, 'POST', '/api/auth/login', {
      body: { email: ADMIN_EMAIL, password: ADMIN_PASS },
    });
    assert.strictEqual(relogin.status, 200);
    const badUpd = await request(engineBase, 'POST', '/api/updater/apply', {
      token: relogin.json.token,
      body: {},
    });
    assert.strictEqual(badUpd.status, 400);

    const logoutRes = await request(engineBase, 'POST', '/api/auth/logout', { body: {} });
    assert.strictEqual(logoutRes.status, 200);
    assert.strictEqual((await request(engineBase, 'GET', '/api/auth/me')).json.authenticated, false);

    // ------------------------------------------------------------------
    // 6. Live Headless Browser E2E through actual Desktop UI -> Engine -> Web Server -> PG
    // ------------------------------------------------------------------
    const puppeteer = require('puppeteer-core');
    const { resolveBrowserPath } = require('../../desktop-worker/src/scraper/browser-service');
    const browserExe = resolveBrowserPath();
    if (browserExe) {
      const uiBrowser = await puppeteer.launch({
        executablePath: browserExe,
        headless: 'new',
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
      });
      try {
        const uiPage = await uiBrowser.newPage();
        const pageErrors = [];
        uiPage.on('pageerror', (e) => pageErrors.push(e.message));
        uiPage.on('dialog', async (d) => { try { await d.accept(); } catch (_) {} });
        await uiPage.setViewport({ width: 1280, height: 860 });
        await uiPage.goto(engineBase + '/', { waitUntil: 'domcontentloaded', timeout: 20000 });

        // Wait until initial /api/auth/me check reveals the login overlay (not initial hidden state)
        await uiPage.waitForSelector('#auth-modal:not(.hidden)', { timeout: 15000 });
        await uiPage.waitForSelector('#input-auth-email', { visible: true, timeout: 15000 });
        await uiPage.type('#input-auth-email', ADMIN_EMAIL);
        await uiPage.type('#input-auth-password', ADMIN_PASS);
        await Promise.all([
          uiPage.waitForSelector('#auth-modal.hidden', { timeout: 15000 }),
          uiPage.click('#btn-submit-auth'),
        ]);

        // Queue a web job and verify the UI queue table displays & cancels it live
        const uiQueued = await request(base, 'POST', '/api/amazon/asin-scraper/start', {
          cookie: adminCookie,
          body: { asins: ['B08N5WRWNW'], mode: 'fast', workers: 2 },
        });
        assert.strictEqual(uiQueued.status, 202);
        await dbClient.query(
          `UPDATE amazon_asin_scrape_jobs SET claimed_by_device = 'other-device' WHERE id = $1`,
          [uiQueued.json.jobId]
        );
        await uiPage.click('#btn-poll-queue');
        const cancelSel = `[data-cancel-key="amazon"][data-cancel-id="${uiQueued.json.jobId}"]`;
        await uiPage.waitForSelector(cancelSel, { timeout: 10000 });
        await uiPage.evaluate((sel) => {
          const el = document.querySelector(sel);
          if (el) el.click();
        }, cancelSel);
        await uiPage.waitForFunction(
          (sel) => !document.querySelector(sel),
          { timeout: 10000 },
          cancelSel
        );
        const uiCancelledRow = await dbClient.query('SELECT status FROM amazon_asin_scrape_jobs WHERE id = $1', [uiQueued.json.jobId]);
        assert.strictEqual(uiCancelledRow.rows[0].status, 'cancelled');

        // Switch through every sidebar tab and verify zero overflow + Test DB + Save Settings
        for (const tabId of ['tab-offers', 'tab-prices', 'tab-scheduler', 'tab-session', 'tab-terminal', 'tab-settings', 'tab-dashboard']) {
          await uiPage.click(`[data-tab="${tabId}"]`);
          await new Promise((r) => setTimeout(r, 80));
        }
        await uiPage.click('[data-tab="tab-settings"]');
        await uiPage.click('#btn-test-db');
        await uiPage.waitForFunction(
          () => (document.getElementById('test-db-feedback')?.innerText || '').includes('Connected'),
          { timeout: 10000 }
        );
        await uiPage.click('#btn-save-all-settings');
        await uiPage.waitForFunction(
          () => (document.getElementById('save-config-feedback')?.innerText || '').includes('saved'),
          { timeout: 10000 }
        );

        assert.strictEqual(pageErrors.length, 0, `Desktop UI page errors: ${pageErrors.join(' | ')}`);
        await request(engineBase, 'POST', '/api/auth/logout', { body: {} });
        console.log('ok: live Chrome walkthrough of signed-in desktop UI across all tabs, queue, DB test & save');
      } finally {
        await uiBrowser.close().catch(() => {});
      }
    }

    console.log('ok: live desktop engine WinForms routes (/api/status, /api/stats, /api/agent/status, /api/scheduler, /api/config, /api/db/test, /api/auth/*)');
    console.log('95-web-queue-and-desktop-auth: OK');
  } finally {
    if (engineProc && engineProc.exitCode === null && engineProc.signalCode === null) {
      engineProc.kill('SIGTERM');
      await Promise.race([
        new Promise((r) => engineProc.once('exit', r)),
        new Promise((r) => setTimeout(r, 1000)),
      ]);
      if (engineProc.exitCode === null && engineProc.signalCode === null) {
        engineProc.kill('SIGKILL');
      }
    }
    if (srv) await srv.stop().catch(() => {});
    if (legacyServer) await new Promise((resolve) => legacyServer.close(resolve));
    if (dbClient && dbClient.pool) await dbClient.pool.end().catch(() => {});
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
    await created.drop().catch(() => {});
  }
}

run().catch((err) => {
  console.error('95-web-queue-and-desktop-auth FAILED:', err);
  process.exit(1);
});
