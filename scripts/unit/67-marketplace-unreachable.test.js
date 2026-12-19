'use strict';

/**
 * Found by probing the real login pages: the default Myntra host does not resolve and Amazon's bare /ap/signin is a
 * 404. Without credentials in play the tests could not see it, and in the app a dead host looked like a bad
 * password: it fed the 1h -> 4h -> 12h cool-down and then opened a manual window that could not load either.
 * An unreachable login page is now its own failure: named host, no cool-down, no manual window.
 */

const assert = require('assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const DESKTOP = path.join(ROOT, 'desktop-worker', 'src');

function closedPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
    srv.on('error', reject);
  });
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-unreachable-'));
  process.env.WORKER_DATA_DIR = tmpRoot;
  process.env.LOG_LEVEL = process.env.LOG_LEVEL || 'fatal';
  delete process.env.AMAZON_LOGIN_URL; delete process.env.MYNTRA_LOGIN_URL; delete process.env.MYNTRA_HOME_URL;
  const port = await closedPort();
  process.env.MARKETPLACE_FAKE_BASE_URL = `http://127.0.0.1:${port}`; // nothing is listening there

  // per-PC override of the Myntra address through worker-config.json
  const cfgPath = path.join(tmpRoot, 'worker-config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ marketplaceLogin: { myntra: { loginUrl: 'https://partners.example.test/login', homeUrl: 'https://partners.example.test/' } } }));
  process.env.WORKER_CONFIG_PATH = cfgPath;

  const { createTestDatabase } = require('../lib/test-db');
  const created = await createTestDatabase('mp_unreach67');
  process.env.DATABASE_URL = created.url;

  try {
    const browserService = require(path.join(DESKTOP, 'scraper', 'browser-service'));
    if (!browserService.resolveBrowserPath()) {
      console.log('67-marketplace-unreachable: SKIPPED (no Chrome/Edge available)');
      return;
    }
    const auth = require(path.join(DESKTOP, 'auth', 'marketplace-auth'));
    const db = require(path.join(DESKTOP, 'db', 'db-client'));

    // addresses
    assert.strictEqual(auth.getAdapter('amazon').loginUrl, 'https://www.amazon.in/gp/sign-in.html', 'Amazon sign-in entry point that redirects to the full form');
    const myntra = auth.getAdapter('myntra');
    assert.strictEqual(myntra.loginUrl, 'https://partners.example.test/login', 'worker-config.json overrides the Myntra address');
    assert.ok(myntra.successUrlRe.test('https://partners.example.test/dashboard'), 'success detection follows the configured host');
    assert.ok(!myntra.successUrlRe.test('https://partner.myntra.com/dashboard'));

    const net_ = auth._internals.isNetworkNavigationError;
    assert.strictEqual(net_(new Error('net::ERR_NAME_NOT_RESOLVED at https://x')), true);
    assert.strictEqual(net_(new Error('net::ERR_CONNECTION_REFUSED at https://x')), true);
    assert.strictEqual(net_(new Error('net::ERR_ABORTED at https://x')), false, 'redirect aborts are normal');
    assert.strictEqual(net_(new Error('Navigation timeout of 60000 ms exceeded')), false);

    // a dead login host
    const notes = [];
    const res = await auth.ensureSession({
      marketplace: 'fake', headless: true, allowManual: false,
      credentials: { email: 'seller@example.test', password: 'correct-password' },
      notify: (m) => notes.push(m),
    });
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.state, 'login_failed');
    assert.match(res.error, /Cannot open 127\.0\.0\.1:\d+ \(net::ERR_CONNECTION_REFUSED\)/);
    assert.match(res.error, /marketplaceLogin\.fake\.loginUrl/, 'the message names the setting that fixes it');
    const st = await auth.getSessionStatus('fake');
    assert.ok(!st.failCount, `no failure counted, got ${st.failCount}`);
    assert.ok(!st.nextAttemptAt, 'no cool-down was started');
    assert.ok(!notes.some((n) => /attempt 2 failed/.test(n)), 'did not retry a dead host');

    await db.pool.end().catch(() => {});
    console.log('67-marketplace-unreachable: OK');
  } finally {
    await created.drop().catch(() => {});
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().then(
  () => process.exit(0),
  (err) => { console.error('67-marketplace-unreachable failed:', err && err.stack ? err.stack : err); process.exit(1); }
);
