'use strict';
// Regression: the DPAPI helper passed the mode as a trailing argument after `-Command <script>`. PowerShell
// appends that to the command text and leaves $args empty, so protect() ran Unprotect, threw, and the store
// silently fell back to AES on every Windows PC. The real DPAPI round trip runs on Windows in
// scripts/windows-smoke.ps1; this test pins the invocation shape on any OS.

const assert = require('assert');
const childProcess = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const calls = [];
const realExec = childProcess.execFileSync;
childProcess.execFileSync = (file, args, opts) => {
  calls.push({ file, args, opts });
  // Fake "DPAPI": reverse the base64 text so protect/unprotect are inverses and nothing is plaintext.
  const raw = Buffer.from(String(opts.input), 'base64');
  return Buffer.from(Buffer.from(raw).reverse().toString('base64'));
};
const platform = Object.getOwnPropertyDescriptor(process, 'platform');
Object.defineProperty(process, 'platform', { value: 'win32' });

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dpapi-shape-'));
try {
  delete require.cache[require.resolve('../../desktop-worker/src/agent/secure-store.js')];
  const { createSecureStore } = require('../../desktop-worker/src/agent/secure-store.js');
  const store = createSecureStore({ dataDir: dir });
  const secret = { token: 'fdw_not_a_real_token' };
  store.save('probe', secret);

  const entry = JSON.parse(fs.readFileSync(path.join(dir, 'probe.secure.json'), 'utf8'));
  assert.strictEqual(entry.mode, 'dpapi', 'uses DPAPI when the helper succeeds');
  assert.deepStrictEqual(store.load('probe'), secret);

  assert.strictEqual(calls.length, 2, 'one protect and one unprotect call');
  const [protect, unprotect] = calls;
  for (const c of calls) {
    assert.match(c.file, /powershell/i);
    const cmdIdx = c.args.indexOf('-Command');
    assert.ok(cmdIdx >= 0 && c.args.length === cmdIdx + 2, 'nothing may follow the script text after -Command (it would be appended to it)');
    assert.ok(/\$env:FDW_DPAPI_MODE/.test(c.args[cmdIdx + 1]), 'the script reads the mode from the environment');
    assert.ok(!/\$args/.test(c.args[cmdIdx + 1]), 'the script must not depend on $args');
  }
  assert.strictEqual(protect.opts.env.FDW_DPAPI_MODE, 'protect');
  assert.strictEqual(unprotect.opts.env.FDW_DPAPI_MODE, 'unprotect');
  console.log('Secure store DPAPI invocation: OK');
} finally {
  childProcess.execFileSync = realExec;
  Object.defineProperty(process, 'platform', platform);
  fs.rmSync(dir, { recursive: true, force: true });
}
