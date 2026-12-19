'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { normalizeVersion, stampRelease } = require('../stamp-release-version');

assert.strictEqual(normalizeVersion('v1.2.3'), '1.2.3');
assert.strictEqual(normalizeVersion('10.20.30'), '10.20.30');
for (const bad of ['', 'latest', 'v1.2', '1.2.3-beta', 'v1.2.3.4', '../1.2.3', undefined]) {
  assert.throws(() => normalizeVersion(bad), /Invalid release version/, `rejects ${JSON.stringify(bad)}`);
}

const out = fs.mkdtempSync(path.join(os.tmpdir(), 'stamp-test-'));
stampRelease({ version: 'v3.4.5', outDir: out });
const cfg = JSON.parse(fs.readFileSync(path.join(out, 'worker-config.json'), 'utf8'));
const ver = JSON.parse(fs.readFileSync(path.join(out, 'version.json'), 'utf8'));
assert.strictEqual(cfg.version, '3.4.5');
assert.strictEqual(ver.version, '3.4.5');
assert.ok(cfg.scheduler && cfg.scheduler.tasks, 'example scheduler block is preserved');

// CLI: success and failure exit codes
const ok = spawnSync(process.execPath, [path.join(__dirname, '..', 'stamp-release-version.js'), 'v1.0.1', out]);
assert.strictEqual(ok.status, 0);
assert.strictEqual(JSON.parse(fs.readFileSync(path.join(out, 'version.json'), 'utf8')).version, '1.0.1');
const bad = spawnSync(process.execPath, [path.join(__dirname, '..', 'stamp-release-version.js'), 'oops', out]);
assert.notStrictEqual(bad.status, 0);
assert.match(String(bad.stderr), /Invalid release version/);
assert.strictEqual(JSON.parse(fs.readFileSync(path.join(out, 'version.json'), 'utf8')).version, '1.0.1', 'failed run leaves previous stamp intact');

fs.rmSync(out, { recursive: true, force: true });

// Build script guard: PowerShell 7 passes backtick-escaped quotes to native programs literally, which made
// csc read "/res:..." as a source file (CS2001) and failed the first Windows release build.
const ps1 = fs.readFileSync(path.join(__dirname, '..', '..', 'build-desktop-worker.ps1'), 'utf8');
const cscLines = ps1.split(/\r?\n/).filter((l) => /^\s*&\s+\$CscPath\b/.test(l));
assert.ok(cscLines.length >= 2, 'both csc invocations are present');
for (const l of cscLines) assert.ok(!l.includes('`"'), 'csc arguments must not embed backtick-escaped quotes: ' + l.trim().slice(0, 80));

console.log('Release stamp: OK');
