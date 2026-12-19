'use strict';

/**
 * Engine boot behaviour: self-restart supervisor, server-granted database applied before the pools are
 * built, the operator's pinned database respected, placeholders never treated as a configured database.
 */

process.env.LOG_LEVEL = process.env.LOG_LEVEL || 'fatal';

const assert = require('assert');
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DESKTOP = path.join(__dirname, '..', '..', 'desktop-worker', 'src');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-boot-'));
  try {
    /* 1 - boot-grant helpers */
    const bootGrant = require(path.join(DESKTOP, 'agent', 'boot-grant'));
    assert.strictEqual(bootGrant.isPlaceholderDatabaseUrl(''), true);
    assert.strictEqual(bootGrant.isPlaceholderDatabaseUrl(undefined), true);
    assert.strictEqual(bootGrant.isPlaceholderDatabaseUrl('postgresql://postgres:postgres@localhost:5432/flipkart'), true, 'the shipped example value is not a real choice');
    assert.strictEqual(bootGrant.isPlaceholderDatabaseUrl('postgresql://u:p@db.example.com:5432/app'), false);

    const { createSecureStore } = require(path.join(DESKTOP, 'agent', 'secure-store'));
    const dataDir = path.join(tmp, 'data');
    assert.strictEqual(bootGrant.cachedDatabaseUrl(dataDir), null, 'no cached grant yet');
    createSecureStore({ dataDir }).save('agent-grant', { database: { url: 'postgresql://u:p@db.example.com:5432/app' }, grantVersion: 'v1' });
    assert.strictEqual(bootGrant.cachedDatabaseUrl(dataDir), 'postgresql://u:p@db.example.com:5432/app');
    createSecureStore({ dataDir }).save('agent-grant', { database: { url: 'not a url' } });
    assert.strictEqual(bootGrant.cachedDatabaseUrl(dataDir), null, 'a malformed cached value is ignored');
    fs.writeFileSync(path.join(dataDir, 'agent-grant.secure.json'), '{ garbage');
    assert.strictEqual(bootGrant.cachedDatabaseUrl(dataDir), null, 'a corrupt cache never breaks boot');

    /* 2 - db-client honours the boot override ahead of the file / env / default */
    {
      const probe = `process.env.FDW_DATABASE_URL_OVERRIDE='postgresql://granted:pw@db.example.com:5432/app';` +
        `console.log(require(${JSON.stringify(path.join(DESKTOP, 'db', 'db-client'))}).getDatabaseUrl());process.exit(0)`;
      const out = spawnSync(process.execPath, ['-e', probe], { encoding: 'utf8', env: { ...process.env, DATABASE_URL: 'postgresql://other:pw@x:5432/y' } });
      assert.strictEqual(out.stdout.trim(), 'postgresql://granted:pw@db.example.com:5432/app');
    }

    /* 3 - applyGrant: pinned database is kept, a different granted database needs a restart */
    {
      const { applyGrant } = require(path.join(DESKTOP, 'agent', 'apply-grant'));
      const seen = [];
      const db = { getDatabaseUrl: () => 'postgresql://boot@h:5432/a', updateDatabaseUrl: (u) => seen.push(u) };
      const grant = { database: { url: 'postgresql://granted@h:5432/b' } };

      let summary = applyGrant(grant, { db, env: {}, log: () => {}, databaseUrlPinned: true });
      assert.deepStrictEqual(seen, []);
      assert.strictEqual(summary.dbPinned, true);
      assert.strictEqual(summary.restartRequired, false);

      summary = applyGrant(grant, { db, env: {}, log: () => {}, bootDatabaseUrl: 'postgresql://boot@h:5432/a' });
      assert.deepStrictEqual(seen, ['postgresql://granted@h:5432/b']);
      assert.strictEqual(summary.dbUpdated, true);
      assert.strictEqual(summary.restartRequired, true, 'scraper modules built at boot still use the old database');

      const same = { getDatabaseUrl: () => 'postgresql://granted@h:5432/b', updateDatabaseUrl: (u) => seen.push(u) };
      summary = applyGrant(grant, { db: same, env: {}, log: () => {}, bootDatabaseUrl: 'postgresql://granted@h:5432/b' });
      assert.strictEqual(summary.restartRequired, false, 'booted on the granted database already: nothing to restart');
      assert.strictEqual(seen.length, 1);
    }

    /* 4 - placeholder marketplace credentials are never a login */
    {
      process.env.WORKER_DATA_DIR = tmp;
      process.env.FLIPKART_EMAIL = 'seller@local';
      process.env.FLIPKART_PASSWORD = 'local';
      const auth = require(path.join(DESKTOP, 'auth', 'marketplace-auth'));
      const creds = auth.getConfiguredCredentials('flipkart');
      assert.strictEqual(creds.email, '');
      assert.strictEqual(creds.password, '');

      // a real login that arrives from the server is stored under WORKER_DATA_DIR (never in the real data folder)
      auth.saveCredentials('flipkart', { email: 'seller@example.test', password: 'secret-value' });
      assert.ok(fs.readdirSync(tmp).some((f) => f.startsWith('marketplace-credentials')), 'credentials are stored in the configured data dir');
      assert.strictEqual(auth.getConfiguredCredentials('flipkart').email, 'seller@example.test');
      const stored = fs.readdirSync(tmp).filter((f) => fs.statSync(path.join(tmp, f)).isFile());
      assert.ok(stored.length > 0 && !stored.some((f) => fs.readFileSync(path.join(tmp, f)).includes('secret-value')), 'the password is not stored in the clear');
    }

    /* 5 - supervisor: restarts the child on exit code 75, stops with it, ends when the child exits otherwise */
    {
      const { RESTART_EXIT_CODE, shouldSupervise } = require(path.join(DESKTOP, 'supervisor'));
      assert.strictEqual(RESTART_EXIT_CODE, 75);
      assert.strictEqual(shouldSupervise({}), true);
      assert.strictEqual(shouldSupervise({ FDW_SUPERVISED: '1' }), false);
      assert.strictEqual(shouldSupervise({ DESKTOP_NO_SUPERVISOR: '1' }), false);
      assert.strictEqual(shouldSupervise({ DESKTOP_NO_AUTOSTART: '1' }), false);

      const counter = path.join(tmp, 'starts.txt');
      const stub = path.join(tmp, 'stub-engine.js');
      fs.writeFileSync(stub, `
        const fs = require('fs');
        const supervisor = require(${JSON.stringify(path.join(DESKTOP, 'supervisor'))});
        supervisor.exitWithSupervisor();
        const n = (fs.existsSync(${JSON.stringify(counter)}) ? Number(fs.readFileSync(${JSON.stringify(counter)}, 'utf8')) : 0) + 1;
        fs.writeFileSync(${JSON.stringify(counter)}, String(n));
        if (process.env.FDW_SUPERVISED !== '1') process.exit(9);
        if (n === 1) process.exit(75);           // first run asks for a restart
        if (n === 3) process.exit(0);            // third run ends cleanly
        setInterval(() => {}, 1000);             // second run keeps running
      `);
      const launcher = path.join(tmp, 'launch.js');
      fs.writeFileSync(launcher, `require(${JSON.stringify(path.join(DESKTOP, 'supervisor'))}).supervise(${JSON.stringify(stub)});`);

      const sup = spawn(process.execPath, [launcher], { stdio: 'ignore' });
      const exited = new Promise((resolve) => sup.on('exit', (code) => resolve(code)));
      for (let i = 0; i < 50 && !(fs.existsSync(counter) && fs.readFileSync(counter, 'utf8') === '2'); i += 1) await wait(100);
      assert.strictEqual(fs.readFileSync(counter, 'utf8'), '2', 'the engine was started again after exit code 75');
      await wait(400);
      assert.strictEqual(sup.exitCode, null, 'the supervisor keeps running while the engine runs');
      sup.kill('SIGTERM');
      const code = await Promise.race([exited, wait(5000).then(() => 'timeout')]);
      assert.notStrictEqual(code, 'timeout', 'stopping the supervisor stops the engine and exits');
      assert.strictEqual(fs.readFileSync(counter, 'utf8'), '2', 'a deliberate stop is not restarted');

      // a clean exit of the engine ends the supervisor with the same code
      fs.writeFileSync(counter, '2');
      const sup2 = spawn(process.execPath, [launcher], { stdio: 'ignore' });
      const code2 = await Promise.race([new Promise((r) => sup2.on('exit', r)), wait(8000).then(() => 'timeout')]);
      assert.strictEqual(code2, 0, 'engine exit code 0 ends the supervisor with code 0');
    }

    /* 6 - web-sent login commands honour their mode (never-manual used to open a window anyway) */
    {
      const { executeCommand } = require(path.join(DESKTOP, 'agent', 'command-executor'));
      const calls = [];
      const marketplaceAuth = { ensureSession: async (opts) => { calls.push(opts); return { ok: true, state: 'valid', method: 'auto', cookieCount: 3 }; } };
      const run = (mode) => executeCommand({ command: 'login-marketplace', payload: { marketplace: 'flipkart', ...(mode ? { mode } : {}) } }, { marketplaceAuth, log: () => {} });
      await run('auto');
      await run(undefined);
      await run('manual');
      await run('never-manual');
      assert.deepStrictEqual(calls.map((c) => [c.allowManual, c.skipAuto]), [[true, false], [true, false], [true, true], [false, false]]);
      assert.ok(calls.every((c) => c.marketplace === 'flipkart'));
    }

    console.log('33-engine-boot: OK');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().then(() => process.exit(0), (err) => {
  console.error('33-engine-boot failed:', err && err.stack ? err.stack : err);
  process.exit(1);
});
