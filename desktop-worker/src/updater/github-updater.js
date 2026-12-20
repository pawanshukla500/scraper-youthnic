'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { resolveAppLayout, resolveConfigPath } = require('../utils/data-dir');

function findRootAppDir() {
  if (process.env.WORKER_APP_DIR && fs.existsSync(process.env.WORKER_APP_DIR)) {
    return process.env.WORKER_APP_DIR;
  }
  const { appRoot } = resolveAppLayout();
  if (fs.existsSync(path.join(appRoot, 'Flipkart-Scraper-Worker.exe')) ||
      fs.existsSync(path.join(appRoot, 'version.json')) ||
      fs.existsSync(path.join(appRoot, 'worker-config.json'))) {
    return appRoot;
  }
  const candidates = [
    process.cwd(),
    path.resolve(__dirname, '..', '..', '..'), // if inside engine/src/updater -> root
    path.resolve(__dirname, '..', '..'),       // if inside src/updater -> desktop-worker
    path.resolve(__dirname, '..')
  ];
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, 'Flipkart-Scraper-Worker.exe')) ||
        fs.existsSync(path.join(c, 'worker-config.json'))) {
      return c;
    }
  }
  return process.cwd();
}

function loadConfig() {
  const rootDir = findRootAppDir();
  const candidates = [
    resolveConfigPath(),
    path.join(rootDir, 'worker-config.json'),
    path.resolve(__dirname, '..', '..', 'worker-config.json'),
    path.resolve(process.cwd(), 'worker-config.json')
  ];
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) {
        return JSON.parse(fs.readFileSync(c, 'utf8'));
      }
    } catch (_) {}
  }
  return {
    version: '1.0.0',
    githubRepo: 'pawanshukla500/scraper-youthnic'
  };
}

function parseSemver(vStr) {
  const clean = String(vStr || '').replace(/^v/i, '').trim();
  const parts = clean.split('.').map(Number);
  return {
    major: parts[0] || 0,
    minor: parts[1] || 0,
    patch: parts[2] || 0,
    raw: clean
  };
}

/**
 * The installed version comes from version.json, which ships INSIDE the release zip and is therefore replaced
 * on every update. worker-config.json is the operator's file: the update script restores it from backup, so it
 * still holds the OLD version after an update and must never decide the version (otherwise the app is offered
 * the same update again every check, forever).
 */
function readInstalledVersion() {
  const rootDir = findRootAppDir();
  const candidates = [
    path.join(rootDir, 'version.json'),
    path.resolve(__dirname, '..', '..', 'version.json'),
    path.resolve(__dirname, '..', '..', '..', 'version.json'),
  ];
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) {
        const v = JSON.parse(fs.readFileSync(c, 'utf8')).version;
        if (typeof v === 'string' && /^v?\d+\.\d+\.\d+/.test(v.trim())) return parseSemver(v).raw;
      }
    } catch (_) { /* unreadable version.json: fall back to the config */ }
  }
  const cfgVersion = loadConfig().version;
  return cfgVersion ? parseSemver(cfgVersion).raw : '1.0.0';
}

function isNewerVersion(remote, local) {
  const r = parseSemver(remote);
  const l = parseSemver(local);
  if (r.major > l.major) return true;
  if (r.major === l.major && r.minor > l.minor) return true;
  if (r.major === l.major && r.minor === l.minor && r.patch > l.patch) return true;
  return false;
}

function httpsGetJson(url) {
  return new Promise((resolve, reject) => {
    const opts = {
      headers: {
        'User-Agent': 'Flipkart-Scraper-Worker-Desktop-AutoUpdater',
        'Accept': 'application/vnd.github.v3+json'
      }
    };
    https.get(url, opts, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return httpsGetJson(res.headers.location).then(resolve).catch(reject);
      }
      if (res.statusCode !== 200) {
        const hint = res.statusCode === 404 ? ' (no published release yet, or the repository is private - private releases need a token)' : '';
        return reject(new Error(`GitHub API returned HTTP ${res.statusCode}: ${res.statusMessage}${hint}`));
      }
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        try {
          resolve(JSON.parse(data));
        } catch (e) {
          reject(e);
        }
      });
    }).on('error', reject);
  });
}

function downloadFile(url, destPath, onProgress) {
  return new Promise((resolve, reject) => {
    const opts = {
      headers: {
        'User-Agent': 'Flipkart-Scraper-Worker-Desktop-AutoUpdater'
      }
    };
    https.get(url, opts, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return downloadFile(res.headers.location, destPath, onProgress).then(resolve).catch(reject);
      }
      if (res.statusCode !== 200) {
        return reject(new Error(`Download failed with HTTP ${res.statusCode}`));
      }
      const totalBytes = Number(res.headers['content-length'] || 0);
      let downloaded = 0;
      const fileStream = fs.createWriteStream(destPath);

      res.on('data', (chunk) => {
        downloaded += chunk.length;
        if (totalBytes > 0 && typeof onProgress === 'function') {
          const percent = Math.round((downloaded / totalBytes) * 100);
          onProgress({ downloaded, totalBytes, percent });
        }
      });

      res.pipe(fileStream);
      fileStream.on('finish', () => {
        fileStream.close();
        resolve(destPath);
      });
      fileStream.on('error', (err) => {
        fs.unlink(destPath, () => {});
        reject(err);
      });
    }).on('error', (err) => {
      fs.unlink(destPath, () => {});
      reject(err);
    });
  });
}

const TRUSTED_UPDATE_HOSTS = ['github.com', 'objects.githubusercontent.com', 'api.github.com', 'codeload.github.com'];

function assertTrustedHttpsUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch (_) {
    throw new Error('Malformed update download URL.');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('Update download URL must use HTTPS.');
  }
  if (!TRUSTED_UPDATE_HOSTS.includes(parsed.hostname.toLowerCase())) {
    throw new Error(`Untrusted update host: ${parsed.hostname}. Updates may only be downloaded from GitHub.`);
  }
  return parsed;
}

/** Parse a checksums.txt body ("<sha256hex>  <filename>" lines) into a Map filename→hash. */
function parseChecksums(text) {
  const map = new Map();
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = line.trim().match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/);
    if (m) map.set(m[2].trim().replace(/^\.\//, ''), m[1].toLowerCase());
  }
  return map;
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

function verifyZipChecksum(actualHex, expectedHex) {
  return String(actualHex || '').toLowerCase() === String(expectedHex || '').trim().toLowerCase();
}

function httpsGetText(url, redirectsLeft = 5) {
  return new Promise((resolve, reject) => {
    assertTrustedHttpsUrl(url);
    https.get(url, { headers: { 'User-Agent': 'Flipkart-Scraper-Worker-Desktop-AutoUpdater' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirectsLeft > 0) {
        res.resume();
        return httpsGetText(res.headers.location, redirectsLeft - 1).then(resolve).catch(reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`Checksum download failed with HTTP ${res.statusCode}`));
      }
      let data = '';
      res.on('data', (chunk) => {
        data += chunk;
        if (data.length > 1024 * 1024) {
          res.destroy();
          reject(new Error('Checksum file too large.'));
        }
      });
      res.on('end', () => resolve(data));
    }).on('error', reject);
  });
}

async function fetchExpectedChecksum(checksumUrl, assetName, httpGetTextImpl = httpsGetText) {
  if (!checksumUrl) return null;
  const text = await httpGetTextImpl(checksumUrl);
  const map = parseChecksums(text);
  if (assetName && map.has(assetName)) return map.get(assetName);
  for (const [name, hash] of map) {
    if (name.endsWith('.zip')) return hash;
  }
  return null;
}

function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * PowerShell apply script: stop our app processes, back up the current app
 * (engine/, src/, exe, bat, config — never data/), extract the new zip,
 * restore the operator's config, relaunch, health-check the local API, and
 * roll back to the backup if the new version never becomes healthy.
 */
function buildApplyPowerShellScript({ rootAppDir, zipPath, port = 48291 } = {}) {
  const backupRoot = path.join(rootAppDir, 'data', 'updates', 'backup');
  const logPath = path.join(rootAppDir, 'data', 'updates', 'apply.log');
  return `$ErrorActionPreference = 'Stop'
$Root = ${psQuote(rootAppDir)}
$Zip = ${psQuote(zipPath)}
$BackupRoot = ${psQuote(backupRoot)}
$Stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$Backup = Join-Path $BackupRoot ("backup-" + $Stamp)
$Log = ${psQuote(logPath)}
function Log($m) {
  $t = "[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss'), $m
  Write-Host $t
  Add-Content -Path $Log -Value $t -ErrorAction SilentlyContinue
}
function Stop-AppProcesses {
  $deadline = (Get-Date).AddSeconds(30)
  while ((Get-Date) -lt $deadline) {
    $procs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
      $_.Name -eq 'Flipkart-Scraper-Worker.exe' -or
      ($_.Name -eq 'node.exe' -and (
        $_.CommandLine -like '*\\engine\\src\\server.js*' -or
        $_.CommandLine -like '*\\desktop-worker\\src\\server.js*'
      ))
    }
    if (-not $procs) { break }
    $procs | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Start-Sleep -Seconds 1
  }
}
function Start-App {
  $exe = Join-Path $Root 'Flipkart-Scraper-Worker.exe'
  $bat = Join-Path $Root 'Run-Desktop-Worker.bat'
  if (Test-Path $exe) { Start-Process $exe }
  elseif (Test-Path $bat) { Start-Process $bat }
  else { throw 'No launcher found after update' }
}
try {
  Log 'Stopping desktop worker processes...'
  Stop-AppProcesses
  New-Item -ItemType Directory -Path $Backup -Force | Out-Null
  $items = @('engine', 'src', 'Flipkart-Scraper-Worker.exe', 'Run-Desktop-Worker.bat', 'worker-config.json', 'version.json')
  foreach ($item in $items) {
    $src = Join-Path $Root $item
    if (Test-Path $src) { Copy-Item $src (Join-Path $Backup $item) -Recurse -Force }
  }
  Log "Backup written to $Backup"
  Log 'Extracting update...'
  Expand-Archive -Path $Zip -DestinationPath $Root -Force
  $cfgBackup = Join-Path $Backup 'worker-config.json'
  if (Test-Path $cfgBackup) { Copy-Item $cfgBackup (Join-Path $Root 'worker-config.json') -Force }
  Log 'Update extracted; operator config restored.'
  Start-App
  $healthy = $false
  for ($i = 0; $i -lt 20; $i++) {
    Start-Sleep -Seconds 2
    try {
      Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 -Uri 'http://127.0.0.1:${Number(port) || 48291}/api/auth/me' | Out-Null
      $healthy = $true
      break
    } catch {
      if ($_.Exception.Response) { $healthy = $true; break }
    }
  }
  if (-not $healthy) { throw 'New version did not become healthy within 40s' }
  Log 'New version healthy. Update complete.'
  Remove-Item $Zip -Force -ErrorAction SilentlyContinue
  exit 0
} catch {
  Log ("Apply failed: " + $_.Exception.Message + ' - rolling back')
  try {
    Stop-AppProcesses
    $items = @('engine', 'src', 'Flipkart-Scraper-Worker.exe', 'Run-Desktop-Worker.bat', 'worker-config.json', 'version.json')
    foreach ($item in $items) {
      $bak = Join-Path $Backup $item
      $dest = Join-Path $Root $item
      if (Test-Path $bak) {
        if (Test-Path $dest) { Remove-Item $dest -Recurse -Force }
        Copy-Item $bak $dest -Recurse -Force
      } elseif ($item -eq 'version.json' -and (Test-Path $dest)) {
        # the previous install had no version.json: the rolled-back code must not claim the new version
        Remove-Item $dest -Force
      }
    }
    Start-App
    Log 'Rollback applied; previous version relaunched.'
  } catch {
    Log ("Rollback failed: " + $_.Exception.Message)
  }
  exit 1
}
`;
}

class GitHubUpdater {
  constructor() {
    this.isChecking = false;
    this.isDownloading = false;
  }

  getCurrentVersion() {
    return readInstalledVersion();
  }

  getRepo() {
    const cfg = loadConfig();
    return cfg.githubRepo || '';
  }

  async checkForUpdates() {
    if (this.isChecking) return { checking: true };
    this.isChecking = true;

    try {
      const cfg = loadConfig();
      const currentVer = readInstalledVersion();
      const repo = cfg.githubRepo || '';

      if (!repo || repo.trim() === '' || repo === 'none') {
        return {
          ok: true,
          hasUpdate: false,
          currentVersion: currentVer,
          localMode: true,
          message: 'Local testing mode: remote repository checks disabled until new report repository is created.'
        };
      }

      const apiUrl = `https://api.github.com/repos/${repo}/releases/latest`;
      console.log(`[UPDATER] Checking GitHub Releases: ${apiUrl}`);

      let release;
      try {
        release = await httpsGetJson(apiUrl);
      } catch (err) {
        return {
          hasUpdate: false,
          currentVersion: currentVer,
          error: `Could not check GitHub releases: ${err.message}`
        };
      }

      const remoteTag = release.tag_name || release.name || '';
      const hasUpdate = isNewerVersion(remoteTag, currentVer);

      // Find zip asset
      const assets = release.assets || [];
      const zipAsset = assets.find((a) => a.name.endsWith('.zip')) || assets[0];
      const checksumAsset = assets.find((a) => a.name === 'checksums.txt');

      return {
        hasUpdate,
        currentVersion: currentVer,
        latestVersion: parseSemver(remoteTag).raw,
        releaseTag: remoteTag,
        releaseName: release.name || remoteTag,
        releaseNotes: release.body || 'No release notes provided.',
        publishedAt: release.published_at,
        htmlUrl: release.html_url,
        downloadUrl: zipAsset ? zipAsset.browser_download_url : release.zipball_url,
        assetName: zipAsset ? zipAsset.name : 'release.zip',
        assetSizeMb: zipAsset ? (zipAsset.size / (1024 * 1024)).toFixed(1) : null,
        checksumUrl: checksumAsset ? checksumAsset.browser_download_url : null,
        assetDigest: zipAsset?.digest ? String(zipAsset.digest).replace(/^sha256:/i, '') : null
      };
    } finally {
      this.isChecking = false;
    }
  }

  /**
   * Download the release zip and verify its SHA256 when a checksum source is
   * available (release asset digest wins, then checksums.txt). Stages the
   * zip under data/updates/ without applying anything.
   */
  async downloadAndStage({ downloadUrl, checksumUrl = null, assetName = null, expectedSha256 = null, onProgress } = {}) {
    if (this.isDownloading) throw new Error('Update already in progress.');
    if (!downloadUrl) throw new Error('Invalid downloadUrl provided.');
    assertTrustedHttpsUrl(downloadUrl);
    if (checksumUrl) assertTrustedHttpsUrl(checksumUrl);

    this.isDownloading = true;
    try {
      const rootAppDir = findRootAppDir();
      const updateDir = path.join(rootAppDir, 'data', 'updates');
      fs.mkdirSync(updateDir, { recursive: true });
      const zipPath = path.join(updateDir, 'latest-update.zip');
      if (fs.existsSync(zipPath)) {
        try { fs.unlinkSync(zipPath); } catch (_) {}
      }
      console.log(`[UPDATER] Downloading update from: ${downloadUrl}`);
      await downloadFile(downloadUrl, zipPath, onProgress);
      const sha256 = await sha256File(zipPath);

      let expected = expectedSha256 ? String(expectedSha256).toLowerCase() : null;
      if (!expected && checksumUrl) {
        expected = await fetchExpectedChecksum(checksumUrl, assetName).catch(() => null);
      }
      let checksumVerified = false;
      if (expected) {
        if (!verifyZipChecksum(sha256, expected)) {
          try { fs.unlinkSync(zipPath); } catch (_) {}
          throw new Error('Downloaded update checksum mismatch — refusing to install.');
        }
        checksumVerified = true;
      } else {
        console.log('[UPDATER] No checksum available for this release; installing unverified download from GitHub.');
      }
      console.log(`[UPDATER] Download staged (sha256 ${sha256.slice(0, 12)}…, verified=${checksumVerified}).`);
      return { zipPath, sha256, checksumVerified, rootAppDir };
    } finally {
      this.isDownloading = false;
    }
  }

  /** Write the PowerShell apply/rollback script + batch wrapper for a staged zip. */
  prepareApplyBatch(zipPath, { port } = {}) {
    const rootAppDir = findRootAppDir();
    const updateDir = path.join(rootAppDir, 'data', 'updates');
    fs.mkdirSync(updateDir, { recursive: true });
    const effectivePort = Number(port) || Number(loadConfig().port) || 48291;
    const scriptPath = path.join(updateDir, 'apply-update.ps1');
    fs.writeFileSync(scriptPath, buildApplyPowerShellScript({ rootAppDir, zipPath, port: effectivePort }), 'utf8');
    const batchPath = path.join(updateDir, 'apply-and-restart.bat');
    fs.writeFileSync(batchPath, `@echo off\r\npowershell -NoProfile -ExecutionPolicy Bypass -File "${scriptPath}"\r\n`, 'utf8');
    return { batchPath, scriptPath, rootAppDir };
  }

  async applyUpdate(downloadUrl, onProgress, opts = {}) {
    const staged = await this.downloadAndStage({
      downloadUrl,
      checksumUrl: opts.checksumUrl || null,
      assetName: opts.assetName || null,
      expectedSha256: opts.expectedSha256 || null,
      onProgress,
    });
    const prepared = this.prepareApplyBatch(staged.zipPath, { port: opts.port });
    return {
      success: true,
      message: 'Update downloaded! Ready to restart and apply.',
      batchPath: prepared.batchPath,
      scriptPath: prepared.scriptPath,
      sha256: staged.sha256,
      checksumVerified: staged.checksumVerified,
    };
  }

  triggerRestartUpdate(batchPath) {
    if (!fs.existsSync(batchPath)) {
      throw new Error('Updater script not found.');
    }
    const proc = spawn('cmd.exe', ['/c', batchPath], {
      detached: true,
      stdio: 'ignore'
    });
    proc.unref();
    setTimeout(() => {
      process.exit(0);
    }, 1000);
  }
}

module.exports = new GitHubUpdater();
module.exports._internals = {
  parseSemver,
  isNewerVersion,
  readInstalledVersion,
  parseChecksums,
  sha256File,
  verifyZipChecksum,
  fetchExpectedChecksum,
  assertTrustedHttpsUrl,
  buildApplyPowerShellScript,
  findRootAppDir,
  TRUSTED_UPDATE_HOSTS,
};
