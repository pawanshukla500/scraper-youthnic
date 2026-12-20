'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Resolve the application root directory when packaged (<root>/engine/src/...)
 * vs checked out in development (<repo>/desktop-worker/src/...).
 */
function resolveAppLayout(baseDir = path.resolve(__dirname, '..', '..')) {
  const normalizedBase = path.resolve(baseDir);
  const parentName = path.basename(normalizedBase).toLowerCase();
  const isPackagedEngine = parentName === 'engine' || fs.existsSync(path.join(normalizedBase, '..', 'version.json'));
  const appRoot = isPackagedEngine ? path.resolve(normalizedBase, '..') : normalizedBase;
  return { normalizedBase, appRoot, isPackagedEngine };
}

/**
 * Canonical durable data directory shared by the Node engine, WinForms shell,
 * and shared root scraper modules:
 * - If WORKER_DATA_DIR is set (tests / explicit override), always use it verbatim.
 * - When packaged under <appRoot>\engine\src, use <appRoot>\data (NOT engine\data),
 *   so auto-updates (which replace engine\ only) and WinForms/root src\ helpers
 *   never lose or split cookies, Chrome profiles, or encrypted credentials.
 * - In development checkouts, use <repo>\desktop-worker\data.
 */
function resolveDefaultDataDir(baseDir = path.resolve(__dirname, '..', '..')) {
  const { appRoot } = resolveAppLayout(baseDir);
  return path.join(appRoot, 'data');
}

/**
 * True only when WORKER_DATA_DIR is set to a custom directory different from the
 * app's normal data directory (e.g., temporary test directories). Production
 * launches where the shell passes WORKER_DATA_DIR=<appRoot>\data return false
 * so legacy migration and durable LocalAppData backups still operate normally.
 */
function isIsolatedDataDirOverride(baseDir = path.resolve(__dirname, '..', '..')) {
  if (!process.env.WORKER_DATA_DIR) return false;
  const configured = path.resolve(process.env.WORKER_DATA_DIR);
  const def = path.resolve(resolveDefaultDataDir(baseDir));
  return process.platform === 'win32'
    ? configured.toLowerCase() !== def.toLowerCase()
    : configured !== def;
}

function resolveDataDir(baseDir = path.resolve(__dirname, '..', '..')) {
  if (process.env.WORKER_DATA_DIR) {
    return path.resolve(process.env.WORKER_DATA_DIR);
  }
  return resolveDefaultDataDir(baseDir);
}

/**
 * Canonical worker-config.json location:
 * - WORKER_CONFIG_PATH when explicitly provided (tests)
 * - <appRoot>\worker-config.json in packaged engine (<appRoot>\engine\worker-config.json is never used)
 * - <repo>\desktop-worker\worker-config.json in dev checkouts
 */
function resolveConfigPath(baseDir = path.resolve(__dirname, '..', '..')) {
  if (process.env.WORKER_CONFIG_PATH) {
    return path.resolve(process.env.WORKER_CONFIG_PATH);
  }
  const { appRoot } = resolveAppLayout(baseDir);
  return path.join(appRoot, 'worker-config.json');
}

function migrateLegacyConfig(targetConfigPath, baseDir = path.resolve(__dirname, '..', '..')) {
  if (process.env.WORKER_CONFIG_PATH) return false;
  const { normalizedBase, isPackagedEngine } = resolveAppLayout(baseDir);
  if (!isPackagedEngine) return false;
  const legacyEngineCfg = path.join(normalizedBase, 'worker-config.json');
  const resolvedTarget = path.resolve(targetConfigPath || resolveConfigPath(baseDir));
  if (path.resolve(legacyEngineCfg) === resolvedTarget || !fs.existsSync(legacyEngineCfg)) return false;
  try {
    const legacyObj = JSON.parse(fs.readFileSync(legacyEngineCfg, 'utf8'));
    if (!fs.existsSync(resolvedTarget)) {
      fs.writeFileSync(resolvedTarget, JSON.stringify(legacyObj, null, 2), 'utf8');
    } else if (legacyObj && legacyObj.scheduler && typeof legacyObj.scheduler === 'object') {
      const targetObj = JSON.parse(fs.readFileSync(resolvedTarget, 'utf8'));
      if (!targetObj.scheduler) {
        targetObj.scheduler = legacyObj.scheduler;
        fs.writeFileSync(resolvedTarget, JSON.stringify(targetObj, null, 2), 'utf8');
      }
    }
    fs.unlinkSync(legacyEngineCfg);
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * OS-level durable user backup directory outside the installation folder so
 * encrypted marketplace credentials and Flipkart session cookies survive even
 * full uninstall/reinstall cycles on Windows. Disabled when an isolated
 * test WORKER_DATA_DIR is in effect.
 */
function resolvePersistentBackupDir() {
  if (isIsolatedDataDirOverride()) return null;
  if (process.env.LOCALAPPDATA) {
    return path.join(process.env.LOCALAPPDATA, 'FlipkartScraperWorker');
  }
  if (process.env.APPDATA) {
    return path.join(process.env.APPDATA, 'FlipkartScraperWorker');
  }
  return null;
}

function copyIfMissingOrNewer(srcPath, destPath) {
  try {
    if (!fs.existsSync(srcPath)) return;
    const srcStat = fs.statSync(srcPath);
    if (srcStat.isDirectory()) {
      fs.mkdirSync(destPath, { recursive: true });
      for (const entry of fs.readdirSync(srcPath)) {
        copyIfMissingOrNewer(path.join(srcPath, entry), path.join(destPath, entry));
      }
      return;
    }
    if (fs.existsSync(destPath)) {
      const dstStat = fs.statSync(destPath);
      if (dstStat.size > 0 && dstStat.mtimeMs >= srcStat.mtimeMs) return;
    }
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.copyFileSync(srcPath, destPath);
  } catch (_) {
    // Best-effort migration: locked files (e.g., active browser cache) can be skipped safely.
  }
}

/**
 * One-time non-destructive migration of v1.1.7 files left in legacy
 * <appRoot>\engine\data into unified <appRoot>\data.
 */
function migrateLegacyEngineData(targetDataDir, baseDir = path.resolve(__dirname, '..', '..')) {
  if (isIsolatedDataDirOverride(baseDir)) return { migrated: 0 };
  const { normalizedBase, isPackagedEngine } = resolveAppLayout(baseDir);
  if (!isPackagedEngine) return { migrated: 0 };
  const legacyEngineData = path.join(normalizedBase, 'data');
  const resolvedTarget = path.resolve(targetDataDir || resolveDataDir(baseDir));
  if (path.resolve(legacyEngineData) === resolvedTarget || !fs.existsSync(legacyEngineData)) {
    return { migrated: 0 };
  }

  let migrated = 0;
  const entries = [
    '.agent-key',
    '.signing-secret',
    'device.json',
    'auth-token.json',
    'agent-token.secure.json',
    'agent-grant.secure.json',
    'marketplace-credentials.secure.json',
    'flipkart-session.json',
    'flipkart-session-cookies.json',
    'sessions',
    'staging',
    'chrome-seller-profile',
    'chrome-recall-profile',
    'chrome-active-listings-profile',
  ];
  for (const name of entries) {
    const src = path.join(legacyEngineData, name);
    if (!fs.existsSync(src)) continue;
    copyIfMissingOrNewer(src, path.join(resolvedTarget, name));
    migrated += 1;
  }
  return { migrated, from: legacyEngineData, to: resolvedTarget };
}

/**
 * Create all working subdirectories inside the application's resolved data directory
 * so downloads, sessions, staging, and persistent Chrome profiles live together inside
 * the installed folder cleanly.
 */
function ensureWorkingDirectories(targetDataDir) {
  const base = path.resolve(targetDataDir || resolveDataDir());
  const dirs = [
    base,
    path.join(base, 'downloads'),
    path.join(base, 'sessions'),
    path.join(base, 'staging'),
    path.join(base, 'staging', 'offers'),
    path.join(base, 'staging', 'prices'),
    path.join(base, 'chrome-seller-profile'),
    path.join(base, 'chrome-recall-profile'),
    path.join(base, 'chrome-active-listings-profile'),
  ];
  for (const dir of dirs) {
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (_) {}
  }
  return base;
}

function resolveDownloadsDir(targetDataDir) {
  const base = ensureWorkingDirectories(targetDataDir);
  return path.join(base, 'downloads');
}

module.exports = {
  resolveAppLayout,
  resolveDefaultDataDir,
  resolveDataDir,
  resolveConfigPath,
  migrateLegacyConfig,
  isIsolatedDataDirOverride,
  resolvePersistentBackupDir,
  migrateLegacyEngineData,
  ensureWorkingDirectories,
  resolveDownloadsDir,
};
