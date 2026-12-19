'use strict';

/**
 * Desktop self-update (auto-updater): checksum helpers, apply-script
 * generation, and the AutoUpdater loop (boot/interval check → verified
 * download → idle-gated install → restart, with failure backoff).
 * No database or network: the GitHub updater is faked at the AutoUpdater
 * boundary and transports stay behind the existing https helpers.
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DESKTOP = path.join(__dirname, '..', '..', 'desktop-worker', 'src');
const githubUpdater = require(path.join(DESKTOP, 'updater', 'github-updater'));
const { AutoUpdater } = require(path.join(DESKTOP, 'updater', 'auto-updater'));
const I = githubUpdater._internals;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function fakeUpdater({ update = null, failStage = false, checkDelayMs = 0 } = {}) {
  return {
    calls: { check: 0, stage: 0, prepare: 0 },
    stageOpts: null,
    async checkForUpdates() {
      this.calls.check += 1;
      if (checkDelayMs) await sleep(checkDelayMs);
      return update || { hasUpdate: false, currentVersion: '1.0.0' };
    },
    async downloadAndStage(opts) {
      this.calls.stage += 1;
      this.stageOpts = opts;
      if (failStage) throw new Error('Downloaded update checksum mismatch — refusing to install.');
      if (opts.onProgress) opts.onProgress({ downloaded: 50, totalBytes: 100, percent: 50 });
      return { zipPath: '/tmp/fake-update.zip', sha256: 'beef', checksumVerified: true };
    },
    prepareApplyBatch(zipPath) {
      this.calls.prepare += 1;
      assert.strictEqual(zipPath, '/tmp/fake-update.zip');
      return { batchPath: '/tmp/apply-and-restart.bat' };
    },
    triggerRestartUpdate() {
      throw new Error('real trigger must not be called in tests');
    },
  };
}

const UPDATE_INFO = {
  hasUpdate: true,
  currentVersion: '1.0.0',
  latestVersion: '1.1.0',
  releaseTag: 'v1.1.0',
  releaseName: 'Flipkart Scraper Desktop Worker v1.1.0',
  downloadUrl: 'https://github.com/pawanshukla500/scraper-youthnic/releases/download/v1.1.0/Flipkart-Scraper-Worker-Windows.zip',
  checksumUrl: 'https://github.com/pawanshukla500/scraper-youthnic/releases/download/v1.1.0/checksums.txt',
  assetName: 'Flipkart-Scraper-Worker-Windows.zip',
  assetDigest: 'abc123digest',
};

async function main() {
  // --- version + checksum pure helpers --------------------------------------
  assert.strictEqual(I.isNewerVersion('v1.2.0', '1.1.9'), true);
  assert.strictEqual(I.isNewerVersion('v1.1.0', '1.1.0'), false);
  assert.strictEqual(I.isNewerVersion('1.0.9', 'v1.1.0'), false);
  assert.strictEqual(I.isNewerVersion('v2.0.0', '1.9.9'), true);

  const hashA = 'a'.repeat(64);
  const hashB = 'b'.repeat(64);
  const parsed = I.parseChecksums(`${hashA}  other.zip\n${hashB} *Flipkart-Scraper-Worker-Windows.zip\nnot a checksum line\n`);
  assert.strictEqual(parsed.get('other.zip'), hashA);
  assert.strictEqual(parsed.get('Flipkart-Scraper-Worker-Windows.zip'), hashB);
  assert.strictEqual(
    await I.fetchExpectedChecksum('https://github.com/x/checksums.txt', 'Flipkart-Scraper-Worker-Windows.zip', async () => `${hashA}  other.zip\n${hashB}  Flipkart-Scraper-Worker-Windows.zip`),
    hashB
  );
  assert.strictEqual(
    await I.fetchExpectedChecksum('https://github.com/x/checksums.txt', 'missing.zip', async () => `${hashA}  other.zip`),
    hashA,
    'falls back to first zip entry'
  );

  const tmpFile = path.join(os.tmpdir(), `auto-update-test-${process.pid}.bin`);
  fs.writeFileSync(tmpFile, 'fake update payload');
  const expectedSha = crypto.createHash('sha256').update('fake update payload').digest('hex');
  assert.strictEqual(await I.sha256File(tmpFile), expectedSha);
  assert.strictEqual(I.verifyZipChecksum(expectedSha, expectedSha.toUpperCase()), true);
  assert.strictEqual(I.verifyZipChecksum(expectedSha, hashA), false);
  fs.unlinkSync(tmpFile);

  assert.throws(() => I.assertTrustedHttpsUrl('http://github.com/x.zip'), /HTTPS/);
  assert.throws(() => I.assertTrustedHttpsUrl('https://evil.example.com/x.zip'), /Untrusted/);
  I.assertTrustedHttpsUrl('https://github.com/x/y.zip');
  console.log('ok: version compare, checksum parse/fetch/verify, trusted-host gate');

  // --- apply script generation -------------------------------------------------
  const ps1 = I.buildApplyPowerShellScript({ rootAppDir: 'C:\\Worker', zipPath: 'C:\\Worker\\data\\updates\\latest-update.zip', port: 48291 });
  assert.match(ps1, /Expand-Archive/);
  assert.match(ps1, /worker-config\.json/);
  assert.match(ps1, /http:\/\/127\.0\.0\.1:48291\/api\/auth\/me/);
  assert.match(ps1, /rolling back/);
  assert.match(ps1, /Copy-Item \$bak \$dest/);
  const itemsLine = ps1.split('\n').find((l) => l.includes('$items = @('));
  assert.ok(itemsLine && !itemsLine.includes("'data'"), 'backup never includes data/');
  assert.match(ps1, /Flipkart-Scraper-Worker\.exe/);

  const prepared = githubUpdater.prepareApplyBatch('/tmp/fake-update.zip', { port: 49999 });
  assert.ok(fs.existsSync(prepared.batchPath));
  assert.ok(fs.existsSync(prepared.scriptPath));
  const writtenPs1 = fs.readFileSync(prepared.scriptPath, 'utf8');
  assert.match(writtenPs1, /127\.0\.0\.1:49999/);
  assert.match(fs.readFileSync(prepared.batchPath, 'utf8'), /apply-update\.ps1/);
  fs.unlinkSync(prepared.batchPath);
  fs.unlinkSync(prepared.scriptPath);
  console.log('ok: apply script backs up, preserves config/data, health-checks, rolls back');

  // --- AutoUpdater: up to date ---------------------------------------------------
  {
    const updater = fakeUpdater();
    const au = new AutoUpdater({ updater, log: () => {} });
    const outcome = await au.checkAndUpdateNow();
    assert.strictEqual(outcome.hasUpdate, false);
    assert.strictEqual(updater.calls.stage, 0);
    assert.strictEqual(au.getStatus().state, 'up-to-date');
  }

  // --- AutoUpdater: update while idle installs immediately -----------------------
  {
    const updater = fakeUpdater({ update: UPDATE_INFO });
    let restartedWith = null;
    const au = new AutoUpdater({
      updater,
      log: () => {},
      triggerRestart: (batchPath) => { restartedWith = batchPath; },
    });
    const outcome = await au.checkAndUpdateNow();
    assert.strictEqual(outcome.ok, true);
    assert.strictEqual(outcome.applied, true);
    assert.strictEqual(restartedWith, '/tmp/apply-and-restart.bat');
    assert.strictEqual(au.getStatus().pendingVersion, '1.1.0');
    assert.strictEqual(updater.stageOpts.checksumUrl, UPDATE_INFO.checksumUrl);
    assert.strictEqual(updater.stageOpts.expectedSha256, UPDATE_INFO.assetDigest);
  }

  // --- AutoUpdater: busy defers install until idle --------------------------------
  {
    const updater = fakeUpdater({ update: UPDATE_INFO });
    let busy = true;
    let restarted = false;
    const au = new AutoUpdater({
      updater,
      isBusy: () => busy,
      log: () => {},
      triggerRestart: () => { restarted = true; },
    });
    const outcome = await au.checkAndUpdateNow();
    assert.strictEqual(outcome.deferred, true);
    assert.strictEqual(restarted, false);
    assert.strictEqual(au.getStatus().state, 'downloaded');
    assert.strictEqual(await au.applyPending(), false, 'still busy: no install');
    busy = false;
    assert.strictEqual(await au.applyPending(), true);
    assert.strictEqual(restarted, true);
  }

  // --- AutoUpdater: checksum/stage failure records + backoff -----------------------
  {
    const updater = fakeUpdater({ update: UPDATE_INFO, failStage: true });
    let restarted = false;
    const au = new AutoUpdater({
      updater,
      log: () => {},
      triggerRestart: () => { restarted = true; },
    });
    const outcome = await au.checkAndUpdateNow();
    assert.strictEqual(outcome.ok, false);
    assert.match(outcome.error, /checksum mismatch/);
    assert.strictEqual(restarted, false);
    assert.strictEqual(au.getStatus().state, 'failed');
    assert.strictEqual(au.getStatus().consecutiveFailures, 1);
    assert.strictEqual(au._backoffMs(), au.checkIntervalMs * 2);
  }

  // --- AutoUpdater: disabled + dedupe + checksum opt-out ----------------------------
  {
    const updater = fakeUpdater({ update: UPDATE_INFO });
    const au = new AutoUpdater({ updater, enabled: false, log: () => {} });
    assert.deepStrictEqual(await au.checkAndUpdateNow(), { skipped: 'disabled' });
    assert.strictEqual(updater.calls.check, 0);
  }
  {
    const updater = fakeUpdater({ update: UPDATE_INFO, checkDelayMs: 40 });
    const au = new AutoUpdater({ updater, log: () => {}, triggerRestart: () => {} });
    const [a, b] = await Promise.all([au.checkAndUpdateNow(), au.checkAndUpdateNow()]);
    assert.strictEqual(a, b, 'concurrent checks share one run');
    assert.strictEqual(updater.calls.check, 1);
  }
  {
    const updater = fakeUpdater({ update: UPDATE_INFO });
    const au = new AutoUpdater({ updater, log: () => {}, triggerRestart: () => {}, verifyChecksums: false });
    await au.checkAndUpdateNow();
    assert.strictEqual(updater.stageOpts.checksumUrl, null);
    assert.strictEqual(updater.stageOpts.expectedSha256, null);
  }
  console.log('ok: auto-updater idle install, busy deferral, failure backoff, disabled, dedupe');

  console.log('60-auto-update: OK');
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error('60-auto-update failed:', err && err.stack ? err.stack : err);
    process.exit(1);
  }
);
