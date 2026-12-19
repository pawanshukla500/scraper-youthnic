'use strict';

/**
 * Desktop Agent Protocol §§2-6 (server side): device login + tokens, HTTPS
 * gate, rate limiting, grant, heartbeat/commands, schedule optimistic
 * locking, marketplace credentials, sessions metadata, execution mode.
 * Runs against the throwaway DATABASE_URL provided by scripts/run-tests.js.
 */

const assert = require('assert');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');

async function main() {
  delete process.env.NEON_AUTH_URL;
  delete process.env.EXECUTION_MODE;
  process.env.ALLOW_INSECURE_DESKTOP_API = 'true';
  if (!process.env.SESSION_SECRET) {
    process.env.SESSION_SECRET = 'test-session-secret-0123456789abcdef0123456789';
  }

  // Own uniquely-named throwaway DB (see 30-desktop-agent.test.js): a
  // concurrent suite run resetting the shared t_suite must not kill this one.
  const { createTestDatabase } = require('../lib/test-db');
  const created = await createTestDatabase('desktop_auth10');
  process.env.DATABASE_URL = created.url;
  const dropDb = created.drop;

  const express = require('express');
  const cookieParser = require('cookie-parser');
  const db = require(path.join(ROOT, 'src', 'db'));
  await db.ensureAppSchema();
  const auth = require(path.join(ROOT, 'src', 'utils', 'auth'));
  const settings = require(path.join(ROOT, 'src', 'utils', 'settings'));
  const deviceAuth = require(path.join(ROOT, 'src', 'utils', 'desktopDeviceAuth'));
  const desktopGrant = require(path.join(ROOT, 'src', 'utils', 'desktopGrant'));
  const desktopSchedule = require(path.join(ROOT, 'src', 'utils', 'desktopSchedule'));
  const store = require(path.join(ROOT, 'src', 'utils', 'desktopStore'));

  const suffix = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6)}`;
  const adminEmail = `agent-admin-${suffix}@test.local`;
  const memberEmail = `agent-member-${suffix}@test.local`;
  const admin = await auth.createUser({ name: 'Agent Admin', email: adminEmail, password: 'AdminPass123!', role: 'admin' });
  const member = await auth.createUser({ name: 'Agent Member', email: memberEmail, password: 'MemberPass123!', role: 'member' });
  const deviceId = `test-device-${suffix}`;

  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use(async (req, _res, next) => {
    const headerUser = req.headers['x-test-user'];
    if (headerUser) {
      req.user = await auth.findById(Number(headerUser)).catch(() => null);
      req.isAuthenticated = Boolean(req.user);
    }
    next();
  });
  app.use('/api/desktop', require(path.join(ROOT, 'src', 'routes', 'desktop')));
  app.use('/api/desktop-admin', require(path.join(ROOT, 'src', 'routes', 'desktopAdmin')));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  async function call(method, p, { token, userId, body } = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (userId) headers['x-test-user'] = String(userId);
    const res = await fetch(`${base}${p}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = await res.json().catch(() => ({}));
    return { status: res.status, json, headers: res.headers };
  }

  try {
    // --- pure helpers -----------------------------------------------------
    assert.deepStrictEqual(
      desktopGrant.resolveDatabase({ settingUrl: null, desktopEnvUrl: null, databaseUrl: 'postgresql://u:p@127.0.0.1:5432/db', requestLoopback: false }),
      { url: null, source: null, warning: 'server database is loopback-only; set desktop_database_url' }
    );
    assert.strictEqual(
      desktopGrant.resolveDatabase({ settingUrl: null, desktopEnvUrl: null, databaseUrl: 'postgresql://u:p@127.0.0.1:5432/db', requestLoopback: true }).source,
      'request-local'
    );
    assert.strictEqual(
      desktopGrant.resolveDatabase({ settingUrl: 'postgresql://s:s@db.internal:5432/x', desktopEnvUrl: null, databaseUrl: null, requestLoopback: false }).source,
      'setting'
    );
    assert.strictEqual(desktopSchedule.isValidCron('0 9 * * 1-5'), true);
    assert.strictEqual(desktopSchedule.isValidCron('*/15 0-23/2 * * *'), true);
    assert.strictEqual(desktopSchedule.isValidCron('61 9 * * *'), false);
    assert.strictEqual(desktopSchedule.isValidCron('0 9 * *'), false);
    assert.strictEqual(desktopSchedule.isValidCron('0 9 * * 8'), false);
    const defaults = desktopSchedule.defaultSchedule({});
    assert.strictEqual(defaults.tasks.offers.enabled, true);
    assert.strictEqual(defaults.tasks.offers.time, '09:00');
    assert.strictEqual(defaults.tasks.prices.time, '11:00');
    assert.strictEqual(defaults.tasks.amazon.enabled, false);
    assert.strictEqual(defaults.tasks.reviews.enabled, false);
    assert.throws(() => desktopSchedule.validateSchedule({ tasks: { nope: { enabled: true } } }), /unknown schedule task/);
    assert.throws(() => desktopSchedule.validateSchedule({ tasks: { offers: { time: '9am' } } }), /HH:MM/);
    assert.throws(() => desktopSchedule.validateSchedule({ tasks: { offers: { cron: 'bad cron' } } }), /cron/);
    assert.strictEqual(desktopSchedule.resolveEnvExecutionMode({ EXECUTION_MODE: 'vps' }), 'vps');
    assert.strictEqual(desktopSchedule.resolveEnvExecutionMode({}), null);
    console.log('ok: grant loopback rules, cron validation, schedule defaults');

    // --- HTTPS gate ---------------------------------------------------------
    process.env.ALLOW_INSECURE_DESKTOP_API = 'false';
    let gateStatus = null;
    let gateCode = null;
    deviceAuth.httpsGate(
      { headers: {}, ip: '8.8.8.8', socket: { remoteAddress: '8.8.8.8' }, secure: false },
      { status(code) { gateStatus = code; return this; }, json(body) { gateCode = body.code; return this; } },
      () => { gateStatus = 200; }
    );
    assert.strictEqual(gateStatus, 403);
    assert.strictEqual(gateCode, 'https_required');
    let gateNext = false;
    deviceAuth.httpsGate(
      { headers: { 'x-forwarded-proto': 'https' }, ip: '8.8.8.8', socket: { remoteAddress: '8.8.8.8' }, secure: false },
      { status() { return this; }, json() { return this; } },
      () => { gateNext = true; }
    );
    assert.strictEqual(gateNext, true);
    process.env.ALLOW_INSECURE_DESKTOP_API = 'true';
    console.log('ok: HTTPS gate blocks plain HTTP from remote callers');

    // --- device login -----------------------------------------------------
    const badBody = { email: adminEmail, password: 'wrong-password', deviceId };
    let r = await call('POST', '/api/desktop/auth/login', { body: badBody });
    assert.strictEqual(r.status, 401);
    assert.strictEqual(r.json.code, 'invalid_credentials');

    r = await call('POST', '/api/desktop/auth/login', { body: { email: memberEmail, password: 'MemberPass123!', deviceId } });
    assert.strictEqual(r.status, 403);
    assert.strictEqual(r.json.code, 'not_admin');

    r = await call('POST', '/api/desktop/auth/login', { body: { email: adminEmail, password: 'AdminPass123!' } });
    assert.strictEqual(r.status, 400);
    assert.strictEqual(r.json.code, 'bad_request');

    r = await call('POST', '/api/desktop/auth/login', {
      body: { email: adminEmail, password: 'AdminPass123!', deviceId, deviceName: 'TEST-PC', platform: 'linux', appVersion: '1.0.0' },
    });
    assert.strictEqual(r.status, 200);
    assert.ok(r.json.token.startsWith('fdw_'));
    assert.ok(new Date(r.json.expiresAt).getTime() > Date.now());
    assert.strictEqual(r.json.user.role, 'admin');
    const token = r.json.token;
    console.log('ok: device login (401 bad creds, 403 non-admin, 200 admin token)');

    // --- grant --------------------------------------------------------------
    r = await call('GET', '/api/desktop/grant', { token });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.features.agentProtocol, 1);
    assert.ok(r.json.grantVersion);
    assert.strictEqual(r.headers.get('cache-control'), 'no-store');
    for (const key of Object.keys(r.json.env)) {
      assert.ok(desktopGrant.ENV_ALLOWLIST.includes(key), `unexpected env key in grant: ${key}`);
    }
    assert.ok(['flipkart', 'amazon', 'myntra'].every((m) => m in r.json.marketplaces));
    assert.ok('version' in r.json.schedule && 'tasks' in r.json.schedule);
    r = await call('GET', '/api/desktop/grant', { token: 'fdw_invalidinvalidinvalid' });
    assert.strictEqual(r.status, 401);
    assert.strictEqual(r.json.code, 'invalid_token');
    console.log('ok: grant shape, env allowlist, no-store, bad token rejected');

    // --- admin API requires admin cookie ------------------------------------
    r = await call('GET', '/api/desktop-admin/devices');
    assert.strictEqual(r.status, 403);
    r = await call('GET', '/api/desktop-admin/devices', { userId: member.id });
    assert.strictEqual(r.status, 403);
    r = await call('GET', '/api/desktop-admin/devices', { userId: admin.id });
    assert.strictEqual(r.status, 200);
    assert.ok(r.json.devices.some((d) => d.deviceId === deviceId && !d.revoked));

    // --- commands: create → heartbeat delivery → result ----------------------
    r = await call('POST', '/api/desktop-admin/commands', { userId: admin.id, body: { command: 'explode', payload: {} } });
    assert.strictEqual(r.status, 400);
    r = await call('POST', '/api/desktop-admin/commands', { userId: admin.id, body: { command: 'run-task', payload: {} } });
    assert.strictEqual(r.status, 400);
    r = await call('POST', '/api/desktop-admin/commands', {
      userId: admin.id,
      body: { deviceId, command: 'run-task', payload: { task: 'prices' } },
    });
    assert.strictEqual(r.status, 201);
    const commandId = r.json.id;

    r = await call('POST', '/api/desktop/heartbeat', {
      token,
      body: { status: { appVersion: '1.0.0', apiToken: 'must-be-stripped', workers: { prices: { running: false } } } },
    });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.commands.length, 1);
    assert.strictEqual(r.json.commands[0].id, commandId);
    assert.strictEqual(r.json.commands[0].command, 'run-task');
    assert.ok(r.json.grantVersion);

    r = await call('POST', '/api/desktop/heartbeat', { token, body: { status: {} } });
    assert.strictEqual(r.json.commands.length, 0);

    const devicesNow = await store.listDevices();
    const mine = devicesNow.find((d) => d.device_id === deviceId);
    assert.strictEqual(mine.status.apiToken, undefined, 'heartbeat secrets must be stripped');

    r = await call('POST', `/api/desktop/commands/${commandId}/result`, {
      token,
      body: { status: 'done', result: { rows: 12, password: 'must-be-stripped' } },
    });
    assert.strictEqual(r.status, 200);
    r = await call('GET', '/api/desktop-admin/commands?limit=5', { userId: admin.id });
    const finished = r.json.commands.find((c) => Number(c.id) === Number(commandId));
    assert.strictEqual(finished.status, 'done');
    assert.strictEqual(finished.result.rows, 12);
    assert.strictEqual(finished.result.password, undefined);
    console.log('ok: command create/deliver/result with secret stripping');

    // --- schedule optimistic locking -----------------------------------------
    r = await call('GET', '/api/desktop/schedule', { token });
    assert.strictEqual(r.status, 200);
    const baseVersion = r.json.version;
    const schedule = r.json.schedule;
    schedule.tasks.offers.time = '08:30';

    r = await call('PUT', '/api/desktop-admin/schedule', {
      userId: admin.id,
      body: { baseVersion: baseVersion + 999, schedule },
    });
    assert.strictEqual(r.status, 409);
    assert.strictEqual(r.json.code, 'version_conflict');

    r = await call('PUT', '/api/desktop-admin/schedule', { userId: admin.id, body: { baseVersion, schedule } });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.version, baseVersion + 1);

    const badSchedule = JSON.parse(JSON.stringify(schedule));
    badSchedule.tasks.prices.cron = 'not a cron';
    r = await call('PUT', '/api/desktop-admin/schedule', { userId: admin.id, body: { schedule: badSchedule } });
    assert.strictEqual(r.status, 400);
    console.log('ok: schedule get/optimistic-lock/invalid-cron rejection');

    // --- marketplace credentials ----------------------------------------------
    r = await call('PUT', '/api/desktop-admin/marketplace-credentials', {
      userId: admin.id,
      body: { amazon: { email: `seller-${suffix}@example.in`, password: 'amz-secret-value' } },
    });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.credentials.amazon.password, '********');
    assert.ok(r.json.credentials.amazon.email.includes(suffix));

    const { rows: rawRows } = await db.query(`SELECT value FROM app_settings WHERE key = 'amazon_password'`);
    assert.ok(rawRows[0].value.startsWith('v1.'), 'stored amazon password must be secretBox ciphertext');

    r = await call('GET', '/api/desktop/grant', { token });
    assert.strictEqual(r.json.marketplaces.amazon.password, 'amz-secret-value');

    r = await call('PUT', '/api/desktop-admin/marketplace-credentials', {
      userId: admin.id,
      body: { amazon: { password: '' } },
    });
    assert.strictEqual(r.status, 200);
    r = await call('GET', '/api/desktop/grant', { token });
    assert.strictEqual(r.json.marketplaces.amazon.password, 'amz-secret-value');

    r = await call('PUT', '/api/desktop-admin/marketplace-credentials', {
      userId: admin.id,
      body: { amazon: { password: null } },
    });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.credentials.amazon.password, '');
    console.log('ok: marketplace credentials masked, encrypted at rest, keep/clear semantics');

    // --- sessions import + metadata ---------------------------------------------
    r = await call('POST', '/api/desktop-admin/sessions/flipkart/cookies', {
      userId: admin.id,
      body: { cookies: [{ name: 'session', value: 'cookie-secret-value', domain: '.flipkart.com' }] },
    });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.session.state, 'valid');

    r = await call('POST', '/api/desktop-admin/sessions/flipkart/cookies', {
      userId: admin.id,
      body: { cookies: [{ name: 'x' }] },
    });
    assert.strictEqual(r.status, 400);

    r = await call('GET', '/api/desktop-admin/sessions', { userId: admin.id });
    assert.strictEqual(r.status, 200);
    const fkSession = r.json.sessions.find((s) => s.marketplace === 'flipkart');
    assert.strictEqual(Number(fkSession.cookie_count), 1);
    assert.ok(!JSON.stringify(r.json).includes('cookie-secret-value'), 'sessions API must never return cookie values');
    console.log('ok: cookie import validates shape; metadata API hides cookie values');

    // --- execution mode -----------------------------------------------------------
    r = await call('GET', '/api/desktop-admin/execution-mode', { userId: admin.id });
    assert.strictEqual(r.json.mode, 'desktop');
    assert.strictEqual(r.json.envOverride, false);
    r = await call('PUT', '/api/desktop-admin/execution-mode', { userId: admin.id, body: { mode: 'vps' } });
    assert.strictEqual(r.json.mode, 'vps');
    r = await call('PUT', '/api/desktop-admin/execution-mode', { userId: admin.id, body: { mode: 'bogus' } });
    assert.strictEqual(r.status, 400);
    r = await call('PUT', '/api/desktop-admin/execution-mode', { userId: admin.id, body: { mode: 'desktop' } });
    assert.strictEqual(r.json.mode, 'desktop');
    console.log('ok: execution-mode get/put with validation');

    // --- sliding token rotation + logout -------------------------------------------
    await db.query(`UPDATE desktop_devices SET token_expires_at = now() + interval '10 days' WHERE device_id = $1`, [deviceId]);
    r = await call('GET', '/api/desktop/grant', { token });
    assert.strictEqual(r.status, 200);
    assert.ok(r.json.tokenRefresh?.token?.startsWith('fdw_'), 'grant must carry one-time tokenRefresh');
    const rotatedToken = r.json.tokenRefresh.token;
    // The previous token stays valid for a grace period (a lost response or a concurrent request must not lock
    // an unattended desktop out) and a caller still holding it is handed the newest token so it converges.
    r = await call('GET', '/api/desktop/grant', { token });
    assert.strictEqual(r.status, 200, 'previous token is accepted during the grace period');
    assert.ok(r.json.tokenRefresh?.token?.startsWith('fdw_'), 'a caller on the previous token receives a fresh one');
    const newestToken = r.json.tokenRefresh.token;
    r = await call('GET', '/api/desktop/grant', { token });
    assert.strictEqual(r.status, 401, 'a token two rotations old is rejected');
    await db.query(`UPDATE desktop_devices SET prev_token_valid_until = now() - interval '1 minute' WHERE device_id = $1`, [deviceId]);
    r = await call('GET', '/api/desktop/grant', { token: rotatedToken });
    assert.strictEqual(r.status, 401, 'the previous token expires after the grace period');
    r = await call('POST', '/api/desktop/auth/logout', { token: newestToken });
    assert.strictEqual(r.status, 200);
    r = await call('GET', '/api/desktop/grant', { token: newestToken });
    assert.strictEqual(r.status, 401);
    console.log('ok: sliding rotation keeps the previous token for a grace period; logout revokes');

    // --- login rate limit -------------------------------------------------------------
    deviceAuth.resetRateLimits();
    const rlEmail = `ratelimit-${suffix}@test.local`;
    for (let i = 0; i < 5; i += 1) {
      r = await call('POST', '/api/desktop/auth/login', { body: { email: rlEmail, password: 'nope-nope', deviceId } });
      assert.strictEqual(r.status, 401, `attempt ${i + 1}`);
    }
    r = await call('POST', '/api/desktop/auth/login', { body: { email: rlEmail, password: 'nope-nope', deviceId } });
    assert.strictEqual(r.status, 429);
    assert.strictEqual(r.json.code, 'rate_limited');
    assert.ok(Number(r.headers.get('retry-after')) > 0);
    deviceAuth.resetRateLimits();
    console.log('ok: login rate limit 5 failures → 429 with Retry-After');

    // --- who counts as loopback ---------------------------------------------------------
    // Behind a reverse proxy on the same host the raw socket is always 127.0.0.1; only req.ip (trust proxy) is the client.
    const loop = (ip, remote) => desktopGrant.requestIsLoopback({ ip, socket: { remoteAddress: remote } });
    assert.strictEqual(loop('127.0.0.1', '127.0.0.1'), true, 'a direct local request');
    assert.strictEqual(loop('::ffff:127.0.0.1', '::ffff:127.0.0.1'), true, 'IPv4-mapped loopback');
    assert.strictEqual(loop('::1', '::1'), true);
    assert.strictEqual(loop('203.0.113.9', '127.0.0.1'), false, 'a remote client behind a local proxy is not loopback');
    assert.strictEqual(desktopGrant.requestIsLoopback(null), false);
    assert.strictEqual(desktopGrant.requestIsLoopback({ socket: { remoteAddress: '127.0.0.1' } }), false, 'no req.ip: do not guess from the socket');
    console.log('ok: loopback detection ignores a local proxy\'s socket address');
  } finally {
    server.close();
    await db.query(`DELETE FROM marketplace_sessions WHERE marketplace = 'flipkart' AND account_key = 'default'`).catch(() => {});
    await db.query(`DELETE FROM users WHERE email IN ($1, $2)`, [adminEmail, memberEmail]).catch(() => {});
    for (const key of ['amazon_email', 'amazon_password', 'myntra_email', 'myntra_password', 'execution_mode']) {
      await settings.setSetting(key, '').catch(() => {});
    }
    deviceAuth.resetRateLimits();
    await db.pool.end().catch(() => {});
    // No in-process drop: terminating backends crashes still-open transitively
    // imported pools with unhandled client errors. The named DB is reset on
    // the next run (createTestDatabase reset=true); process exit cleans up.
  }
  console.log('10-desktop-auth: OK');
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error('10-desktop-auth failed:', err && err.stack ? err.stack : err);
    process.exit(1);
  }
);
