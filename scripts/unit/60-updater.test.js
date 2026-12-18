'use strict';

/**
 * Auto-updater regression test.
 *  - installed version comes from version.json (shipped inside the release zip), NOT from the
 *    restored worker-config.json -> no "same update offered forever" loop after an update
 *  - canonical asset selection, checksum parsing, checksum URL derivation, SHA-256 verification
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'updater-test-'));
process.env.WORKER_APP_DIR = root;

const updater = require('../../desktop-worker/src/updater/github-updater');
const h = updater.helpers;

async function main() {
  // --- version source -------------------------------------------------------
  fs.writeFileSync(path.join(root, 'worker-config.json'), JSON.stringify({ version: '1.0.0', githubRepo: 'x/y' }));
  assert.strictEqual(h.readInstalledVersion(), '1.0.0', 'falls back to config when version.json is missing');

  fs.writeFileSync(path.join(root, 'version.json'), JSON.stringify({ version: '1.4.2' }));
  assert.strictEqual(h.readInstalledVersion(), '1.4.2', 'version.json wins over a stale restored config');
  assert.strictEqual(updater.getCurrentVersion(), '1.4.2');

  fs.writeFileSync(path.join(root, 'version.json'), '{not json');
  assert.strictEqual(h.readInstalledVersion(), '1.0.0', 'corrupt version.json is ignored');
  fs.writeFileSync(path.join(root, 'version.json'), JSON.stringify({ version: 'banana' }));
  assert.strictEqual(h.readInstalledVersion(), '1.0.0', 'invalid version string is ignored');
  fs.writeFileSync(path.join(root, 'version.json'), JSON.stringify({ version: 'v2.0.1' }));
  assert.strictEqual(h.readInstalledVersion(), '2.0.1', 'leading v is normalised');

  // After an update the zip overwrites version.json while the config backup keeps the OLD version:
  fs.writeFileSync(path.join(root, 'version.json'), JSON.stringify({ version: '1.5.0' }));
  assert.strictEqual(h.isNewerVersion('v1.5.0', h.readInstalledVersion()), false, 'no re-offer of the installed release');
  assert.strictEqual(h.isNewerVersion('v1.5.1', h.readInstalledVersion()), true);

  // --- semver ---------------------------------------------------------------
  assert.strictEqual(h.isNewerVersion('v1.10.0', '1.9.9'), true, 'numeric (not lexical) comparison');
  assert.strictEqual(h.isNewerVersion('1.0.0', '1.0.0'), false);
  assert.strictEqual(h.isNewerVersion('0.9.9', '1.0.0'), false);

  // --- asset selection ------------------------------------------------------
  const assets = [
    { name: 'Flipkart-Scraper-Worker-Setup.exe' },
    { name: 'Flipkart-Scraper-Worker-Windows-v1.5.0.zip' },
    { name: 'Flipkart-Scraper-Worker-Windows.zip' },
    { name: 'checksums.txt' },
  ];
  assert.strictEqual(h.pickReleaseAsset(assets).name, 'Flipkart-Scraper-Worker-Windows.zip');
  assert.strictEqual(h.pickReleaseAsset(assets.slice(0, 2)).name, 'Flipkart-Scraper-Worker-Windows-v1.5.0.zip', 'falls back to any zip');
  assert.strictEqual(h.pickReleaseAsset([{ name: 'a.exe' }]), null, 'no zip => null (never an installer)');
  assert.strictEqual(h.pickReleaseAsset(undefined), null);

  // --- checksums ------------------------------------------------------------
  const hash = 'a'.repeat(64);
  const other = 'B'.repeat(64);
  const text = `${hash}  Flipkart-Scraper-Worker-Windows.zip\r\n${other} *Flipkart-Scraper-Worker-Setup.exe\n`;
  assert.strictEqual(h.findChecksumFor(text, 'Flipkart-Scraper-Worker-Windows.zip'), hash);
  assert.strictEqual(h.findChecksumFor(text, 'Flipkart-Scraper-Worker-Setup.exe'), other.toLowerCase(), 'binary marker + case tolerated');
  assert.strictEqual(h.findChecksumFor(text, 'nope.zip'), null);
  assert.strictEqual(h.findChecksumFor('garbage', 'x'), null);
  assert.strictEqual(h.findChecksumFor(`${'z'.repeat(64)}  x.zip`, 'x.zip'), null, 'non-hex hash rejected');

  assert.strictEqual(
    h.deriveChecksumUrl('https://github.com/o/r/releases/download/v1.5.0/Flipkart-Scraper-Worker-Windows.zip?x=1'),
    'https://github.com/o/r/releases/download/v1.5.0/checksums.txt'
  );
  assert.strictEqual(h.deriveChecksumUrl('not a url'), null);

  const f = path.join(root, 'blob.bin');
  fs.writeFileSync(f, 'hello update');
  const expected = require('crypto').createHash('sha256').update('hello update').digest('hex');
  assert.strictEqual(await h.sha256File(f), expected);

  // --- applyUpdate input guards (never reach the network) --------------------
  await assert.rejects(() => updater.applyUpdate(''), /Invalid downloadUrl/);
  await assert.rejects(() => updater.applyUpdate('http://github.com/a.zip'), /HTTPS/);
  await assert.rejects(() => updater.applyUpdate('https://evil.example.com/a.zip'), /Untrusted update host/);

  fs.rmSync(root, { recursive: true, force: true });
  console.log('Updater: OK');
}

main().catch((err) => {
  console.error('Updater: FAIL -', err.stack || err.message);
  process.exit(1);
});
