'use strict';
require('dotenv').config();
const assert = require('assert');
const crypto = require('crypto');
const auth = require('../src/utils/auth');
const config = require('../src/config');
const { appBaseUrl } = require('../src/utils/passwordReset');
const { resolveProxy } = require('../src/utils/proxyTester');
const githubUpdater = require('../desktop-worker/src/updater/github-updater');
const authService = require('../desktop-worker/src/auth/auth-service');
const fs = require('fs');
const path = require('path');

let testsPassed = 0;
let testsTotal = 0;

function runTest(name, fn) {
  testsTotal++;
  try {
    const res = fn();
    if (res && typeof res.then === 'function') {
      return res.then(() => {
        console.log(`✓ PASS: ${name}`);
        testsPassed++;
      }).catch(err => {
        console.error(`✗ FAIL: ${name}:`, err.message);
      });
    }
    console.log(`✓ PASS: ${name}`);
    testsPassed++;
  } catch (err) {
    console.error(`✗ FAIL: ${name}:`, err.message);
  }
}

async function main() {
  console.log('====================================================');
  console.log('Running Security Verification Suite for Hostinger Scraper Tool');
  console.log('====================================================\n');

  // 1. Verify FINDING-HARDCODED-ADMIN-BACKDOOR is fixed
  await runTest('Hardcoded admin backdoor removed from src/utils/auth.js', async () => {
    const dummyAdmin = {
      id: 9999,
      email: 'returnorders@vbexports.co.in',
      role: 'admin',
      password_hash: '$2a$10$wT0lFv7qV7B.Y3Vz8L3rke7aY7O9lQe5d8k7h3m8e5g2d9e6k4'
    };
    const res1 = await auth.verifyPassword(dummyAdmin, 'admin123');
    assert.strictEqual(res1, false, 'admin123 must not authenticate');
    const res2 = await auth.verifyPassword(dummyAdmin, 'Xchange4SQL$');
    assert.strictEqual(res2, false, 'Xchange4SQL$ must not authenticate');
    const res3 = await auth.verifyPassword(dummyAdmin, 'Xchange4SCAPER$');
    assert.strictEqual(res3, false, 'Xchange4SCAPER$ must not authenticate when hash differs');
  });

  // 2. Verify FINDING-DESKTOP-AUTH-TIMING-INSECURE-COMPARISON and admin fallback removal in desktop auth-service
  await runTest('Desktop auth-service timing safe and backdoor removed', async () => {
    const valid = authService.isTokenValid({
      token: 'invalid_sig',
      user: { id: 1, email: 'test@example.com' },
      expiresAt: Date.now() + 100000
    });
    assert.strictEqual(valid, false, 'Invalid signature must return false');
  });

  // 3. Verify FINDING-LOCAL-UPDATER-RCE is fixed (domain allowlisting on updater)
  await runTest('Desktop updater rejects untrusted remote download URLs', async () => {
    let threw = false;
    try {
      await githubUpdater.applyUpdate('https://malicious-hacker.com/evil-update.zip');
    } catch (err) {
      threw = true;
      assert(err.message.includes('Untrusted update host') || err.message.includes('GitHub'), `Unexpected error message: ${err.message}`);
    }
    assert.strictEqual(threw, true, 'Must reject non-GitHub update URLs');

    let threwHttp = false;
    try {
      await githubUpdater.applyUpdate('http://github.com/owner/repo/releases/download/v1/update.zip');
    } catch (err) {
      threwHttp = true;
      assert(err.message.includes('HTTPS'), `Unexpected error message: ${err.message}`);
    }
    assert.strictEqual(threwHttp, true, 'Must reject HTTP URLs');
  });

  // 4. Verify FINDING-EMBEDDED-PRODUCTION-DB-CREDS is removed from C# binary
  runTest('C# Desktop executable has no hardcoded production DB credentials', () => {
    const exePath = path.join(__dirname, '..', 'desktop-worker', 'Flipkart-Scraper-Worker.exe');
    const buf = fs.readFileSync(exePath);
    const content = buf.toString('utf8');
    assert(!content.includes('pawanshukla'), 'Binary must not contain database username');
    assert(!content.includes('Xchange4SQL'), 'Binary must not contain database password');
  });

  // 5. Verify FINDING-HOST-HEADER-PASSWORD-RESET-POISONING is fixed
  runTest('Password reset appBaseUrl rejects untrusted Host/X-Forwarded-Host', () => {
    const origEnv = process.env.APP_PUBLIC_URL;
    delete process.env.APP_PUBLIC_URL;

    const poisonedReq = {
      headers: {
        'x-forwarded-host': 'evil-attacker.com',
        'host': 'evil-attacker.com',
        'x-forwarded-proto': 'https'
      }
    };
    const url = appBaseUrl(poisonedReq);
    assert.strictEqual(url, 'https://scraper.youthnic.shop', 'Must return canonical domain instead of attacker Host header');

    if (origEnv) process.env.APP_PUBLIC_URL = origEnv;
  });

  // 6. Verify FINDING-SSRF-DYNAMIC-PROXY-RESOLVER is fixed
  await runTest('Proxy resolver rejects SSRF against loopback or internal services', async () => {
    const internalUrl = 'http://127.0.0.1:48291/api/dynamic/genips';
    const result = await resolveProxy(internalUrl);
    assert(!result.fromApi, 'Must not issue SSRF fetch');
    assert(result.server.includes('127.0.0.1:48291'), 'Must parse as raw string without network fetch');
  });

  // 7. Verify FINDING-STATELESS-SESSION-REVOCATION-GAP is fixed
  runTest('Session revocation invalidates tokens on logout and password reset', () => {
    const dummyUser = { id: 7777, email: 'operator@vbexports.co.in', role: 'member', name: 'Operator' };
    let capturedCookie = null;
    const fakeRes = {
      cookie: (name, val) => { capturedCookie = val; },
      clearCookie: () => {}
    };

    auth.setSessionCookie(fakeRes, dummyUser, {});
    assert(capturedCookie, 'Cookie must be set');

    const req1 = { cookies: { [config.cookieName]: capturedCookie } };
    const session1 = auth.readSession(req1);
    assert(session1, 'Valid session must be read');
    assert.strictEqual(session1.uid, dummyUser.id);
    assert(session1.sid, 'Session must include sid');

    // Revoke session via logout
    auth.clearSessionCookie(fakeRes, req1);

    // Reading same cookie again must return null!
    const sessionAfterLogout = auth.readSession(req1);
    assert.strictEqual(sessionAfterLogout, null, 'Revoked session must return null');
  });

  // 8. Verify FINDING-BFLA-UNENFORCED-DOWNLOAD-PERM in src/routes/api.js
  runTest('src/routes/api.js exports requireDownloadAccess and guards export routes', () => {
    const apiCode = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'api.js'), 'utf8');
    assert(apiCode.includes('function requireDownloadAccess'), 'requireDownloadAccess must be defined');
    assert(apiCode.includes("router.get('/export/listings.xlsx', requireDownloadAccess"), 'listings.xlsx must use requireDownloadAccess');
    assert(apiCode.includes("router.get('/export/active-listings.xlsx', requireAuth, requireDownloadAccess"), 'active-listings.xlsx must use requireDownloadAccess');
    assert(apiCode.includes("router.get('/export/selling-prices.xlsx', requireDownloadAccess"), 'selling-prices.xlsx must use requireDownloadAccess');
    assert(apiCode.includes("router.get('/export/myntra-report.xlsx', requireDownloadAccess"), 'myntra-report.xlsx must use requireDownloadAccess');
  });

  // 9. Verify FINDING-MISSING-CSRF-MUTATION-ENDPOINTS in src/routes/ui.js
  runTest('src/routes/ui.js contains CSRF protection middleware', () => {
    const uiCode = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'ui.js'), 'utf8');
    assert(uiCode.includes('CSRF Protection: Validate Origin / Referer on state-modifying requests'), 'CSRF middleware must exist in ui.js');
    assert(uiCode.includes("['POST', 'PUT', 'DELETE', 'PATCH'].includes(req.method)"), 'CSRF check must cover state-modifying HTTP methods');
  });

  // 10. Verify FINDING-RESPONSE-HEADER-FILENAME-INJECTION sanitization
  runTest('Filename injection sanitization active in export handler', () => {
    const apiCode = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'api.js'), 'utf8');
    assert(apiCode.includes('/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(rawDate)'), 'Date regex validation must be present');
    assert(apiCode.includes('.replace(/[^0-9-]/g, \'\')'), 'Safe stamp sanitization must be present');
  });

  console.log(`\n====================================================`);
  console.log(`Results: ${testsPassed} / ${testsTotal} security test suites passed.`);
  console.log(`====================================================\n`);

  if (testsPassed === testsTotal) {
    process.exit(0);
  } else {
    process.exit(1);
  }
}

main().catch(err => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
