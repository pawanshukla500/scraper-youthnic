'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

/**
 * Shared local Flipkart session file helpers used by root scrapers
 * (active-listings-runner, recall-runner) so cookies & localStorage
 * persist inside the active install/app data folder (WORKER_DATA_DIR)
 * and standard desktop backup folders, staying consistent with
 * desktop-worker's browser-service & marketplace-auth stores.
 */
function isTempIsolatedDir(dirPath) {
  if (!dirPath) return false;
  const resolved = path.resolve(dirPath).toLowerCase();
  const normTmp = path.resolve(os.tmpdir()).toLowerCase();
  const prefixTmp = normTmp.endsWith(path.sep) ? normTmp : `${normTmp}${path.sep}`;
  return (
    resolved === normTmp ||
    resolved.startsWith(prefixTmp) ||
    resolved.startsWith('/tmp/') ||
    resolved.startsWith('/var/tmp/')
  );
}

function resolveSessionDataDirs() {
  const dirs = [];
  const explicit = process.env.WORKER_DATA_DIR ? path.resolve(process.env.WORKER_DATA_DIR) : null;
  if (explicit) dirs.push(explicit);

  if (!isTempIsolatedDir(explicit)) {
    dirs.push(path.resolve(__dirname, '..', '..', 'data'));
    if (process.env.LOCALAPPDATA) {
      dirs.push(path.join(process.env.LOCALAPPDATA, 'FlipkartScraperWorker'));
    }
    if (process.env.APPDATA) {
      dirs.push(path.join(process.env.APPDATA, 'FlipkartScraperWorker'));
    }
    const programData = process.env.ProgramData || (process.platform === 'win32' ? 'C:\\ProgramData' : null);
    if (programData) {
      dirs.push(path.join(programData, 'FlipkartScraperWorker'));
    }
  }

  return [...new Set(dirs.filter(Boolean))];
}

function writeLocalFlipkartSessionFiles({ email, cookies, localStorageData } = {}) {
  if (!Array.isArray(cookies) || cookies.length === 0) return [];
  const savedAt = new Date().toISOString();
  const ls = localStorageData && typeof localStorageData === 'object' ? localStorageData : {};
  const payload = {
    sellerEmail: email || null,
    savedAt,
    cookieCount: cookies.length,
    cookies,
    localStorage: ls,
  };
  const mpPayload = {
    marketplace: 'flipkart',
    accountKey: 'default',
    sellerEmail: email || null,
    savedAt,
    cookies,
    localStorage: ls,
  };

  const written = [];
  for (const dir of resolveSessionDataDirs()) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'flipkart-session.json'), JSON.stringify(payload, null, 2), 'utf8');
      fs.writeFileSync(path.join(dir, 'flipkart-session-cookies.json'), JSON.stringify(cookies, null, 2), 'utf8');
      const sessionsDir = path.join(dir, 'sessions');
      fs.mkdirSync(sessionsDir, { recursive: true });
      fs.writeFileSync(path.join(sessionsDir, 'flipkart.json'), JSON.stringify(mpPayload, null, 2), 'utf8');
      written.push(dir);
    } catch (_) {}
  }
  return written;
}

function readLocalFlipkartSessionFiles(fallbackEmail = null) {
  for (const dir of resolveSessionDataDirs()) {
    const candidates = [
      path.join(dir, 'sessions', 'flipkart.json'),
      path.join(dir, 'flipkart-session.json'),
      path.join(dir, 'flipkart-session-cookies.json'),
    ];
    for (const file of candidates) {
      try {
        if (!fs.existsSync(file)) continue;
        const raw = fs.readFileSync(file, 'utf8');
        if (!raw || !raw.trim()) continue;
        const parsed = JSON.parse(raw);
        const cookies = Array.isArray(parsed)
          ? parsed
          : (parsed && Array.isArray(parsed.cookies) ? parsed.cookies : []);
        if (!cookies.length) continue;
        return {
          seller_email: (!Array.isArray(parsed) && parsed && parsed.sellerEmail) ? parsed.sellerEmail : fallbackEmail,
          cookies_json: cookies,
          local_storage: (!Array.isArray(parsed) && parsed && parsed.localStorage) ? parsed.localStorage : {},
        };
      } catch (_) {}
    }
  }
  return null;
}

module.exports = {
  resolveSessionDataDirs,
  writeLocalFlipkartSessionFiles,
  readLocalFlipkartSessionFiles,
};
