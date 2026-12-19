'use strict';
// Run by the PACKAGED node.exe on Windows (see windows-smoke.ps1):
//   engine\runtime\node.exe scripts\windows-smoke-dpapi.js <unzipped app dir>
// Proves that the secure store really uses DPAPI on a Windows machine (not the AES fallback) and round-trips.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const appDir = process.argv[2];
assert.ok(appDir, 'usage: node windows-smoke-dpapi.js <app dir>');
assert.strictEqual(process.platform, 'win32', 'DPAPI smoke must run on Windows');

const { createSecureStore } = require(path.join(appDir, 'engine', 'src', 'agent', 'secure-store.js'));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fdw-dpapi-'));
try {
  const store = createSecureStore({ dataDir: dir });
  const secret = { user: 'seller@example.test', password: 'pw-not-a-real-secret-12345' };
  store.save('probe', secret);

  const raw = fs.readFileSync(path.join(dir, 'probe.secure.json'), 'utf8');
  const entry = JSON.parse(raw);
  assert.strictEqual(entry.mode, 'dpapi', 'expected DPAPI, got ' + entry.mode + ' (fell back to AES)');
  assert.ok(!raw.includes('pw-not-a-real-secret'), 'plaintext must not be on disk');
  assert.deepStrictEqual(store.load('probe'), secret, 'DPAPI round trip');
  assert.strictEqual(store.load('missing'), null);
  console.log('DPAPI secure store OK (mode=' + entry.mode + ')');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
