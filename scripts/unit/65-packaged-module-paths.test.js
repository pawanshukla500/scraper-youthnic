'use strict';
// Regression for a release-blocking bug found by the Windows smoke test: in the packaged app the shared
// modules (<app>\src\config.js ...) are outside <app>\engine, where node_modules lives, so
// `require('dotenv')` failed and the engine crashed before listening. This rebuilds that layout with the
// real src/config.js and the real dotenv and runs it with plain node.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..', '..');
const app = fs.mkdtempSync(path.join(os.tmpdir(), 'fdw-layout-'));

function run(script) {
  const env = { ...process.env, DATABASE_URL: 'postgresql://nobody:none@127.0.0.1:1/none' }; // the engine sets this before loading src/config.js
  delete env.NODE_PATH;
  return spawnSync(process.execPath, [script], { cwd: app, env, encoding: 'utf8' });
}

try {
  // <app>\engine\src (engine sources), <app>\engine\node_modules, <app>\src (shared modules) - as in the zip.
  fs.mkdirSync(path.join(app, 'engine', 'src'), { recursive: true });
  fs.mkdirSync(path.join(app, 'src'), { recursive: true });
  fs.copyFileSync(path.join(root, 'desktop-worker', 'src', 'module-paths.js'), path.join(app, 'engine', 'src', 'module-paths.js'));
  fs.copyFileSync(path.join(root, 'src', 'config.js'), path.join(app, 'src', 'config.js'));
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(app, 'engine', 'node_modules'), 'dir');

  const shared = path.join(app, 'src', 'config.js');
  fs.writeFileSync(path.join(app, 'engine', 'src', 'broken.js'), `require(${JSON.stringify(shared)}); console.log('loaded');`);
  fs.writeFileSync(path.join(app, 'engine', 'src', 'fixed.js'),
    `require('./module-paths').ensureEngineModulesOnPath(); require(${JSON.stringify(shared)}); console.log('loaded');\n` +
    // a worker process started by the engine inherits the environment and must resolve dependencies too
    `const r = require('child_process').spawnSync(process.execPath, ['-e', ${JSON.stringify(`require(${JSON.stringify(shared)}); console.log('child loaded')`)}], { encoding: 'utf8' });\n` +
    `process.stdout.write(r.stdout); if (r.status !== 0) { process.stderr.write(r.stderr); process.exit(r.status || 1); }`);

  const broken = run(path.join(app, 'engine', 'src', 'broken.js'));
  assert.notStrictEqual(broken.status, 0, 'control: without the fix the shared module cannot find its dependency');
  assert.match(broken.stderr, /Cannot find module 'dotenv'/);

  const fixed = run(path.join(app, 'engine', 'src', 'fixed.js'));
  assert.strictEqual(fixed.status, 0, fixed.stderr);
  assert.match(fixed.stdout, /^loaded$/m);
  assert.match(fixed.stdout, /^child loaded$/m, 'child processes inherit NODE_PATH');

  // Idempotent, keeps an existing NODE_PATH, and does nothing in a source checkout (no engine\node_modules).
  const { ensureEngineModulesOnPath } = require(path.join(root, 'desktop-worker', 'src', 'module-paths.js'));
  const lonely = fs.mkdtempSync(path.join(os.tmpdir(), 'fdw-nolayout-'));
  fs.mkdirSync(path.join(lonely, 'engine', 'src'), { recursive: true });
  const before = process.env.NODE_PATH;
  assert.strictEqual(ensureEngineModulesOnPath(path.join(lonely, 'engine', 'src')), null);
  assert.strictEqual(process.env.NODE_PATH, before, 'no change without engine\\node_modules');
  fs.rmSync(lonely, { recursive: true, force: true });

  const first = ensureEngineModulesOnPath(path.join(app, 'engine', 'src'));
  const afterFirst = process.env.NODE_PATH;
  assert.strictEqual(first, path.join(app, 'engine', 'node_modules'));
  assert.strictEqual(ensureEngineModulesOnPath(path.join(app, 'engine', 'src')), first);
  assert.strictEqual(process.env.NODE_PATH, afterFirst, 'second call does not duplicate the entry');
  process.env.NODE_PATH = before === undefined ? '' : before;
  if (before === undefined) delete process.env.NODE_PATH;

  console.log('Packaged module paths: OK');
} finally {
  fs.rmSync(app, { recursive: true, force: true });
}
