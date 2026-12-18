'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const { spawn } = require('child_process');

function findRootAppDir() {
  if (process.env.WORKER_APP_DIR && fs.existsSync(process.env.WORKER_APP_DIR)) {
    return process.env.WORKER_APP_DIR;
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
    path.join(rootDir, 'worker-config.json'),
    path.resolve(__dirname, '..', '..', 'worker-config.json'),
    path.resolve(__dirname, '..', 'worker-config.json'),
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

function isNewerVersion(remote, local) {
  const r = parseSemver(remote);
  const l = parseSemver(local);
  if (r.major > l.major) return true;
  if (r.major === l.major && r.minor > l.minor) return true;
  if (r.major === l.major && r.minor === l.minor && r.patch > l.patch) return true;
  return false;
}

/**
 * The installed version comes from version.json, which ships INSIDE the release
 * zip and is therefore replaced on every update. worker-config.json is user data
 * that the update script restores from backup, so it must never decide the
 * version (otherwise the app would be offered the same update forever).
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
    } catch (_) {}
  }
  const cfgVersion = loadConfig().version;
  return cfgVersion ? parseSemver(cfgVersion).raw : '1.0.0';
}

/** Prefer the canonical release zip over versioned copies / installers. */
function pickReleaseAsset(assets) {
  const list = Array.isArray(assets) ? assets : [];
  const zips = list.filter((a) => a && typeof a.name === 'string' && /\.zip$/i.test(a.name));
  return (
    zips.find((a) => a.name === 'Flipkart-Scraper-Worker-Windows.zip') ||
    zips.find((a) => /worker.*windows/i.test(a.name) && !/-v?\d+\.\d+\.\d+/i.test(a.name)) ||
    zips[0] ||
    null
  );
}

/** checksums.txt lines: "<64 hex>  <file name>" (sha256sum format; "*" binary marker tolerated). */
function findChecksumFor(checksumText, assetName) {
  for (const line of String(checksumText || '').split(/\r?\n/)) {
    const m = line.trim().match(/^([A-Fa-f0-9]{64})\s+\*?(.+)$/);
    if (m && path.basename(m[2].trim()) === assetName) return m[1].toLowerCase();
  }
  return null;
}

/** checksums.txt sits next to the asset in the same release download path. */
function deriveChecksumUrl(downloadUrl) {
  try {
    const u = new URL(downloadUrl);
    const parts = u.pathname.split('/');
    parts[parts.length - 1] = 'checksums.txt';
    u.pathname = parts.join('/');
    u.search = '';
    return u.toString();
  } catch (_) {
    return null;
  }
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(filePath)
      .on('data', (c) => h.update(c))
      .on('end', () => resolve(h.digest('hex')))
      .on('error', reject);
  });
}

function httpsGetText(url) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'Flipkart-Scraper-Worker-Desktop-AutoUpdater' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return httpsGetText(res.headers.location).then(resolve).catch(reject);
      }
      if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve(data));
    }).on('error', reject);
  });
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
        return reject(new Error(`GitHub API returned HTTP ${res.statusCode}: ${res.statusMessage}`));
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
      const zipAsset = pickReleaseAsset(assets);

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
        assetSizeMb: zipAsset ? (zipAsset.size / (1024 * 1024)).toFixed(1) : null
      };
    } finally {
      this.isChecking = false;
    }
  }

  async applyUpdate(downloadUrl, onProgress) {
    if (this.isDownloading) throw new Error('Update already in progress.');
    if (!downloadUrl || typeof downloadUrl !== 'string') throw new Error('Invalid downloadUrl provided.');

    let parsedUrl;
    try {
      parsedUrl = new URL(downloadUrl);
    } catch (_) {
      throw new Error('Malformed update download URL.');
    }

    if (parsedUrl.protocol !== 'https:') {
      throw new Error('Update download URL must use HTTPS.');
    }

    const trustedHosts = ['github.com', 'objects.githubusercontent.com', 'api.github.com', 'codeload.github.com'];
    if (!trustedHosts.includes(parsedUrl.hostname.toLowerCase())) {
      throw new Error(`Untrusted update host: ${parsedUrl.hostname}. Updates may only be downloaded from GitHub.`);
    }

    this.isDownloading = true;

    try {
      const rootAppDir = findRootAppDir();
      const updateDir = path.join(rootAppDir, 'data', 'updates');
      fs.mkdirSync(updateDir, { recursive: true });
      const targetZip = path.join(updateDir, 'latest-update.zip');

      if (fs.existsSync(targetZip)) {
        try { fs.unlinkSync(targetZip); } catch (_) {}
      }

      console.log(`[UPDATER] Downloading update from: ${downloadUrl}`);
      await downloadFile(downloadUrl, targetZip, onProgress);

      // Integrity: verify against the release's checksums.txt when one is published
      // (releases built by CI always include it; older manual releases do not).
      const assetName = path.basename(parsedUrl.pathname);
      let expectedSha = null;
      try {
        const checksumUrl = deriveChecksumUrl(downloadUrl);
        if (checksumUrl) expectedSha = findChecksumFor(await httpsGetText(checksumUrl), assetName);
      } catch (_) {
        expectedSha = null;
      }
      if (expectedSha) {
        const actualSha = await sha256File(targetZip);
        if (actualSha !== expectedSha) {
          try { fs.unlinkSync(targetZip); } catch (_) {}
          throw new Error('Update package failed SHA-256 verification (download corrupted or tampered). Update aborted.');
        }
        console.log('[UPDATER] SHA-256 verified.');
      } else {
        console.log('[UPDATER] No checksum published for this release; skipping SHA-256 verification.');
      }
      console.log('[UPDATER] Download completed! Creating restart updater script...');

      // Create update batch script that backs up config, closes worker, extracts update, restores config, and restarts
      const batchScriptPath = path.join(updateDir, 'apply-and-restart.bat');
      const configFilePath = path.join(rootAppDir, 'worker-config.json');
      const configBackupPath = path.join(updateDir, 'worker-config.bak');
      const exePath = path.join(rootAppDir, 'Flipkart-Scraper-Worker.exe');
      const batPath = path.join(rootAppDir, 'Run-Desktop-Worker.bat');

      const batchContent = `@echo off
timeout /t 2 /nobreak >nul
echo [UPDATER] Closing active Desktop Worker processes to avoid file locks...
taskkill /F /IM "Flipkart-Scraper-Worker.exe" >nul 2>&1
timeout /t 1 /nobreak >nul

if exist "${configFilePath.replace(/'/g, "''")}" (
    copy /Y "${configFilePath.replace(/'/g, "''")}" "${configBackupPath.replace(/'/g, "''")}" >nul 2>&1
)

echo [UPDATER] Extracting Flipkart Scraper Desktop Worker update...
powershell -NoProfile -ExecutionPolicy Bypass -Command "Expand-Archive -Path '${targetZip.replace(/'/g, "''")}' -DestinationPath '${rootAppDir.replace(/'/g, "''")}' -Force"

if exist "${configBackupPath.replace(/'/g, "''")}" (
    copy /Y "${configBackupPath.replace(/'/g, "''")}" "${configFilePath.replace(/'/g, "''")}" >nul 2>&1
    del "${configBackupPath.replace(/'/g, "''")}" >nul 2>&1
)

del "${targetZip.replace(/'/g, "''")}" >nul 2>&1
echo [UPDATER] Update applied successfully! Relaunching...
if exist "${exePath.replace(/'/g, "''")}" (
    start "" "${exePath.replace(/'/g, "''")}"
) else (
    start "" "${batPath.replace(/'/g, "''")}"
)
exit
`;
      fs.writeFileSync(batchScriptPath, batchContent, 'utf8');

      return {
        success: true,
        message: 'Update downloaded! Ready to restart and apply.',
        batchPath: batchScriptPath
      };
    } finally {
      this.isDownloading = false;
    }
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
module.exports.helpers = {
  parseSemver,
  isNewerVersion,
  readInstalledVersion,
  pickReleaseAsset,
  findChecksumFor,
  deriveChecksumUrl,
  sha256File,
};
