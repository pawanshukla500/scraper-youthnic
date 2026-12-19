'use strict';

/**
 * Release packaging helper (used by build-desktop-worker.ps1 and CI).
 *
 *   node scripts/stamp-release-version.js <version> <outDir> [exampleConfig]
 *
 * Writes into <outDir>:
 *   version.json         { "version": "1.2.3" }      - replaced on every update (see github-updater.js)
 *   worker-config.json   copy of worker-config.example.json with "version" stamped.
 *                        The updater restores the user's own worker-config.json after an update,
 *                        so this file only matters for fresh installs.
 *
 * Accepts "v1.2.3" or "1.2.3"; anything else is rejected so a bad tag can never ship.
 */

const fs = require('fs');
const path = require('path');

function normalizeVersion(raw) {
  const m = String(raw || '').trim().match(/^v?(\d+\.\d+\.\d+)$/i);
  if (!m) throw new Error(`Invalid release version "${raw}" (expected v1.2.3 or 1.2.3)`);
  return m[1];
}

function stampRelease({ version, outDir, exampleConfig }) {
  const v = normalizeVersion(version);
  const example = exampleConfig || path.join(__dirname, '..', 'desktop-worker', 'worker-config.example.json');
  const cfg = JSON.parse(fs.readFileSync(example, 'utf8'));
  cfg.version = v;
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'worker-config.json'), JSON.stringify(cfg, null, 2) + '\n', 'utf8');
  fs.writeFileSync(path.join(outDir, 'version.json'), JSON.stringify({ version: v }, null, 2) + '\n', 'utf8');
  return { version: v, outDir };
}

module.exports = { normalizeVersion, stampRelease };

if (require.main === module) {
  try {
    const [version, outDir, exampleConfig] = process.argv.slice(2);
    if (!version || !outDir) throw new Error('usage: stamp-release-version.js <version> <outDir> [exampleConfig]');
    const r = stampRelease({ version, outDir: path.resolve(outDir), exampleConfig });
    console.log(`[release] stamped version ${r.version} into ${r.outDir}`);
  } catch (err) {
    console.error(`[release] ${err.message}`);
    process.exit(1);
  }
}
