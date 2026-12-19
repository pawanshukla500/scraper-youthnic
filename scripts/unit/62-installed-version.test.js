'use strict';

/**
 * The installed version must come from version.json (shipped inside the release zip, replaced by every update),
 * not from worker-config.json: the update script restores the operator's config from backup, so after an update
 * the config still says the OLD version. Reading it would offer the same update again on every check.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'installed-version-'));
process.env.WORKER_APP_DIR = root;

const updater = require('../../desktop-worker/src/updater/github-updater');
const { readInstalledVersion, isNewerVersion } = updater._internals;

try {
  // no version.json (a source checkout or a pre-version.json install): the config is the fallback
  fs.writeFileSync(path.join(root, 'worker-config.json'), JSON.stringify({ version: '1.0.0', githubRepo: 'x/y' }));
  assert.strictEqual(readInstalledVersion(), '1.0.0');

  // version.json wins over a stale restored config
  fs.writeFileSync(path.join(root, 'version.json'), JSON.stringify({ version: '1.4.2' }));
  assert.strictEqual(readInstalledVersion(), '1.4.2');
  assert.strictEqual(updater.getCurrentVersion(), '1.4.2');

  // the update that was just installed is not offered again, a newer one is
  assert.strictEqual(isNewerVersion('1.4.2', updater.getCurrentVersion()), false);
  assert.strictEqual(isNewerVersion('v1.5.0', updater.getCurrentVersion()), true);

  // a leading v and a damaged file are handled
  fs.writeFileSync(path.join(root, 'version.json'), JSON.stringify({ version: 'v2.0.1' }));
  assert.strictEqual(readInstalledVersion(), '2.0.1');
  fs.writeFileSync(path.join(root, 'version.json'), '{not json');
  assert.strictEqual(readInstalledVersion(), '1.0.0', 'a damaged version.json falls back to the config');
  fs.writeFileSync(path.join(root, 'version.json'), JSON.stringify({ version: 'latest' }));
  assert.strictEqual(readInstalledVersion(), '1.0.0', 'a non-version value is ignored');

  // the update script keeps the version stamp consistent with the code it restores on rollback
  const ps1 = updater._internals.buildApplyPowerShellScript({ rootAppDir: 'C:\\Worker', zipPath: 'C:\\Worker\\data\\updates\\latest-update.zip', port: 48291 });
  const itemLines = ps1.split('\n').filter((l) => l.includes('$items = @('));
  assert.strictEqual(itemLines.length, 2, 'backup and rollback each list the items');
  assert.ok(itemLines.every((l) => l.includes("'version.json'")), 'version.json is backed up and restored with the code');
  assert.match(ps1, /elseif \(\$item -eq 'version\.json' -and \(Test-Path \$dest\)\)/, 'a rollback to an install without version.json removes the new stamp');

  console.log('62-installed-version: OK');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
