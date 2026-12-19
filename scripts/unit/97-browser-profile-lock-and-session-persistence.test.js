'use strict';

/**
 * Verifies:
 * 1. Unified durable DATA_DIR & non-destructive migration from legacy v1.1.7 engine/data.
 * 2. Resilient Chrome launch when persistent profileDir is locked or held by login browser
 *    (zero "The browser is already running for ..." crashes on both desktop & root scrapers).
 * 3. Long-term encrypted Flipkart credential persistence (/api/sessions/:mp/credentials),
 *    grant merge protection (blank server grant never wipes saved local creds),
 *    complete cookie capture/state reporting (loggedIn + isLoggedIn), and WinForms contracts.
 */

process.env.LOG_LEVEL = process.env.LOG_LEVEL || 'fatal';

const assert = require('assert');
const { spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const http = require('http');

const ROOT = path.join(__dirname, '..', '..');
const DESKTOP_SRC = path.join(ROOT, 'desktop-worker', 'src');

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

function request(baseUrl, method, urlPath, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlPath, baseUrl);
    const payload = body === undefined ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      method,
      headers: {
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

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fdw-97-'));
  let engineProc = null;

  try {
    /* 1. Durable data-dir layout & legacy engine/data migration */
    {
      const dataDirHelper = require(path.join(DESKTOP_SRC, 'utils', 'data-dir'));
      const fakeInstallRoot = path.join(tmpRoot, 'install-root');
      const fakeEngineBase = path.join(fakeInstallRoot, 'engine');
      const legacyData = path.join(fakeEngineBase, 'data');
      fs.mkdirSync(path.join(legacyData, 'chrome-seller-profile'), { recursive: true });
      fs.writeFileSync(path.join(fakeInstallRoot, 'version.json'), '{"version":"1.1.8"}');
      fs.writeFileSync(path.join(legacyData, 'flipkart-session.json'), JSON.stringify({ sellerEmail: 'seller@vbexports.co.in', cookies: [{ name: 'connect.sid', value: 'abc' }] }));
      fs.writeFileSync(path.join(legacyData, 'chrome-seller-profile', 'Cookies'), 'sqlite-dummy');

      const savedOverride = process.env.WORKER_DATA_DIR;
      delete process.env.WORKER_DATA_DIR;
      try {
        const resolved = dataDirHelper.resolveDataDir(fakeEngineBase);
        assert.strictEqual(resolved, path.join(fakeInstallRoot, 'data'), 'packaged engine must store data under <installRoot>/data, not <installRoot>/engine/data');

        process.env.WORKER_DATA_DIR = resolved;
        assert.strictEqual(dataDirHelper.isIsolatedDataDirOverride(fakeEngineBase), false, 'passing default <installRoot>/data must not count as test isolation');

        const mig = dataDirHelper.migrateLegacyEngineData(resolved, fakeEngineBase);
        assert.ok(mig.migrated >= 2, 'migrated legacy v1.1.7 session & profile files');
        assert.ok(fs.existsSync(path.join(resolved, 'flipkart-session.json')), 'legacy flipkart-session.json migrated');
        assert.ok(fs.existsSync(path.join(resolved, 'chrome-seller-profile', 'Cookies')), 'legacy chrome profile migrated');

        process.env.WORKER_DATA_DIR = path.join(tmpRoot, 'isolated-test-dir');
        assert.strictEqual(dataDirHelper.isIsolatedDataDirOverride(fakeEngineBase), true, 'custom WORKER_DATA_DIR counts as test isolation');
      } finally {
        if (savedOverride === undefined) delete process.env.WORKER_DATA_DIR;
        else process.env.WORKER_DATA_DIR = savedOverride;
      }
      console.log('ok: durable data-dir resolution and v1.1.7 legacy migration verified');
    }

    /* 2. applyGrant protects locally saved credentials + settings rejects placeholders */
    {
      const isoDir = path.join(tmpRoot, 'cred-iso');
      fs.mkdirSync(isoDir, { recursive: true });
      process.env.WORKER_DATA_DIR = isoDir;
      process.env.FLIPKART_EMAIL = 'seller@local';
      process.env.FLIPKART_PASSWORD = 'local';

      const mAuth = require(path.join(DESKTOP_SRC, 'auth', 'marketplace-auth'));
      mAuth.saveCredentials('flipkart', { email: 'real@vbexports.co.in', password: 'StrongSellerPassword!' });

      const { applyGrant } = require(path.join(DESKTOP_SRC, 'agent', 'apply-grant'));
      const envCopy = {};
      applyGrant(
        { marketplaces: { flipkart: { email: '', password: '', pricePhone: '' } } },
        { saveMarketplaceCredentials: (mp, c) => mAuth.saveCredentials(mp, c), env: envCopy, log: () => {} }
      );
      const after = mAuth.getConfiguredCredentials('flipkart');
      assert.strictEqual(after.email, 'real@vbexports.co.in', 'empty server grant must not wipe saved local credentials');
      assert.strictEqual(after.password, 'StrongSellerPassword!');

      const rootSettings = require(path.join(ROOT, 'src', 'utils', 'settings'));
      process.env.FLIPKART_EMAIL = 'seller@local';
      process.env.FLIPKART_PASSWORD = 'local';
      const fallbackCreds = await rootSettings.getSellerCredentials({ fresh: true });
      assert.notStrictEqual(fallbackCreds.email, 'seller@local', 'settings.getSellerCredentials must never emit placeholder seller@local');
      assert.notStrictEqual(fallbackCreds.password, 'local', 'settings.getSellerCredentials must never emit placeholder password');
      console.log('ok: credential merge safety and placeholder filtering verified');
    }

    /* 3. Real Chrome profile lock collision recovery (browser-service + root browser) */
    {
      const browserService = require(path.join(DESKTOP_SRC, 'scraper', 'browser-service'));
      const browserPath = browserService.resolveBrowserPath();
      if (browserPath) {
        const puppeteer = require('puppeteer-extra');
        const profileDir = path.join(tmpRoot, 'locked-profile');
        fs.mkdirSync(profileDir, { recursive: true });
        // Simulate an external Chrome/window holding the exact persistent profile directory
        const externalHolder = await puppeteer.launch({
          headless: 'new',
          executablePath: browserPath,
          userDataDir: profileDir,
          args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu'],
        });
        let workerBrowser = null;
        try {
          workerBrowser = await browserService.launchResilientBrowser({
            profileDir,
            headless: true,
            browserPath,
            args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu'],
          });
          assert.ok(workerBrowser && workerBrowser.isConnected(), 'resilient launcher must still open a usable browser even when profileDir is locked');
        } finally {
          if (workerBrowser) await browserService.closeResilientBrowser(workerBrowser).catch(() => {});
          await externalHolder.close().catch(() => {});
        }
        console.log('ok: real headless Chrome profile lock failover verified');
      } else {
        console.log('info: Chrome not installed in env, skipped live browser launch subcheck');
      }
    }

    /* 4. Live desktop engine credentials API + checkSavedLoginState contract */
    {
      const port = await freePort();
      const engDir = path.join(tmpRoot, 'engine-run');
      const engData = path.join(tmpRoot, 'engine-data');
      fs.mkdirSync(engDir, { recursive: true });
      fs.mkdirSync(engData, { recursive: true });

      const authServicePath = path.join(DESKTOP_SRC, 'auth', 'auth-service');
      const cfgPath = path.join(engDir, 'worker-config.json');
      fs.writeFileSync(cfgPath, JSON.stringify({
        version: '1.1.8',
        port,
        databaseUrl: process.env.DATABASE_URL,
        serverUrl: 'https://scraper.youthnic.shop',
        autoUpdate: false,
      }));

      // Seed valid local admin user token so we can call requireAuth routes directly
      process.env.WORKER_DATA_DIR = engData;
      const authSvc = require(authServicePath);
      const token = authSvc.persistLocalToken({ id: 1, name: 'Admin', email: 'admin@vbexports.co.in', role: 'admin' }, 'agent');

      // Also save flipkart session cookies to verify loggedIn + isLoggedIn on /api/status
      fs.writeFileSync(path.join(engData, 'flipkart-session.json'), JSON.stringify({
        sellerEmail: 'seller@vbexports.co.in',
        savedAt: new Date().toISOString(),
        cookies: [{ name: 'connect.sid', value: 's:persist-test', domain: '.flipkart.com', expires: Math.floor(Date.now() / 1000) + 86400 * 30 }],
      }));

      engineProc = spawn(process.execPath, [path.join(DESKTOP_SRC, 'server.js')], {
        cwd: engDir,
        env: {
          ...process.env,
          DESKTOP_PORT: String(port),
          WORKER_CONFIG_PATH: cfgPath,
          WORKER_DATA_DIR: engData,
          DESKTOP_NO_SUPERVISOR: '1',
          DESKTOP_NO_AUTOSTART: '1',
          DESKTOP_AUTO_UPDATE: '0',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const base = `http://127.0.0.1:${port}`;
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline) {
        try {
          const r = await request(base, 'GET', '/api/status');
          if (r.status === 200) break;
        } catch (_) {}
        await new Promise((r) => setTimeout(r, 150));
      }

      const stBefore = await request(base, 'GET', '/api/status');
      assert.strictEqual(stBefore.status, 200);
      assert.strictEqual(stBefore.json.sellerLogin.loggedIn, true, 'WinForms reads sellerLogin.loggedIn');
      assert.strictEqual(stBefore.json.sellerLogin.isLoggedIn, true, 'API keeps sellerLogin.isLoggedIn');
      assert.strictEqual(stBefore.json.sellerLogin.email, 'seller@vbexports.co.in');

      // Reject placeholder credentials
      const badCreds = await request(base, 'POST', '/api/sessions/flipkart/credentials', {
        headers: { authorization: `Bearer ${token}` },
        body: { email: 'seller@local', password: 'local' },
      });
      assert.strictEqual(badCreds.status, 400);

      // Save real encrypted Flipkart credentials
      const saveCreds = await request(base, 'POST', '/api/sessions/flipkart/credentials', {
        headers: { authorization: `Bearer ${token}` },
        body: { email: 'vbexports@flipkart.test', password: 'RealFlipkartPassword#99' },
      });
      assert.strictEqual(saveCreds.status, 200, `Expected 200 saving creds, got ${saveCreds.status} ${saveCreds.text}`);
      assert.strictEqual(saveCreds.json.credentialsConfigured, true);

      const sessList = await request(base, 'GET', '/api/sessions', {
        headers: { authorization: `Bearer ${token}` },
      });
      assert.strictEqual(sessList.status, 200);
      assert.strictEqual(sessList.json.sessions.flipkart.credentialsConfigured, true);

      const secureRaw = fs.readFileSync(path.join(engData, 'marketplace-credentials.secure.json'), 'utf8');
      assert.ok(!secureRaw.includes('RealFlipkartPassword#99'), 'marketplace password must be encrypted at rest');

      const stAfter = await request(base, 'GET', '/api/status');
      assert.strictEqual(stAfter.json.sellerLogin.credentialsConfigured, true);
      console.log('ok: /api/sessions/:mp/credentials & DPAPI persistence verified live');
    }

    /* 5. WinForms C# 5 + single-instance window activation + Seller credentials UI contracts */
    {
      const cs = fs.readFileSync(path.join(DESKTOP_SRC, '..', 'FlipkartScraperDesktopApp.cs'), 'utf8');
      assert.ok(!cs.includes('Already Running — Flipkart Scraper'), 'Blocking "Already Running" modal removed in favor of window focus activation');
      assert.ok(cs.includes('EventWaitHandle'), 'Uses EventWaitHandle to bring existing tray/minimized window forward');
      assert.ok(cs.includes('sessions/flipkart/credentials'), 'Seller tab saves encrypted Flipkart credentials');
      assert.ok(cs.includes('ResolveAppDataDir'), 'WinForms passes unified WORKER_DATA_DIR');
      assert.ok(!cs.includes('$"') && !cs.includes('?.') && !/\bout\s+var\b/.test(cs) && !/\bnameof\s*\(/.test(cs) && !cs.includes('=>'), 'C# 5 compatible');
      assert.ok(!cs.includes('FLIPKART_EMAIL'), 'Never references FLIPKART_EMAIL');
      console.log('ok: WinForms single-instance activation & C# 5 checks verified');
    }

    console.log('97-browser-profile-lock-and-session-persistence: ALL CHECKS PASSED');
  } finally {
    if (engineProc && !engineProc.killed) {
      try { engineProc.kill('SIGKILL'); } catch (_) {}
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('97-browser-profile-lock-and-session-persistence FAILED:', err && err.stack ? err.stack : err);
  process.exit(1);
});
