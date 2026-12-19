'use strict';
// The Windows smoke test itself only runs on a Windows runner. This keeps its wiring honest on every PR:
// the files it expects must exist in the source tree that build-desktop-worker.ps1 copies into engine\src,
// and the release job must run it before anything is published.

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const smoke = read('scripts/windows-smoke.ps1');
const engineFiles = [...smoke.matchAll(/'(engine\\src\\[^']+)'/g)].map((m) => m[1]);
assert.ok(engineFiles.length >= 4, 'smoke script lists engine files');
for (const rel of engineFiles) {
  const src = path.join(root, 'desktop-worker', 'src', rel.replace(/^engine\\src\\/, '').split('\\').join('/'));
  assert.ok(fs.existsSync(src), `smoke expects ${rel} but ${path.relative(root, src)} is missing`);
}

// UI markers the smoke test greps for must really be in the shipped UI.
const html = read('desktop-worker/src/ui/index.html');
assert.ok(html.includes('agent.js') && html.includes('mp-session-grid'), 'index.html markers');
assert.ok(read('desktop-worker/src/ui/agent.js').includes('FdwAgentUi'), 'agent.js marker');

// Status fields it asserts.
const server = read('desktop-worker/src/server.js');
for (const f of ['appVersion: APP_VERSION', 'databaseUrlPinned', 'supervised:']) assert.ok(server.includes(f), `status field ${f}`);

// Release job: smoke runs after the build, before checksums/upload/release.
const wf = read('.github/workflows/desktop-release.yml');
const iBuild = wf.indexOf('./build-desktop-worker.ps1');
const iSmoke = wf.indexOf('./scripts/windows-smoke.ps1');
const iRelease = wf.indexOf('softprops/action-gh-release');
assert.ok(iBuild > 0 && iSmoke > iBuild && iRelease > iSmoke, 'smoke step sits between the build and the release');

assert.ok(wf.includes('-InstallerPath "Flipkart-Scraper-Worker-Setup.exe"'), 'the release smoke step installs with the real Setup.exe');
assert.ok(read('desktop-worker/Installer/FlipkartWorkerInstaller.cs').includes('"/silent"'), 'the installer has an unattended mode');
const pr = read('.github/workflows/desktop-smoke.yml');
assert.ok(pr.includes('E2E_APP_DIR') && pr.includes('90-e2e-desktop.test.js'), 'PR smoke runs the e2e against the installed package');
assert.ok(read('scripts/unit/90-e2e-desktop.test.js').includes('E2E_APP_DIR'), 'the e2e test honours E2E_APP_DIR');
assert.ok(/pull_request:/.test(pr) && pr.includes('./scripts/windows-smoke.ps1') && pr.includes('./build-desktop-worker.ps1'), 'PR smoke workflow builds then smokes');

assert.ok(fs.existsSync(path.join(root, 'scripts', 'windows-smoke-dpapi.js')), 'dpapi probe exists');
assert.ok(read('scripts/windows-smoke-dpapi.js').includes("process.platform, 'win32'"), 'dpapi probe is Windows-only');
console.log('Windows smoke wiring: OK');
