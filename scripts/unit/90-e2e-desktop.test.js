'use strict';

/**
 * End to end, with real processes: the web app, and the desktop engine started the way the shell starts it
 * (through its supervisor). Only the marketplaces are absent.
 *
 *   admin signs in on the desktop  →  server grants database + marketplace login + schedule
 *   engine restarts itself onto the granted database (no manual configuration)
 *   web console edits the schedule  →  desktop receives it   (and the other way round)
 *   web console queues a command    →  desktop runs it on its next heartbeat and reports back
 *   non-admins, wrong passwords and revoked devices are turned away with the right message
 *
 * The marketplace login itself (auto, manual fallback, OTP, cookies) runs against real Chrome in
 * 30-desktop-agent.test.js and 20/31-marketplace tests.
 */

const assert = require('assert');
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
// E2E_APP_DIR=<installed or unzipped app> runs the PACKAGED engine (bundled node.exe + engine\src\server.js) instead of the
// source tree. The Windows smoke workflow uses this to prove sign-in, the DPAPI-backed token/grant cache, the
// supervised restart and the heartbeat on a real Windows machine with the installed package.
const APP_DIR = process.env.E2E_APP_DIR ? path.resolve(process.env.E2E_APP_DIR) : null;
const ENGINE_NODE = APP_DIR ? path.join(APP_DIR, 'engine', 'runtime', 'node.exe') : process.execPath;
const ENGINE_ENTRY = APP_DIR ? path.join(APP_DIR, 'engine', 'src', 'server.js') : path.join(ROOT, 'desktop-worker', 'src', 'server.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeoutMs = 30000, everyMs = 250, what = 'condition' } = {}) {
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
  const { startWebServer, request, cookieFrom, freePort } = require('../lib/test-server');

  const testDb = await createTestDatabase('e2e90');
  process.env.DATABASE_URL = testDb.url;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-desktop-'));
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  let web = null;
  let engine = null;
  let engineLog = '';
  const cleanup = async () => {
    if (engine && engine.exitCode === null) {
      if (process.platform === 'win32') {
        // child.kill() on Windows ends only the supervisor and leaves the engine behind it holding the port
        spawnSync('taskkill', ['/PID', String(engine.pid), '/T', '/F']);
        await Promise.race([new Promise((r) => engine.once('exit', r)), sleep(6000)]);
      } else {
        engine.kill('SIGTERM');
        await Promise.race([new Promise((r) => engine.once('exit', r)), sleep(6000)]);
        if (engine.exitCode === null) engine.kill('SIGKILL');
      }
    }
    if (web) await web.stop().catch(() => {});
    await testDb.drop().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  };

  try {
    /* ---- web side: users + running server -------------------------------------------------------------- */
    const db = require(path.join(ROOT, 'src', 'db'));
    await db.ensureAppSchema();
    const auth = require(path.join(ROOT, 'src', 'utils', 'auth'));
    const adminEmail = 'e2e-admin@test.local';
    const adminPass = 'AdminPass123!';
    await auth.createUser({ name: 'E2E Admin', email: adminEmail, password: adminPass, role: 'admin' });
    await auth.createUser({ name: 'E2E Member', email: 'e2e-member@test.local', password: 'MemberPass123!', role: 'member' });

    web = await startWebServer({ env: { DATABASE_URL: testDb.url } });
    const loginRes = await request(web.baseUrl, 'POST', '/login', { form: { email: adminEmail, password: adminPass } });
    assert.strictEqual(loginRes.status, 302, 'admin can sign in to the web console');
    const cookie = cookieFrom(loginRes);
    const admin = (method, url, body) => request(web.baseUrl, method, `/api/desktop-admin${url}`, { cookie, ...(body !== undefined ? { body } : {}) });

    // the web console hands out marketplace logins (stored encrypted) and a schedule
    const creds = await admin('PUT', '/marketplace-credentials', { flipkart: { email: 'seller@example.test', password: 'seller-secret-pw' } });
    assert.strictEqual(creds.status, 200, JSON.stringify(creds.json));
    assert.ok(!JSON.stringify(creds.json).includes('seller-secret-pw'), 'the admin API never echoes a password');
    const sched0 = await admin('GET', '/schedule');
    assert.strictEqual(sched0.status, 200);
    const webSchedule = JSON.parse(JSON.stringify(sched0.json.schedule));
    webSchedule.tasks.offers = { ...webSchedule.tasks.offers, enabled: true, cron: '0 9,15 * * *' };
    const put1 = await admin('PUT', '/schedule', { baseVersion: sched0.json.version, schedule: webSchedule });
    assert.strictEqual(put1.status, 200, JSON.stringify(put1.json));
    console.log('ok: web console holds marketplace login + a two-slot schedule');

    /* ---- desktop side: real engine behind its supervisor ------------------------------------------------ */
    const port = await freePort();
    const configPath = path.join(tmp, 'worker-config.json');
    fs.writeFileSync(configPath, JSON.stringify({
      version: '9.9.9',
      port,
      serverUrl: web.baseUrl,
      allowInsecureServer: true,
      autoUpdateCheck: false,
      scheduler: { enabled: false, timezone: 'Asia/Kolkata', tasks: {} },
    }));
    const engineUrl = `http://127.0.0.1:${port}`;
    const engineEnv = {
      ...process.env,
      DESKTOP_PORT: String(port),
      WORKER_CONFIG_PATH: configPath,
      WORKER_DATA_DIR: dataDir,
      FDW_HEARTBEAT_MS: '1000',
      DATABASE_URL: 'postgresql://nobody:none@127.0.0.1:1/none', // unreachable: proves the granted database is what gets used
      LOG_LEVEL: 'fatal',
      AUTO_RESUME_ON_BOOT: 'false',
      AUTO_RESUME_INCOMPLETE: 'false',
    };
    delete engineEnv.FDW_SUPERVISED;
    delete engineEnv.DESKTOP_NO_AUTOSTART;
    delete engineEnv.DESKTOP_NO_SUPERVISOR;
    delete engineEnv.FDW_DATABASE_URL_OVERRIDE;
    engine = spawn(ENGINE_NODE, [ENGINE_ENTRY], { cwd: tmp, env: engineEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    engine.stdout.on('data', (d) => { engineLog += d; });
    engine.stderr.on('data', (d) => { engineLog += d; });

    const eng = (method, url, body) => request(engineUrl, method, url, body !== undefined ? { body } : {});
    const agentStatus = async () => (await eng('GET', '/api/agent/status')).json;

    await waitFor(async () => (await agentStatus())?.agent, { what: 'the engine to start', timeoutMs: 45000 });
    let st = await agentStatus();
    assert.strictEqual(st.agent.state, 'signed-out');
    assert.strictEqual(st.agent.supervised, true, 'the engine runs under its supervisor');
    assert.strictEqual(st.agent.databaseUrlPinned, false, 'no database is configured on this PC');
    const html = (await request(engineUrl, 'GET', '/')).text;
    assert.ok(html.includes('src="agent.js"'), 'the engine serves the desktop UI');
    assert.strictEqual((await eng('GET', '/api/sessions')).status, 401, 'protected routes need a sign-in');
    console.log('ok: engine booted under its supervisor with no database configured');

    /* ---- sign-in outcomes -------------------------------------------------------------------------------- */
    let r = await eng('POST', '/api/auth/login', { email: adminEmail, password: 'not-the-password' });
    assert.strictEqual(r.status, 401);
    assert.strictEqual(r.json.code, 'invalid_credentials');
    r = await eng('POST', '/api/auth/login', { email: 'e2e-member@test.local', password: 'MemberPass123!' });
    assert.strictEqual(r.status, 401);
    assert.strictEqual(r.json.code, 'not_admin', 'members cannot use the desktop');
    assert.ok(!JSON.stringify(r.json).includes('MemberPass'), 'no password in responses');
    assert.strictEqual((await agentStatus()).agent.state, 'signed-out');
    console.log('ok: wrong password and non-admin are rejected with distinct codes');

    r = await eng('POST', '/api/auth/login', { email: adminEmail, password: adminPass });
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    assert.strictEqual(r.json.success, true);
    assert.strictEqual(r.json.user.role, 'admin');
    assert.ok(r.json.token, 'the desktop shell gets its token');
    assert.ok(!JSON.stringify(r.json).includes(adminPass));

    /* ---- grant → restart onto the granted database --------------------------------------------------- */
    await waitFor(async () => (await agentStatus()).agent.restartPending, { what: 'the engine to ask for a restart', timeoutMs: 20000 });
    st = await agentStatus();
    assert.match(st.agent.restartReason, /database/i);
    console.log('ok: server granted a database; engine asked to restart');

    const firstPid = engine.pid;
    // the supervisor keeps its own pid; the child behind it is what restarts, so wait for the status to come back clean
    await waitFor(async () => {
      try {
        const s = await agentStatus();
        return s && s.agent && s.agent.restartPending === false && s.agent.state === 'connected';
      } catch (_) { return false; }
    }, { what: 'the engine to restart and reconnect', timeoutMs: 60000 });
    assert.strictEqual(engine.exitCode, null, 'the supervisor itself stayed up');
    assert.strictEqual(engine.pid, firstPid);
    const status = (await eng('GET', '/api/status')).json;
    assert.strictEqual(status.db.ok, true, `the engine is on the granted database after restart: ${JSON.stringify(status.db)}`);
    assert.strictEqual((await eng('GET', '/api/auth/me')).json.authenticated, true, 'still signed in after the restart');
    console.log('ok: engine restarted itself onto the granted database and stayed signed in');

    /* ---- marketplace login arrives from the server ---------------------------------------------------- */
    const sessions = await waitFor(async () => {
      const s = (await eng('GET', '/api/sessions')).json;
      return s.sessions && s.sessions.flipkart.credentialsConfigured ? s : null;
    }, { what: 'the marketplace login to arrive', timeoutMs: 20000 });
    assert.strictEqual(sessions.sessions.amazon.credentialsConfigured, false);
    const raw = JSON.stringify(sessions);
    assert.ok(!raw.includes('seller@example.test') && !raw.includes('seller-secret-pw'), 'the desktop UI API never reveals the marketplace login');
    assert.strictEqual((await eng('POST', '/api/sessions/flipkart/otp', { code: '123456' })).status, 409, 'no code is accepted when nothing is waiting for one');
    assert.strictEqual((await eng('POST', '/api/sessions/ebay/login', { mode: 'auto' })).status, 400);
    console.log('ok: marketplace login granted by the server, hidden from the UI');

    if (process.platform === 'win32') {
      // The device token and the cached grant must really be DPAPI-protected (a silent AES fallback would also pass
      // every other assertion here), and no secret may be readable on disk.
      const secureFiles = fs.readdirSync(dataDir).filter((f) => f.endsWith('.secure.json'));
      assert.ok(secureFiles.length >= 2, `expected the device token and the grant cache on disk, found: ${secureFiles.join(', ')}`);
      for (const f of secureFiles) {
        const raw = fs.readFileSync(path.join(dataDir, f), 'utf8');
        assert.strictEqual(JSON.parse(raw).mode, 'dpapi', `${f} must be DPAPI-protected on Windows`);
        assert.ok(!/seller-secret-pw|fdw_/.test(raw), `${f} holds no readable secret`);
      }
      console.log(`ok: ${secureFiles.length} secure files on disk, all DPAPI-protected`);
    }

    /* ---- the web console is the source of truth for the schedule ------------------------------------- */
    await eng('POST', '/api/agent/sync');
    let sched = (await eng('GET', '/api/scheduler')).json;
    assert.strictEqual(sched.tasks.offers.cron, '0 9,15 * * *', 'web schedule reached the desktop');
    assert.strictEqual(sched.remoteScheduleVersion, put1.json.version);
    assert.ok(sched.tasks.offers.nextRun, 'the next run is computed from the cron');

    // desktop-side edit goes back to the server (optimistic lock)
    r = await eng('POST', '/api/scheduler', { tasks: { prices: { enabled: true, cron: '*/45 8-18 * * 1-5' } } });
    assert.strictEqual(r.status, 200);
    const back = await waitFor(async () => {
      const s = await admin('GET', '/schedule');
      return s.json.schedule.tasks.prices.cron === '*/45 8-18 * * 1-5' ? s.json : null;
    }, { what: 'the desktop edit to reach the server', timeoutMs: 15000 });
    assert.ok(back.version > put1.json.version, 'server schedule version advanced');
    assert.strictEqual(back.schedule.tasks.offers.cron, '0 9,15 * * *', 'the other task is untouched');
    r = await eng('POST', '/api/scheduler', { tasks: { prices: { cron: 'every day' } } });
    assert.strictEqual(r.status, 400, 'an invalid cron is refused');
    assert.match(r.json.error, /Invalid cron expression for prices/);

    // web edit reaches the desktop through the heartbeat on its own
    const cur = await admin('GET', '/schedule');
    const next = JSON.parse(JSON.stringify(cur.json.schedule));
    next.tasks.reviews = { ...next.tasks.reviews, enabled: true, cron: '30 7 * * *' };
    const put2 = await admin('PUT', '/schedule', { baseVersion: cur.json.version, schedule: next });
    assert.strictEqual(put2.status, 200, JSON.stringify(put2.json));
    await waitFor(async () => (await eng('GET', '/api/scheduler')).json.tasks.reviews.cron === '30 7 * * *', { what: 'the heartbeat to deliver the new schedule', timeoutMs: 20000 });
    console.log('ok: schedule edits flow both ways with versioning and validation');

    /* ---- web → desktop command ---------------------------------------------------------------------- */
    const deviceId = (await agentStatus()).agent.deviceId;
    const cmd = await admin('POST', '/commands', { command: 'flush-staging', deviceId });
    assert.strictEqual(cmd.status, 201, JSON.stringify(cmd.json));
    const done = await waitFor(async () => {
      const list = await admin('GET', '/commands');
      return (list.json.commands || []).find((c) => String(c.id) === String(cmd.json.id) && ['done', 'failed'].includes(c.status));
    }, { what: 'the desktop to run the command', timeoutMs: 20000 });
    assert.strictEqual(done.status, 'done', `command result: ${JSON.stringify(done)}`);
    const bad = await admin('POST', '/commands', { command: 'login-marketplace', payload: { marketplace: 'ebay' } });
    assert.strictEqual(bad.status, 400, 'unknown marketplaces are refused at the server');
    console.log('ok: web console command delivered, executed and reported');

    /* ---- the device shows up on the web console ------------------------------------------------------- */
    const devices = (await admin('GET', '/devices')).json.devices;
    const mine = devices.find((d) => d.deviceId === deviceId);
    assert.ok(mine, 'the desktop is listed');
    assert.strictEqual(mine.online, true);
    assert.strictEqual(mine.user.email, adminEmail);
    assert.ok(!JSON.stringify(devices).includes('fdw_'), 'device tokens are never listed');

    /* ---- revoking the device signs the desktop out ------------------------------------------------------ */
    assert.strictEqual((await admin('POST', `/devices/${encodeURIComponent(deviceId)}/revoke`)).status, 200);
    await waitFor(async () => (await agentStatus()).agent.state === 'signed-out', { what: 'the desktop to notice the revocation', timeoutMs: 20000 });
    const gate = await request(web.baseUrl, 'GET', '/api/desktop/grant');
    assert.strictEqual(gate.status, 401, 'no token, no grant');
    console.log('ok: revoked device is signed out');

    assert.ok(!/seller-secret-pw|AdminPass123|MemberPass123/.test(engineLog + web.output()), 'no password reached any log');
    console.log('90-e2e-desktop: OK');
  } catch (err) {
    console.error('--- engine log (tail) ---\n' + engineLog.slice(-3500));
    if (web) console.error('--- web log (tail) ---\n' + web.output().slice(-1500));
    throw err;
  } finally {
    await cleanup();
  }
}

main().then(() => process.exit(0), (err) => {
  console.error('90-e2e-desktop failed:', err && err.stack ? err.stack : err);
  process.exit(1);
});
