'use strict';

/**
 * Makes the packaged layout resolvable.
 *
 *   <app>\engine\src\...        engine sources (this folder's parent is <app>\engine)
 *   <app>\engine\node_modules   dependencies
 *   <app>\src\...               shared scraper modules (config.js, scraper/*) that the engine requires
 *
 * Node finds a dependency by walking up from the file that requires it. <app>\src\config.js is not inside
 * <app>\engine, so `require('dotenv')` there failed and the engine died before it listened. Putting
 * <app>\engine\node_modules on NODE_PATH fixes that for the engine, the supervisor's child and every worker
 * process the engine starts (they inherit the environment). In a source checkout the folder does not
 * exist and nothing changes.
 */

const fs = require('fs');
const path = require('path');
const Module = require('module');

function ensureEngineModulesOnPath(engineSrcDir = __dirname) {
  const modulesDir = path.resolve(engineSrcDir, '..', 'node_modules');
  let isDir = false;
  try { isDir = fs.statSync(modulesDir).isDirectory(); } catch (_) { /* source checkout */ }
  if (!isDir) return null;

  const current = String(process.env.NODE_PATH || '').split(path.delimiter).filter(Boolean);
  if (!current.some((p) => path.resolve(p) === modulesDir)) {
    process.env.NODE_PATH = [modulesDir, ...current].join(path.delimiter);
    Module._initPaths(); // re-read NODE_PATH for this process
  }
  return modulesDir;
}

module.exports = { ensureEngineModulesOnPath };
