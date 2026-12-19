'use strict';

/**
 * Desktop agent (Protocol §§8-9): cron-expr, secure store, cron-manager
 * remote schedule + run-once claims, queue claimer, agent client against
 * the real server routes, apply-grant, command executor, and marketplace
 * ensureSession against the fake marketplace with real headless Chrome.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const DESKTOP = path.join(ROOT, 'desktop-worker', 'src');

async function main() {
  delete process.env.NEON_AUTH_URL;
  if (!process.env.SESSION_SECRET) {
    process.env.SESSION_SECRET = 'test-session-secret-0123456789abcdef0123456789';
  }
  process.env.ALLOW_INSECURE_DESKTOP_API = 'true';

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-agent-test-'));
  process.env.WORKER_DATA_DIR = tmpRoot;

  // Own uniquely-named throwaway DB: this suite opens several pools (src +
  // desktop db-client) for a long run, and the runner's shared t_suite can
  // be reset by a concurrent suite run on the same machine.
  const { createTestDatabase } = require('../lib/test-db');
  const created = await createTestDatabase('desktop_agent30');
  process.env.DATABASE_URL = created.url;
  const dropDb = created.drop;

  const { startFakeMarketplace } = require('../lib/fake-marketplace');
  const fake = await startFakeMarketplace();
  process.env.MARKETPLACE_FAKE_BASE_URL = fake.url;

  try {
    // --- cron-expr -----------------------------------------------------------
    const cronExpr = require(path.join(DESKTOP, 'scheduler', 'cron-expr'));
    assert.strictEqual(cronExpr.isValidCron('0 9 * * *'), true);
    assert.strictEqual(cronExpr.isValidCron('*/15 0-23/2 1,15 * 1-5'), true);
    assert.strictEqual(cronExpr.isValidCron('61 9 * * *'), false);
    assert.strictEqual(cronExpr.isValidCron('0 9 * * 8'), false);
    assert.strictEqual(cronExpr.isValidCron('0 9 * *'), false);
    assert.strictEqual(cronExpr.isValidCron('0 9 * * * *'), false);
    assert.strictEqual(cronExpr.isValidCron('*/0 9 * * *'), false);
    assert.throws(() => cronExpr.parseCron('nope'));
    const parsed = cronExpr.parseCron('0 9 * * 7');
    assert.ok(parsed.dow.has(0), 'dow 7 normalizes to Sunday 0');

    // 2026-01-05 is a Monday. 09:00 IST = 03:30 UTC.
    const mondayNineIst = new Date(Date.UTC(2026, 0, 5, 3, 30, 0));
    assert.strictEqual(cronExpr.matches('0 9 * * 1', mondayNineIst, 'Asia/Kolkata'), true);
    assert.strictEqual(cronExpr.matches('0 9 * * 2', mondayNineIst, 'Asia/Kolkata'), false);
    assert.strictEqual(cronExpr.matches('0 9 * * *', mondayNineIst, 'Asia/Kolkata'), true);
    assert.strictEqual(cronExpr.matches('30 3 * * *', mondayNineIst, 'UTC'), true);
    // DOM/DOW OR rule: 15th OR Monday.
    assert.strictEqual(cronExpr.matches('0 9 15 * 1', new Date(Date.UTC(2026, 0, 15, 3, 30)), 'Asia/Kolkata'), true); // Thu 15th
    assert.strictEqual(cronExpr.matches('0 9 15 * 1', new Date(Date.UTC(2026, 0, 6, 3, 30)), 'Asia/Kolkata'), false); // Tue 6th

    const next = cronExpr.nextRun('0 9 * * 1-5', new Date(Date.UTC(2026, 0, 9, 4, 0)), 'Asia/Kolkata'); // Fri 09:30 IST → Mon 09:00 IST
    assert.ok(next, 'nextRun found');
    assert.strictEqual(next.toISOString(), '2026-01-12T03:30:00.000Z');
    console.log('ok: cron-expr parse/match/nextRun incl. timezone and DOM/DOW rule');

    // --- secure store ---------------------------------------------------------
    const { createSecureStore } = require(path.join(DESKTOP, 'agent', 'secure-store'));
    const store = createSecureStore({ dataDir: tmpRoot });
    store.save('agent-session', { token: 'fdw_secret-token-value', user: { email: 'a@b.c' } });
    const rawFile = fs.readFileSync(path.join(tmpRoot, 'agent-session.secure.json'), 'utf8');
    assert.ok(!rawFile.includes('fdw_secret-token-value'), 'secure store file must not contain plaintext token');
    assert.deepStrictEqual(store.load('agent-session'), { token: 'fdw_secret-token-value', user: { email: 'a@b.c' } });
    assert.strictEqual(store.load('missing-entry'), null);
    store.delete('agent-session');
    assert.strictEqual(store.load('agent-session'), null);
    console.log('ok: secure store roundtrip without plaintext at rest');

    // --- cron-manager remote schedule + claim ----------------------------------
    const workerConfigPath = path.join(ROOT, 'desktop-worker', 'worker-config.json');
    const configBefore = fs.existsSync(workerConfigPath) ? fs.readFileSync(workerConfigPath) : null;
    const cronManager = require(path.join(DESKTOP, 'scheduler', 'cron-manager'));
    try {
      const applied = cronManager.applyRemoteSchedule({
        version: 7,
        enabled: true,
        timezone: 'Asia/Kolkata',
        tasks: {
          offers: { enabled: true, time: '08:00', days: [1, 2, 3, 4, 5], cron: '0 8 * * 1-5' },
          prices: { enabled: true, time: '11:00', days: [0, 1, 2, 3, 4, 5, 6], cron: 'bogus cron' },
        },
      });
      assert.strictEqual(applied.version, 7);
      assert.strictEqual(cronManager.config.tasks.offers.time, '08:00');
      assert.strictEqual(cronManager.config.tasks.offers.cron, '0 8 * * 1-5');
      assert.strictEqual(cronManager.config.tasks.prices.cron, null, 'invalid remote cron ignored');
      const pub = cronManager.publicSchedule();
      assert.strictEqual(pub.tasks.offers.cron, '0 8 * * 1-5');
      assert.strictEqual(pub.tasks.prices.cron, null);

      // UI edit pushes to server with the applied base version.
      let pushed = null;
      cronManager.setRemoteSchedulePusher(async (payload) => {
        pushed = payload;
        return { version: 8 };
      });
      cronManager.updateConfig({ tasks: { prices: { time: '12:00' } } });
      await new Promise((r) => setImmediate(r));
      assert.ok(pushed, 'updateConfig pushed to server');
      assert.strictEqual(pushed.baseVersion, 7);
      assert.strictEqual(pushed.schedule.tasks.prices.time, '12:00');
      assert.strictEqual(cronManager.remoteScheduleVersion, 8);
      cronManager.setRemoteSchedulePusher(null);

      // computeDueTasks honours cron over time+days.
      const dueConfig = {
        enabled: true,
        timezone: 'Asia/Kolkata',
        tasks: { offers: { enabled: true, time: '23:59', days: [0], cron: '0 9 * * 1', lastRunDate: null } },
      };
      const due = cronManager.computeDueTasks(
        { ...dueConfig, tasks: { offers: dueConfig.tasks.offers, prices: { enabled: false }, recall: { enabled: false }, activeListings: { enabled: false }, amazon: { enabled: false }, myntra: { enabled: false }, reviews: { enabled: false } } },
        mondayNineIst
      );
      assert.deepStrictEqual(due, ['offers']);

      // Run-once claim: another device claimed today → skip without launching.
      let finishCalls = 0;
      cronManager.setScheduleRunClaimer({
        claim: async () => false,
        finish: async () => { finishCalls += 1; },
      }, 'test-device');
      const claim = await cronManager.claimRunToday('offers');
      assert.strictEqual(claim.claimed, false);
      cronManager.config.enabled = true;
      cronManager.config.tasks.offers.enabled = true;
      cronManager.config.tasks.offers.cron = null;
      cronManager.config.tasks.offers.days = [0, 1, 2, 3, 4, 5, 6];
      const nowParts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date());
      cronManager.config.tasks.offers.time = nowParts;
      cronManager.config.tasks.offers.lastRunDate = null;
      await cronManager.checkSchedule(new Date());
      assert.match(cronManager.config.tasks.offers.lastResult || '', /claimed by another desktop/);
      assert.strictEqual(finishCalls, 0);
      cronManager.setScheduleRunClaimer(null);
      console.log('ok: cron-manager remote schedule, push, cron due, run-once skip');
    } finally {
      if (configBefore) fs.writeFileSync(workerConfigPath, configBefore);
      else fs.rmSync(workerConfigPath, { force: true });
    }

    // --- apply-grant + command executor ---------------------------------------
    const { applyGrant } = require(path.join(DESKTOP, 'agent', 'apply-grant'));
    let dbUrlSeen = null;
    const savedCreds = [];
    let remoteScheduleSeen = null;
    const summary = applyGrant({
      database: { url: 'postgresql://u:p@db.internal:5432/app' },
      env: { RESEND_API_KEY: 're_test', EVIL_KEY: 'nope' },
      marketplaces: { flipkart: { email: 'fk@example.in', password: 'fk-pass', pricePhone: '9426279142' } },
      google: { serviceAccountJson: '{"type":"service_account"}', recallSheetId: 'sheet-1', recallSheetName: 'Flipkart' },
      schedule: { version: 3, enabled: true, timezone: 'Asia/Kolkata', tasks: {} },
    }, {
      env: {},
      db: { updateDatabaseUrl: (u) => { dbUrlSeen = u; } },
      cronManager: { applyRemoteSchedule: (s) => { remoteScheduleSeen = s; return { version: s.version }; } },
      saveMarketplaceCredentials: (name, creds) => savedCreds.push({ name, creds }),
      log: () => {},
    });
    assert.strictEqual(dbUrlSeen, 'postgresql://u:p@db.internal:5432/app');
    assert.strictEqual(summary.scheduleVersion, 3);
    assert.ok(savedCreds.some((s) => s.name === 'flipkart'));
    assert.strictEqual(remoteScheduleSeen.version, 3);
    console.log('ok: apply-grant writes env/db/credentials/schedule');

    const applyEnv = {};
    applyGrant({ env: { RESEND_API_KEY: 're_test', EVIL_KEY: 'nope', PRICE_DATABASE_URL: 'postgresql://x' } }, { env: applyEnv, log: () => {} });
    assert.strictEqual(applyEnv.RESEND_API_KEY, 're_test');
    assert.strictEqual(applyEnv.EVIL_KEY, undefined, 'non-allowlisted env never applied');

    const { executeCommand } = require(path.join(DESKTOP, 'agent', 'command-executor'));
    let manualTask = null;
    const execOk = await executeCommand({ command: 'run-task', payload: { task: 'prices' } }, {
      cronManager: { runTaskManually: async (task, by) => { manualTask = [task, by]; return { status: 'success' }; } },
      log: () => {},
    });
    assert.strictEqual(execOk.status, 'done');
    assert.deepStrictEqual(manualTask, ['prices', 'web-command']);
    const execUnknown = await executeCommand({ command: 'nuke', payload: {} }, { log: () => {} });
    assert.strictEqual(execUnknown.status, 'failed');
    const execSync = await executeCommand({ command: 'sync-grant', payload: {} }, {
      agentClient: { fetchGrant: async () => ({ grantVersion: 'abc' }) },
      applyRemoteGrant: () => {},
      log: () => {},
    });
    assert.strictEqual(execSync.status, 'done');
    console.log('ok: command executor run-task/sync-grant/unknown');

    // --- queue claimer (fake db/workers) ----------------------------------------
    const { createQueueClaimer } = require(path.join(DESKTOP, 'queue', 'queue-claimer'));
    const queries = [];
    const ran = [];
    const fakeWorker = (key) => ({ isRunning: false, run: async (args) => { ran.push({ key, args }); } });
    const workers = {
      offers: fakeWorker('offers'), prices: fakeWorker('prices'), recall: fakeWorker('recall'),
      activeListings: fakeWorker('activeListings'), amazon: fakeWorker('amazon'),
      reviews: fakeWorker('reviews'), myntra: fakeWorker('myntra'),
    };
    const claimer = createQueueClaimer({
      deviceId: 'device-1',
      log: () => {},
      workers,
      db: {
        query: async (sql, params) => {
          queries.push({ sql, params });
          if (/FROM scrape_jobs/i.test(sql) && /UPDATE scrape_jobs/i.test(sql)) return { rows: [{ id: 42, triggered_by: 'web' }] };
          return { rows: [] };
        },
      },
    });
    await claimer.checkPendingJobs();
    const claimSql = queries.map((q) => q.sql).join('\n');
    assert.match(claimSql, /claimed_by_device/);
    assert.match(claimSql, /FOR UPDATE SKIP LOCKED/);
    assert.strictEqual(ran.length, 1);
    assert.strictEqual(ran[0].key, 'offers');
    assert.strictEqual(ran[0].args.existingJobId, 42);

    const orphanClaimer = createQueueClaimer({
      deviceId: 'device-1',
      log: () => {},
      workers,
      db: { query: async (sql) => (/UPDATE scrape_jobs\s/.test(sql) ? { rows: [{ id: 7 }] } : { rows: [] }) },
    });
    assert.strictEqual(await orphanClaimer.requeueOrphans(), 1);
    console.log('ok: queue claimer stamps device, skips locked, requeues orphans');

    // --- agent client against the real server routes --------------------------
    const express = require('express');
    const srcDb = require(path.join(ROOT, 'src', 'db'));
    await srcDb.ensureAppSchema();
    const srcAuth = require(path.join(ROOT, 'src', 'utils', 'auth'));
    const srcStore = require(path.join(ROOT, 'src', 'utils', 'desktopStore'));
    await srcStore.ensureDesktopSchema();
    const suffix = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6)}`;
    const adminEmail = `agent30-${suffix}@test.local`;
    const admin = await srcAuth.createUser({ name: 'Agent30 Admin', email: adminEmail, password: 'AdminPass123!', role: 'admin' });

    const serverApp = express();
    serverApp.use(express.json());
    serverApp.use('/api/desktop', require(path.join(ROOT, 'src', 'routes', 'desktop')));
    const server = serverApp.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const serverUrl = `http://127.0.0.1:${server.address().port}`;

    const { AgentClient } = require(path.join(DESKTOP, 'agent', 'agent-client'));
    const agentData = path.join(tmpRoot, 'agent-data');
    const client = new AgentClient({ baseUrl: serverUrl, dataDir: agentData, log: () => {} });
    client.setStatusProvider(async () => ({ appVersion: '1.0.0', workers: {} }));

    const events = [];
    let grantSeen = null;
    const commandsSeen = [];
    client.on('state', (s) => events.push(s));
    client.on('grant', (g) => { grantSeen = g; });
    client.on('command', (c) => commandsSeen.push(c));

    let loginRes = await client.login(adminEmail, 'WrongPass123!');
    assert.strictEqual(loginRes.ok, false);

    loginRes = await client.login(adminEmail, 'AdminPass123!');
    assert.strictEqual(loginRes.ok, true);
    assert.strictEqual(client.state, 'connected');
    assert.ok(grantSeen && grantSeen.features.agentProtocol === 1);
    const firstToken = client.token;
    assert.ok(firstToken.startsWith('fdw_'));

    const rawSession = fs.readFileSync(path.join(agentData, 'agent-session.secure.json'), 'utf8');
    assert.ok(!rawSession.includes(firstToken), 'agent token must be encrypted at rest');
    const secondClient = new AgentClient({ baseUrl: serverUrl, dataDir: agentData, log: () => {} });
    assert.strictEqual(secondClient.deviceId, client.deviceId, 'deviceId is stable per install');

    // Server command → heartbeat delivery → result report.
    const commandId = await srcStore.createCommand({
      deviceId: client.deviceId, command: 'sync-grant', payload: {}, createdBy: admin.id,
    });
    await client.heartbeat();
    assert.strictEqual(commandsSeen.length, 1);
    assert.strictEqual(commandsSeen[0].id, commandId);
    await client.reportCommandResult(commandId, 'done', { ok: true });
    const commands = await srcStore.listCommands(5);
    assert.strictEqual(commands.find((c) => Number(c.id) === Number(commandId)).status, 'done');

    // Schedule push conflict surfaces the server 409.
    let pushErr = null;
    try {
      await client.pushSchedule({ baseVersion: 424242, schedule: grantSeen.schedule });
    } catch (err) {
      pushErr = err;
    }
    assert.ok(pushErr && pushErr.status === 409, 'stale schedule push must conflict');

    // Sliding rotation: shrink server-side TTL, heartbeat rotates the token.
    await srcDb.query(`UPDATE desktop_devices SET token_expires_at = now() + interval '10 days' WHERE device_id = $1`, [client.deviceId]);
    await client.heartbeat();
    assert.notStrictEqual(client.token, firstToken, 'token rotated inside refresh window');

    await client.logout();
    assert.strictEqual(client.state, 'signed-out');
    const afterLogout = await fetch(`${serverUrl}/api/desktop/grant`, {
      headers: { Authorization: `Bearer ${firstToken}` },
    });
    assert.strictEqual(afterLogout.status, 401);
    console.log('ok: agent client login/grant/heartbeat/command/rotate/logout vs real server');
    client.stop();
    server.close();

    // --- marketplace-auth against the fake marketplace (real Chrome) ----------
    const browserService = require(path.join(DESKTOP, 'scraper', 'browser-service'));
    const browserPath = browserService.resolveBrowserPath();
    assert.ok(browserPath && fs.existsSync(browserPath), `Chrome required for marketplace tests (resolved: ${browserPath})`);

    const marketplaceAuth = require(path.join(DESKTOP, 'auth', 'marketplace-auth'));
    const desktopDb = require(path.join(DESKTOP, 'db', 'db-client'));
    await marketplaceAuth.clearSession('fake').catch(() => {});

    const notes = [];
    const notify = (m) => notes.push(String(m));
    const auto = await marketplaceAuth.ensureSession({
      marketplace: 'fake', headless: true, allowManual: false,
      credentials: { email: fake.username, password: fake.password },
      notify,
    });
    assert.strictEqual(auto.ok, true, `fake auto login failed: ${JSON.stringify(auto)} notes=${notes.join(' | ')}`);
    assert.strictEqual(auto.method, 'auto');
    assert.ok(auto.cookieCount >= 1);
    const statusAfterAuto = await marketplaceAuth.getSessionStatus('fake');
    assert.strictEqual(statusAfterAuto.state, 'valid');
    assert.strictEqual(statusAfterAuto.method, 'auto');

    const validated = await marketplaceAuth.validateSession('fake', { notify });
    assert.strictEqual(validated.ok, true);
    assert.strictEqual(validated.method, 'cookies');
    console.log('ok: marketplace ensureSession auto login + cookie validate (fake, Chrome)');

    await marketplaceAuth.clearSession('fake');
    const wrong = await marketplaceAuth.ensureSession({
      marketplace: 'fake', headless: true, allowManual: false,
      credentials: { email: fake.username, password: 'wrong-password' },
      notify,
    });
    assert.strictEqual(wrong.ok, false);
    const failStatus = await marketplaceAuth.getSessionStatus('fake');
    assert.ok(failStatus.failCount >= 1, 'failure recorded');
    assert.ok(failStatus.nextAttemptAt && new Date(failStatus.nextAttemptAt).getTime() > Date.now(), 'cool-down set');

    const duringCooldown = await marketplaceAuth.ensureSession({
      marketplace: 'fake', headless: true, allowManual: false,
      credentials: { email: fake.username, password: fake.password },
      notify,
    });
    assert.strictEqual(duringCooldown.ok, false, 'cool-down blocks immediate auto retry');
    console.log('ok: marketplace auto-login failure cool-down (1h) enforced');

    await marketplaceAuth.clearSession('fake').catch(() => {});
    await srcDb.query(`DELETE FROM users WHERE email = $1`, [adminEmail]).catch(() => {});
    await desktopDb.pool.end().catch(() => {});
    await srcDb.pool.end().catch(() => {});
    console.log('30-desktop-agent: OK');
  } finally {
    await fake.close().catch(() => {});
    if (dropDb) await dropDb().catch(() => {});
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error('30-desktop-agent failed:', err && err.stack ? err.stack : err);
    process.exit(1);
  }
);
