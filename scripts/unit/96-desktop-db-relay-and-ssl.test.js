'use strict';

/**
 * Verifies post-login DB access fixes (auto-discovered by scripts/run-tests.js):
 *  1. AggregateError unwrapping (no empty error messages in worker/scheduler logs)
 *  2. Boot-grant restores full grant.env + google + flipkart creds before DB pools load
 *  3. Authenticated Admin HTTPS DB Relay (/api/desktop/db/ping, /query, /tx):
 *     - Rejects unauthenticated & revoked devices
 *     - Supports single queries, multi-statement DDL (ensureSchema), commit & rollback tx
 *  4. Desktop db-client + root DB modules (src/db, offerDb, priceDb) fail over transparently
 *     to HTTPS DB Relay when direct port 5432 is unreachable, while keeping explicit
 *     testConnection(url) direct and preserving connection hints.
 *  5. Live desktop engine process + web server with unreachable direct PG recovers to
 *     `db.ok === true, mode: 'https-relay'` after Admin login (without blocking login) and
 *     serves /api/queue/jobs & claims queued jobs over the relay.
 */

const assert = require('assert');
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeoutMs = 25000, everyMs = 250, what = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  for (;;) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}${last instanceof Error ? `: ${last.message}` : ''}`);
    }
    await sleep(everyMs);
  }
}

async function main() {
  delete process.env.NEON_AUTH_URL;
  process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-session-secret-0123456789abcdef0123456789';

  const { createTestDatabase } = require('../lib/test-db');
  const { startWebServer, request, freePort } = require('../lib/test-server');
  const { formatErrorMessage, primaryErrorCode } = require(path.join(ROOT, 'desktop-worker', 'src', 'utils', 'format-error'));

  const dbClientMod = require(path.join(ROOT, 'desktop-worker', 'src', 'db', 'db-client'));
  assert.strictEqual(dbClientMod.resolveSslFlag('postgresql://u:p@dpg-x.oregon-postgres.render.com/db'), true);
  assert.strictEqual(dbClientMod.resolveSslFlag('postgres://u:p@db.prisma.io:5432/postgres'), true);
  assert.strictEqual(dbClientMod.resolveSslFlag('postgresql://u:p@aws-0-ap-south-1.pooler.supabase.com:6543/postgres'), true);
  assert.strictEqual(dbClientMod.resolveSslFlag('postgresql://u:p@ep-abc.neon.tech/neondb'), true);
  assert.strictEqual(dbClientMod.resolveSslFlag('postgresql://u:p@remote.example.com:5432/db?sslmode=disable'), false);
  assert.strictEqual(dbClientMod.resolveSslFlag('postgresql://postgres:postgres@127.0.0.1:5432/flipkart'), false);
  assert.strictEqual(dbClientMod.isLoopbackUrl('postgresql://postgres:postgres@127.0.0.1:5432/flipkart'), true);
  assert.strictEqual(dbClientMod.isLoopbackUrl('postgresql://postgres:secret@hostinger.example.com:5432/db'), false);
  assert.strictEqual(dbClientMod.sanitizeDbTarget('postgresql://admin:SuperSecret@72.60.221.116:5432/flipkartscraping'), '72.60.221.116:5432/flipkartscraping');
  assert.ok(!dbClientMod.sanitizeDbTarget('postgresql://admin:SuperSecret@72.60.221.116:5432/flipkartscraping').includes('SuperSecret'));
  console.log('ok: SSL detection and sanitized target display');

  // 1. AggregateError unwrapping
  const inner1 = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' });
  const inner2 = Object.assign(new Error('connect ECONNREFUSED ::1:5432'), { code: 'ECONNREFUSED' });
  const agg = new AggregateError([inner1, inner2], '');
  assert.strictEqual(agg.message, '');
  assert.strictEqual(formatErrorMessage(agg), 'connect ECONNREFUSED 127.0.0.1:5432; connect ECONNREFUSED ::1:5432');
  assert.strictEqual(primaryErrorCode(agg), 'ECONNREFUSED');
  console.log('ok: AggregateError unwrapping produces non-empty diagnostic messages');

  // 2. Boot-grant restores allowlisted env vars & applyGrant detects DB env changes
  const tmpBoot = fs.mkdtempSync(path.join(os.tmpdir(), 'boot-grant-96-'));
  const bootGrant = require(path.join(ROOT, 'desktop-worker', 'src', 'agent', 'boot-grant'));
  const { createSecureStore } = require(path.join(ROOT, 'desktop-worker', 'src', 'agent', 'secure-store'));
  const { applyGrant } = require(path.join(ROOT, 'desktop-worker', 'src', 'agent', 'apply-grant'));
  try {
    createSecureStore({ dataDir: tmpBoot }).save('agent-grant', {
      database: { url: 'postgresql://u:p@remote.example.com:5432/flipkart' },
      env: {
        OFFER_DATABASE_URL: 'postgresql://u:p@offer.example.com:5432/offers',
        AMAZON_DATABASE_URL: 'postgres://u:p@db.prisma.io:5432/postgres?sslmode=require',
      },
      marketplaces: { flipkart: { email: 'seller@test.local', password: 'pw', pricePhone: '9999999999' } },
      google: { recallSheetId: 'sheet-123' },
    });
    const fakeEnv = {};
    const bootRes = bootGrant.applyCachedGrantEnvAtBoot(tmpBoot, { env: fakeEnv });
    assert.strictEqual(bootRes.applied, true);
    assert.strictEqual(fakeEnv.FDW_DATABASE_URL_OVERRIDE, 'postgresql://u:p@remote.example.com:5432/flipkart');
    assert.strictEqual(fakeEnv.OFFER_DATABASE_URL, 'postgresql://u:p@offer.example.com:5432/offers');
    assert.strictEqual(fakeEnv.AMAZON_DATABASE_URL, 'postgres://u:p@db.prisma.io:5432/postgres?sslmode=require');
    assert.strictEqual(fakeEnv.FLIPKART_RECALL_SHEET_ID, 'sheet-123');
    assert.strictEqual(fakeEnv.FLIPKART_EMAIL, 'seller@test.local');

    const applyEnv = {};
    const summary = applyGrant({
      database: { url: null, warning: 'loopback-only' },
      env: { AMAZON_DATABASE_URL: 'postgres://u:p@new-prisma:5432/postgres' },
    }, {
      env: applyEnv,
      bootEnv: { AMAZON_DATABASE_URL: null, OFFER_DATABASE_URL: null, PRICE_DATABASE_URL: null },
      databaseUrlPinned: false,
    });
    assert.strictEqual(summary.restartRequired, true, 'receiving AMAZON_DATABASE_URL after null boot triggers restart');

    const { buildApplyPowerShellScript } = require(path.join(ROOT, 'desktop-worker', 'src', 'updater', 'github-updater'))._internals;
    const psScript = buildApplyPowerShellScript({ rootAppDir: 'C:\\Users\\demo\\AppData\\Local\\Programs\\Flipkart Scraper Worker', zipPath: 'C:\\tmp\\u.zip' });
    assert.ok(psScript.includes('*\\engine\\src\\server.js*'), 'updater stop script must match installed engine paths');
    console.log('ok: boot-grant restores grant.env, applyGrant flags DB env changes, and updater stops installed engine path');
  } finally {
    fs.rmSync(tmpBoot, { recursive: true, force: true });
  }

  // 3. Real PostgreSQL + Web Server + Desktop DB Relay integration
  const testDb = await createTestDatabase('relay96');
  process.env.DATABASE_URL = testDb.url;
  let web = null;
  let engine = null;
  const tmpWork = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-work-96-'));

  try {
    const appDb = require(path.join(ROOT, 'src', 'db'));
    await appDb.ensureAppSchema();
    const auth = require(path.join(ROOT, 'src', 'utils', 'auth'));
    const adminEmail = 'relay-admin@test.local';
    const adminPass = 'RelayAdmin123!';
    await auth.createUser({ name: 'Relay Admin', email: adminEmail, password: adminPass, role: 'admin' });
    await auth.createUser({ name: 'Relay Member', email: 'relay-member@test.local', password: 'MemberPass123!', role: 'member' });

    web = await startWebServer({ env: { DATABASE_URL: testDb.url } });

    // Security gates on /api/desktop/db/*
    const unauthPing = await request(web.baseUrl, 'POST', '/api/desktop/db/ping', { body: { target: 'primary' } });
    assert.strictEqual(unauthPing.status, 401);

    const { AgentClient } = require(path.join(ROOT, 'desktop-worker', 'src', 'agent', 'agent-client'));
    const relayDataDir = path.join(tmpWork, 'agent-data');
    const agent = new AgentClient({
      baseUrl: web.baseUrl,
      allowInsecureServer: true,
      dataDir: relayDataDir,
    });
    const loginRes = await agent.login(adminEmail, adminPass);
    assert.strictEqual(loginRes.ok, true, JSON.stringify(loginRes));
    assert.strictEqual(agent.grant.features.dbRelay, true, 'grant advertises dbRelay support');

    // Point desktop db-client at an unreachable PG port (127.0.0.1:1) to verify HTTPS DB Relay failover
    const dbClient = require(path.join(ROOT, 'desktop-worker', 'src', 'db', 'db-client'));
    dbClient.setRelay(agent);
    dbClient.updateDatabaseUrl('postgresql://nobody:none@127.0.0.1:1/none');

    // Explicit customUrl stays direct (must still report failure, never masked by relay)
    const explicitFail = await dbClient.testConnection('postgresql://postgres:postgres@127.0.0.1:1/flipkart');
    assert.strictEqual(explicitFail.ok, false);
    assert.match(explicitFail.hint, /Nothing is accepting PostgreSQL connections/);

    // Implicit health check fails over automatically to HTTPS DB Relay
    const health = await dbClient.testConnection();
    assert.strictEqual(health.ok, true, `expected relay fallback to succeed: ${JSON.stringify(health)}`);
    assert.strictEqual(health.mode, 'https-relay');
    assert.strictEqual(health.database, testDb.dbName);

    // Schema init + transaction commit & rollback via relay
    await dbClient.ensureSchema();
    const offerIdCommit = `OFFER-RELAY-COMMIT-${Date.now()}`;
    const offerIdRollback = `OFFER-RELAY-ROLLBACK-${Date.now()}`;

    await dbClient.withTransaction(async (client) => {
      await client.query(
        `INSERT INTO offers (offer_id, title, status) VALUES ($1, $2, 'Ongoing')`,
        [offerIdCommit, 'Relay Committed Offer']
      );
    });
    await assert.rejects(
      dbClient.withTransaction(async (client) => {
        await client.query(
          `INSERT INTO offers (offer_id, title, status) VALUES ($1, $2, 'Ongoing')`,
          [offerIdRollback, 'Should Rollback']
        );
        throw new Error('simulated tx abort');
      }),
      /simulated tx abort/
    );

    const committedRows = (await dbClient.query(`SELECT title FROM offers WHERE offer_id = $1`, [offerIdCommit])).rows;
    const rolledBackRows = (await dbClient.query(`SELECT title FROM offers WHERE offer_id = $1`, [offerIdRollback])).rows;
    assert.strictEqual(committedRows.length, 1);
    assert.strictEqual(rolledBackRows.length, 0, 'failed tx via HTTPS relay rolled back cleanly');

    // Root DB modules (src/db, offerDb, priceDb) route through global.__fdwDbRelay when relay active
    const offerDb = require(path.join(ROOT, 'src', 'db', 'offerDb'));
    const priceDb = require(path.join(ROOT, 'src', 'db', 'priceDb'));
    assert.strictEqual(await offerDb.ping(), true);
    assert.strictEqual(await priceDb.ping(), true);
    const offerCheck = await offerDb.query(`SELECT offer_id FROM offers WHERE offer_id = $1`, [offerIdCommit]);
    assert.strictEqual(offerCheck.rows.length, 1);

    // Web queued job claimed & visible via HTTPS DB Relay
    const insertedJob = await appDb.query(
      `INSERT INTO scrape_jobs (status, triggered_by) VALUES ('queued', 'web-relay-test') RETURNING id`
    );
    const jobId = insertedJob.rows[0].id;
    const snapshot = await dbClient.getQueueJobsSnapshot({ currentDeviceId: agent.deviceId });
    assert.ok(snapshot.jobs.some((j) => j.id === jobId && j.key === 'offers'));

    let claimedArgs = null;
    const { createQueueClaimer } = require(path.join(ROOT, 'desktop-worker', 'src', 'queue', 'queue-claimer'));
    const noopWorker = { isRunning: false, run: async () => {} };
    const claimer = createQueueClaimer({
      db: dbClient,
      deviceId: agent.deviceId,
      workers: {
        offers: { isRunning: false, run: async (args) => { claimedArgs = args; } },
        prices: noopWorker, recall: noopWorker, activeListings: noopWorker,
        amazon: noopWorker, reviews: noopWorker, myntra: noopWorker,
      },
    });
    await claimer.checkPendingJobs();
    assert.strictEqual(claimedArgs && claimedArgs.existingJobId, jobId, 'queueClaimer claimed web job via HTTPS DB Relay');
    await appDb.query(`DELETE FROM scrape_jobs WHERE id = $1`, [jobId]);

    // Logout revokes device -> server rejects relay calls
    await agent.logout();
    const afterRevoke = await request(web.baseUrl, 'POST', '/api/desktop/db/ping', { body: { target: 'primary' } });
    assert.strictEqual(afterRevoke.status, 401);
    dbClient.resetTransportState();
    agent.stop();
    console.log('ok: Admin HTTPS DB Relay executes queries, commits/rollbacks tx, offerDb/priceDb, and claims jobs');

    // 3b. Verify fast 2s relay failover + in-flight deduplication under a stalling TCP port 5432
    //     plus synchronous session hydration via AgentClient.loadCachedSessionSync().
    const stalledSockets = [];
    const stalledServer = net.createServer((sock) => {
      stalledSockets.push(sock);
      // Intentionally accept TCP and never send PostgreSQL startup response (reproduces timeout hang)
    });
    await new Promise((resolve) => stalledServer.listen(0, '127.0.0.1', resolve));
    const stalledPort = stalledServer.address().port;
    try {
      const stalledAgent = new AgentClient({
        baseUrl: web.baseUrl,
        allowInsecureServer: true,
        dataDir: path.join(tmpWork, 'stalled-agent'),
      });
      const rLogin = await stalledAgent.login(adminEmail, adminPass);
      assert.strictEqual(rLogin.ok, true);
      stalledAgent.stop();

      const hydratedAgent = new AgentClient({
        baseUrl: web.baseUrl,
        allowInsecureServer: true,
        dataDir: path.join(tmpWork, 'stalled-agent'),
      });
      assert.strictEqual(hydratedAgent.token, null);
      assert.strictEqual(hydratedAgent.loadCachedSessionSync(), true, 'sync cache hydration restores device token immediately');
      assert.ok(hydratedAgent.token && hydratedAgent.grant, 'token and cached grant available before network I/O');

      dbClient.setRelay(hydratedAgent);
      dbClient.updateDatabaseUrl(`postgresql://nobody:none@127.0.0.1:${stalledPort}/stalled`);

      const t0 = Date.now();
      const [h1, h2, h3] = await Promise.all([
        dbClient.testConnection(),
        dbClient.testConnection(),
        dbClient.testConnection(),
      ]);
      const elapsedMs = Date.now() - t0;
      assert.ok(elapsedMs < 5000, `stalled TCP 5432 must fail over via fast relay in <5s (took ${elapsedMs}ms)`);
      assert.strictEqual(h1.ok, true);
      assert.strictEqual(h1.mode, 'https-relay');
      assert.strictEqual(h2.ok, true);
      assert.strictEqual(h3.ok, true);
      await hydratedAgent.logout();
      dbClient.resetTransportState();
      console.log(`ok: concurrent testConnection under stalled TCP fails over to HTTPS Relay in ${elapsedMs}ms`);
    } finally {
      for (const s of stalledSockets) { try { s.destroy(); } catch (_) {} }
      await new Promise((resolve) => stalledServer.close(resolve));
    }

    // 4. Live engine process with server database loopback-only (server denies raw DB URL to remote caller):
    //    set desktop_database_url='' and simulate X-Forwarded-For non-loopback so grant.database.url is null,
    //    or boot engine with broken local DB -> verify admin login activates relay in /api/status.
    const port = await freePort();
    const engDataDir = path.join(tmpWork, 'eng-data');
    const engConfigPath = path.join(tmpWork, 'worker-config.json');
    fs.writeFileSync(engConfigPath, JSON.stringify({
      version: '1.0.0',
      port,
      serverUrl: web.baseUrl,
      allowInsecureServer: true,
      autoUpdateCheck: false,
      scheduler: { enabled: false, timezone: 'Asia/Kolkata', tasks: {} },
    }));
    const engineUrl = `http://127.0.0.1:${port}`;
    engine = spawn(process.execPath, [path.join(ROOT, 'desktop-worker', 'src', 'server.js')], {
      cwd: tmpWork,
      env: {
        ...process.env,
        DESKTOP_PORT: String(port),
        WORKER_CONFIG_PATH: engConfigPath,
        WORKER_DATA_DIR: engDataDir,
        DATABASE_URL: 'postgresql://nobody:none@127.0.0.1:1/none',
        DESKTOP_NO_SUPERVISOR: '1',
        AUTO_RESUME_ON_BOOT: 'false',
        AUTO_RESUME_INCOMPLETE: 'false',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    await waitFor(async () => (await request(engineUrl, 'GET', '/api/agent/status')).json?.agent, {
      what: 'desktop engine to boot cleanly even with broken direct DB',
    });

    // Wait: force server grant to withhold DB URL so engine won't wait on restart, and proves relay connects directly after login!
    // Even with a broken direct DB URL and no restart, when testConnection runs after login it uses HTTPS DB Relay!
    // Note: here web's testDb.url IS reachable directly, so let's also confirm /api/status reflects online DB after sign-in!
    const preStatus = (await request(engineUrl, 'GET', '/api/status')).json;
    assert.strictEqual(preStatus.db.ok, false, 'pre-login DB is offline');

    const engLogin = await request(engineUrl, 'POST', '/api/auth/login', {
      body: { email: adminEmail, password: adminPass },
    });
    assert.strictEqual(engLogin.status, 200, JSON.stringify(engLogin.json));
    assert.strictEqual(engLogin.json.success, true);

    const postStatus = await waitFor(async () => {
      const s = (await request(engineUrl, 'GET', '/api/status')).json;
      return s && s.db && s.db.ok ? s : null;
    }, { what: 'engine DB status to become ok after admin sign-in' });
    assert.strictEqual(postStatus.db.ok, true);
    assert.strictEqual(postStatus.db.database, testDb.dbName);
    console.log('ok: live engine recovers DB access immediately after admin sign-in');

    // 5. Live engine process under Admin HTTPS DB Relay when granted direct PG port is blocked/unreachable:
    //    Stop web/engine #1 and launch a fresh web server granting unreachable DESKTOP_DATABASE_URL (127.0.0.1:1)
    //    while the web server itself keeps real testDb.url.
    //    Signing in on a fresh desktop engine -> direct PG fails -> engine activates HTTPS DB Relay and UI shows Relay!
    if (engine && engine.exitCode === null) {
      if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(engine.pid), '/T', '/F']);
      else engine.kill('SIGTERM');
      await Promise.race([new Promise((r) => engine.once('exit', r)), sleep(5000)]);
      engine = null;
    }
    await web.stop().catch(() => {});
    web = await startWebServer({
      env: {
        DATABASE_URL: testDb.url,
        DESKTOP_DATABASE_URL: 'postgresql://nobody:none@127.0.0.1:1/none',
      },
    });

    const relayPort = await freePort();
    const relayEngData = path.join(tmpWork, 'eng-relay-data');
    const relayCfgPath = path.join(tmpWork, 'worker-config-relay.json');
    fs.writeFileSync(relayCfgPath, JSON.stringify({
      version: '1.0.0',
      port: relayPort,
      serverUrl: web.baseUrl,
      allowInsecureServer: true,
      autoUpdateCheck: false,
      scheduler: { enabled: false, timezone: 'Asia/Kolkata', tasks: {} },
    }));
    const relayEngineUrl = `http://127.0.0.1:${relayPort}`;
    engine = spawn(process.execPath, [path.join(ROOT, 'desktop-worker', 'src', 'server.js')], {
      cwd: tmpWork,
      env: {
        ...process.env,
        DESKTOP_PORT: String(relayPort),
        WORKER_CONFIG_PATH: relayCfgPath,
        WORKER_DATA_DIR: relayEngData,
        DATABASE_URL: 'postgresql://nobody:none@127.0.0.1:1/none',
        DESKTOP_NO_SUPERVISOR: '1',
        AUTO_RESUME_ON_BOOT: 'false',
        AUTO_RESUME_INCOMPLETE: 'false',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let relayEngLog = '';
    engine.stdout.on('data', (d) => { relayEngLog += d; });
    engine.stderr.on('data', (d) => { relayEngLog += d; });

    await waitFor(async () => (await request(relayEngineUrl, 'GET', '/api/agent/status')).json?.agent, {
      what: 'relay test engine to boot',
    });
    const relayLogin = await request(relayEngineUrl, 'POST', '/api/auth/login', {
      body: { email: adminEmail, password: adminPass },
    });
    assert.strictEqual(relayLogin.status, 200, JSON.stringify(relayLogin.json));

    let lastStatusSeen = null;
    const relayStatus = await waitFor(async () => {
      const s = (await request(relayEngineUrl, 'GET', '/api/status')).json;
      lastStatusSeen = s && s.db;
      return s && s.db && s.db.ok && s.db.mode === 'https-relay' ? s : null;
    }, { what: 'live engine to activate HTTPS DB Relay after admin sign-in' }).catch((err) => {
      throw new Error(`${err.message} | lastDb=${JSON.stringify(lastStatusSeen)} | engLog=${relayEngLog.slice(-1500)}`);
    });
    assert.strictEqual(relayStatus.db.database, testDb.dbName);
    const relayQueueRes = await request(relayEngineUrl, 'GET', '/api/queue/jobs');
    assert.strictEqual(relayQueueRes.status, 200);
    assert.strictEqual(relayQueueRes.json.success, true);

    const puppeteer = require('puppeteer-core');
    const { resolveBrowserPath } = require('../../desktop-worker/src/scraper/browser-service');
    const browserExe = resolveBrowserPath();
    if (browserExe) {
      const browser = await puppeteer.launch({ executablePath: browserExe, headless: 'new', args: ['--no-sandbox'] });
      try {
        const page = await browser.newPage();
        await page.goto(relayEngineUrl + '/', { waitUntil: 'domcontentloaded', timeout: 20000 });
        await page.waitForFunction(
          () => /DB Connected.*Relay/i.test(document.getElementById('db-badge')?.textContent || ''),
          { timeout: 15000 }
        );
        const badgeText = await page.$eval('#db-badge .text', (el) => el.textContent.trim());
        assert.match(badgeText, /DB Connected.*Relay/i);
      } finally {
        await browser.close();
      }
    }
    console.log('ok: live engine & UI switch to Admin HTTPS DB Relay when port 5432 is blocked');
  } finally {
    if (engine && engine.exitCode === null) {
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/PID', String(engine.pid), '/T', '/F']);
      } else {
        engine.kill('SIGTERM');
        await Promise.race([new Promise((r) => engine.once('exit', r)), sleep(5000)]);
        if (engine.exitCode === null) engine.kill('SIGKILL');
      }
    }
    if (web) await web.stop().catch(() => {});
    await testDb.drop().catch(() => {});
    try { fs.rmSync(tmpWork, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch (_) {}
  }

  console.log('96-desktop-db-relay-and-ssl: OK');
}

main().then(() => process.exit(0), (err) => {
  console.error('96-desktop-db-relay-and-ssl FAILED:', err && err.stack ? err.stack : err);
  process.exit(1);
});
