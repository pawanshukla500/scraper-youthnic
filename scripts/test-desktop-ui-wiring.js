'use strict';

/**
 * Desktop UI wiring contract test (static, no browser, no server boot).
 * - Every document.getElementById('x') in app.js must have id="x" in index.html.
 * - Every fetch('/api/...') path in app.js must match a registered route in
 *   server.js (parameter segments like :id allowed).
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const uiDir = path.join(__dirname, '..', 'desktop-worker', 'src', 'ui');
const html = fs.readFileSync(path.join(uiDir, 'index.html'), 'utf8');
const js = fs.readFileSync(path.join(uiDir, 'app.js'), 'utf8');
const server = fs.readFileSync(path.join(__dirname, '..', 'desktop-worker', 'src', 'server.js'), 'utf8');

function main() {
  // 1. Element IDs
  const htmlIds = new Set([...html.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]));
  const jsIds = [...js.matchAll(/getElementById\('([^']+)'\)/g)].map((m) => m[1]);
  assert.ok(jsIds.length > 50, `expected many getElementById lookups, found ${jsIds.length}`);
  const missing = [...new Set(jsIds)].filter((id) => !htmlIds.has(id));
  assert.deepStrictEqual(missing, [], `app.js references missing element ids: ${missing.join(', ')}`);

  // 2. API routes
  const routes = new Set(
    [...server.matchAll(/app\.(?:get|post)\(\s*'([^']+)'/g)].map((m) =>
      m[1].replace(/:[^/]+/g, '*')
    )
  );
  const fetches = [...js.matchAll(/fetch\('(\/api\/[^'?]+)'/g)].map((m) => m[1]);
  assert.ok(fetches.length > 10, `expected many fetch calls, found ${fetches.length}`);
  const unmatched = [...new Set(fetches)].filter((p) => {
    if (routes.has(p)) return false;
    // allow query strings stripped already; try prefix match for param routes
    return ![...routes].some((r) => {
      if (!r.includes('*')) return false;
      const re = new RegExp('^' + r.replace(/\*/g, '[^/]+') + '$');
      return re.test(p);
    });
  });
  assert.deepStrictEqual(unmatched, [], `app.js fetches unregistered API paths: ${unmatched.join(', ')}`);

  console.log(`Desktop UI wiring: OK (${jsIds.length} ids, ${new Set(fetches).size} api paths)`);
}

main();
