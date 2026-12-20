'use strict';

/**
 * Verifies install-folder layout, download routing & automatic cleanup, and
 * durable Flipkart cookie/session persistence inside the installed directory:
 * 1. build-desktop-worker.ps1 & FlipkartWorkerInstaller.cs pre-create data/downloads,
 *    data/sessions, data/staging/*, and chrome profile folders at install time,
 *    clean stale downloads on reinstall, preserve worker-config.json & cookies/profiles,
 *    and keep FlipkartWorkerInstaller.cs C# 5 compatible.
 * 2. data-dir.js ensureWorkingDirectories() & resolveDownloadsDir() create all
 *    working directories inside WORKER_DATA_DIR.
 * 3. src/config.js routes downloadDir into <WORKER_DATA_DIR>/downloads when
 *    WORKER_DATA_DIR is set, and workers set config.downloadDir + DOWNLOAD_DIR.
 * 4. cleanupDownloadDir() deletes transient downloaded files in data/downloads
 *    (.xlsx, .xls, .csv, .zip, .crdownload, .tmp, report files) while never
 *    touching saved cookies/sessions.
 * 5. session-files.js writes/reads flipkart-session.json,
 *    flipkart-session-cookies.json, and sessions/flipkart.json in WORKER_DATA_DIR,
 *    ignores empty overwrites, and marketplace-auth.syncLocalSessionToDb() syncs
 *    them to marketplace_sessions so GET /api/sessions reports valid cookies.
 */

process.env.LOG_LEVEL = process.env.LOG_LEVEL || 'fatal';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { createTestDatabase } = require('../lib/test-db');

const ROOT = path.join(__dirname, '..', '..');

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fdw-99-'));
  const installDir = path.join(tmpRoot, 'InstalledApp');
  const dataDir = path.join(installDir, 'data');
  const db = await createTestDatabase('99_install_cleanup_cookies');

  const savedEnv = { ...process.env };

  try {
    // ------------------------------------------------------------------
    // 1. Build & Installer contracts (C# 5, directories, preservation)
    // ------------------------------------------------------------------
    const buildPs1 = fs.readFileSync(path.join(ROOT, 'build-desktop-worker.ps1'), 'utf8');
    for (const relDir of [
      'data\\chrome-seller-profile',
      'data\\chrome-recall-profile',
      'data\\chrome-active-listings-profile',
      'data\\downloads',
      'data\\sessions',
      'data\\staging\\offers',
      'data\\staging\\prices',
    ]) {
      assert.ok(buildPs1.includes(relDir), `build-desktop-worker.ps1 must create ${relDir}`);
    }

    const installerCs = fs.readFileSync(
      path.join(ROOT, 'desktop-worker', 'Installer', 'FlipkartWorkerInstaller.cs'),
      'utf8'
    );
    assert.ok(installerCs.includes('EnsureWorkingDirectories(targetDir)'), 'Installer must pre-create working directories');
    assert.ok(installerCs.includes('CleanupStaleDownloads('), 'Installer must clear stale downloads on reinstall');
    assert.ok(installerCs.includes('ShouldPreserveExistingFile('), 'Installer must preserve existing config & session data on reinstall');
    assert.ok(installerCs.includes('"downloads"'), 'Installer must create data/downloads');
    assert.ok(installerCs.includes('"sessions"'), 'Installer must create data/sessions');
    assert.ok(installerCs.includes('"chrome-active-listings-profile"'), 'Installer must create data/chrome-active-listings-profile');
    // Keep C# 5 compatible (.NET Framework 4 csc.exe)
    assert.ok(!/\$\"/.test(installerCs), 'FlipkartWorkerInstaller.cs must avoid C# 6+ interpolated strings ($"")');
    assert.ok(!/\?\./.test(installerCs), 'FlipkartWorkerInstaller.cs must avoid C# 6+ null-conditional (?.)');
    assert.ok(!/\bout\s+var\b/.test(installerCs), 'FlipkartWorkerInstaller.cs must avoid C# 7+ out var');
    console.log('[ok] build & installer contracts verified');

    // ------------------------------------------------------------------
    // 2. data-dir.js ensureWorkingDirectories + resolveDownloadsDir
    // ------------------------------------------------------------------
    const { ensureWorkingDirectories, resolveDownloadsDir } = require(
      path.join(ROOT, 'desktop-worker', 'src', 'utils', 'data-dir')
    );
    ensureWorkingDirectories(dataDir);
    const dlDir = resolveDownloadsDir(dataDir);
    assert.strictEqual(dlDir, path.join(dataDir, 'downloads'));
    for (const sub of [
      'downloads',
      'sessions',
      path.join('staging', 'offers'),
      path.join('staging', 'prices'),
      'chrome-seller-profile',
      'chrome-recall-profile',
      'chrome-active-listings-profile',
    ]) {
      assert.ok(fs.existsSync(path.join(dataDir, sub)), `Expected working dir ${sub} in dataDir`);
    }
    console.log('[ok] ensureWorkingDirectories & resolveDownloadsDir verified');

    // ------------------------------------------------------------------
    // 3. src/config.js routes downloadDir inside WORKER_DATA_DIR/downloads
    // ------------------------------------------------------------------
    const probeScript = `
      const config = require('./src/config');
      process.stdout.write(JSON.stringify({ downloadDir: config.downloadDir }));
    `;
    const cfgProbe = spawnSync(process.execPath, ['-e', probeScript], {
      cwd: ROOT,
      env: {
        ...process.env,
        DATABASE_URL: db.url,
        WORKER_DATA_DIR: dataDir,
        DOWNLOAD_DIR: '',
      },
      encoding: 'utf8',
    });
    assert.strictEqual(cfgProbe.status, 0, `config probe failed: ${cfgProbe.stderr}`);
    const parsedCfg = JSON.parse(cfgProbe.stdout);
    assert.strictEqual(
      path.resolve(parsedCfg.downloadDir),
      path.resolve(path.join(dataDir, 'downloads')),
      'src/config.js must route downloadDir into WORKER_DATA_DIR/downloads'
    );
    console.log('[ok] src/config.js downloadDir routing verified');

    // ------------------------------------------------------------------
    // 4. Shared Flipkart cookie persistence & DB sync in WORKER_DATA_DIR
    // ------------------------------------------------------------------
    process.env.DATABASE_URL = db.url;
    process.env.WORKER_DATA_DIR = dataDir;
    process.env.DOWNLOAD_DIR = dlDir;

    const sessionFiles = require(path.join(ROOT, 'src', 'scraper', 'session-files'));
    const sampleCookies = [
      { name: 'fk_seller_tok', value: 'abc123', domain: '.flipkart.com', path: '/', expires: Math.floor(Date.now() / 1000) + 86400 * 30 },
      { name: 'JSESSIONID', value: 'xyz789', domain: 'seller.flipkart.com', path: '/' },
    ];
    const writtenDirs = sessionFiles.writeLocalFlipkartSessionFiles({
      email: 'seller@example.com',
      cookies: sampleCookies,
      localStorageData: { fk_seller_state: 'active' },
    });
    assert.ok(writtenDirs.includes(path.resolve(dataDir)), 'session-files must write into WORKER_DATA_DIR');
    assert.ok(fs.existsSync(path.join(dataDir, 'flipkart-session.json')), 'flipkart-session.json must exist');
    assert.ok(fs.existsSync(path.join(dataDir, 'flipkart-session-cookies.json')), 'flipkart-session-cookies.json must exist');
    assert.ok(fs.existsSync(path.join(dataDir, 'sessions', 'flipkart.json')), 'sessions/flipkart.json must exist');

    // Empty cookie capture must NEVER overwrite existing saved cookies
    const emptyWrite = sessionFiles.writeLocalFlipkartSessionFiles({ email: 'seller@example.com', cookies: [] });
    assert.strictEqual(emptyWrite.length, 0, 'Empty cookies array must be a no-op');

    const loaded = sessionFiles.readLocalFlipkartSessionFiles('seller@example.com');
    assert.ok(loaded && Array.isArray(loaded.cookies_json), 'readLocalFlipkartSessionFiles must return cookies');
    assert.strictEqual(loaded.cookies_json.length, 2);
    assert.strictEqual(loaded.seller_email, 'seller@example.com');
    assert.strictEqual(loaded.local_storage.fk_seller_state, 'active');

    // Sync local session to DB via desktop-worker marketplace-auth
    const marketplaceAuth = require(path.join(ROOT, 'desktop-worker', 'src', 'auth', 'marketplace-auth'));
    const syncRes = await marketplaceAuth.syncLocalSessionToDb('flipkart', { method: 'cookies' });
    assert.strictEqual(syncRes.synced, true);
    assert.strictEqual(syncRes.cookieCount, 2);
    const mpStatus = await marketplaceAuth.getSessionStatus('flipkart');
    assert.strictEqual(mpStatus.state, 'valid');
    assert.strictEqual(mpStatus.cookieCount, 2);
    console.log('[ok] shared Flipkart cookie/session persistence & DB sync verified');

    // ------------------------------------------------------------------
    // 5. cleanupDownloadDir deletes downloaded files, preserves sessions
    // ------------------------------------------------------------------
    const config = require(path.join(ROOT, 'src', 'config'));
    config.downloadDir = dlDir;
    const { cleanupDownloadDir } = require(path.join(ROOT, 'src', 'scraper', 'offer-details'));

    const transientFiles = [
      'active_listings_report.xlsx',
      'offer_mapped_12345.csv',
      'recall_detail_999.xls',
      'bulk_recall.zip',
      'partial_download.crdownload',
      'working_temp.tmp',
      'export_meta.json',
    ];
    for (const f of transientFiles) {
      fs.writeFileSync(path.join(dlDir, f), 'test-payload', 'utf8');
    }
    cleanupDownloadDir();
    for (const f of transientFiles) {
      assert.strictEqual(fs.existsSync(path.join(dlDir, f)), false, `Expected ${f} to be deleted from data/downloads`);
    }
    // Saved cookies & sessions must still exist untouched
    assert.ok(fs.existsSync(path.join(dataDir, 'sessions', 'flipkart.json')));
    assert.ok(fs.existsSync(path.join(dataDir, 'flipkart-session.json')));
    assert.ok(fs.existsSync(path.join(dataDir, 'flipkart-session-cookies.json')));
    console.log('[ok] cleanupDownloadDir deletes all downloaded artifacts while preserving cookies');

    // ------------------------------------------------------------------
    // 6. Worker & runner cleanup/download/session wiring checks
    // ------------------------------------------------------------------
    const activeRunner = fs.readFileSync(path.join(ROOT, 'src', 'scraper', 'active-listings-runner.js'), 'utf8');
    assert.ok(activeRunner.includes('cleanupDownloadDir()'), 'active-listings-runner must call cleanupDownloadDir() in finally');
    assert.ok(activeRunner.includes('fs.unlinkSync(downloadedFilePath)'), 'active-listings-runner must unlink downloadedFilePath in finally');
    assert.ok(activeRunner.includes("require('./session-files')"), 'active-listings-runner must use shared session-files helper');
    assert.ok(activeRunner.includes('chrome-active-listings-profile'), 'active-listings-runner must use WORKER_DATA_DIR profile');

    const recallRunner = fs.readFileSync(path.join(ROOT, 'src', 'scraper', 'recall-runner.js'), 'utf8');
    assert.ok(recallRunner.includes("require('./session-files')"), 'recall-runner must use shared session-files helper');
    assert.ok(recallRunner.includes('cleanupDownloadDir()'), 'recall-runner must clean up downloads');

    for (const rel of [
      path.join('desktop-worker', 'src', 'scraper', 'active-listings-worker.js'),
      path.join('desktop-worker', 'src', 'scraper', 'recall-worker.js'),
      path.join('desktop-worker', 'src', 'scraper', 'offer-worker.js'),
    ]) {
      const code = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.ok(code.includes('cleanupDownloadDir()'), `${rel} must call cleanupDownloadDir()`);
      assert.ok(/downloads|resolveDownloadsDir/.test(code), `${rel} must route downloads into DATA_DIR/downloads`);
    }

    const serverSrc = fs.readFileSync(path.join(ROOT, 'desktop-worker', 'src', 'server.js'), 'utf8');
    assert.ok(serverSrc.includes('ensureWorkingDirectories(DATA_DIR)'), 'server.js must ensure working dirs at boot');
    assert.ok(serverSrc.includes('process.env.DOWNLOAD_DIR = DOWNLOAD_DIR'), 'server.js must set process.env.DOWNLOAD_DIR before scrapers load');

    const localScraperSrc = fs.readFileSync(path.join(ROOT, 'src', 'scraper', 'local-offer-scraper.js'), 'utf8');
    assert.ok(localScraperSrc.includes('WORKER_DATA_DIR'), 'local-offer-scraper.js must respect WORKER_DATA_DIR');
    assert.ok(!localScraperSrc.includes("path.join(__dirname, '..', '..', 'tmp', 'downloads')"), 'local-offer-scraper.js must not hardcode tmp/downloads');
    console.log('[ok] worker & runner cleanup/session wiring checks passed');

    // ------------------------------------------------------------------
    // 7. Live process boot of desktop-worker/src/server.js creates all
    //    data/ subdirectories in an empty WORKER_DATA_DIR
    // ------------------------------------------------------------------
    const bootRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fdw-99-boot-'));
    try {
      const bootDataDir = path.join(bootRoot, 'data');
      const bootProbe = spawnSync(
        process.execPath,
        [
          '-e',
          `require('./desktop-worker/src/server'); setTimeout(() => process.exit(0), 250);`,
        ],
        {
          cwd: ROOT,
          env: {
            ...process.env,
            DATABASE_URL: db.url,
            WORKER_DATA_DIR: bootDataDir,
            WORKER_CONFIG_PATH: path.join(bootRoot, 'worker-config.json'),
            DESKTOP_NO_AUTOSTART: '1',
            DESKTOP_PORT: '0',
          },
          encoding: 'utf8',
          timeout: 15000,
        }
      );
      assert.strictEqual(bootProbe.status, 0, `server boot probe failed: ${bootProbe.stderr}`);
      for (const sub of [
        'downloads',
        'sessions',
        path.join('staging', 'offers'),
        path.join('staging', 'prices'),
        'chrome-seller-profile',
        'chrome-recall-profile',
        'chrome-active-listings-profile',
      ]) {
        assert.ok(fs.existsSync(path.join(bootDataDir, sub)), `Server boot did not create ${sub}`);
      }
      console.log('[ok] desktop server boot directory creation verified');
    } finally {
      try { fs.rmSync(bootRoot, { recursive: true, force: true }); } catch (_) {}
    }

    console.log('\n[99] All install-folder, download cleanup & cookie persistence tests PASSED!');
  } finally {
    process.env = savedEnv;
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) {}
    await db.drop().catch(() => {});
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
