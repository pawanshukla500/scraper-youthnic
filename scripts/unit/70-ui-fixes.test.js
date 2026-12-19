'use strict';

/**
 * Regression guards for the UI audit fixes: mobile topbar fit, modal
 * keyboard/focus behaviour, toast text safety, desktop-worker probe
 * gating, degraded BBD sheet stats, and the desktop UI responsive rules.
 * Render-level coverage stays in scripts/test-all-35-views.js (CI).
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function main() {
  const header = read('src/views/partials/header.ejs');
  const footer = read('src/views/partials/footer.ejs');
  const overview = read('src/views/overview.ejs');
  const api = read('src/routes/api.js');
  const sellingPrices = read('src/views/selling-prices.ejs');
  const desktopCss = read('desktop-worker/src/ui/style.css');
  const desktopHtml = read('desktop-worker/src/ui/index.html');
  const desktopEjs = read('src/views/desktop.ejs');
  const marketplaces = read('src/config/marketplaces.js');

  // Mobile topbar: secondary items shrink/hide instead of overflowing.
  assert.match(header, /\.topbar \.topbar-settings-btn \{ display: none; \}/);
  assert.match(header, /#btn-topbar-quick-scrape span \{ display: none; \}/);
  assert.match(header, /\.sys-pulse-badge \{ display: none; \}/);
  assert.match(header, /class="btn ghost topbar-settings-btn"/);
  assert.match(marketplaces, /id: 'settings', label: 'Settings', href: '\/settings'.*adminOnly: true/);

  // Quick-scrape modal: dialog semantics, ESC close, focus in/out, scroll lock.
  assert.match(header, /id="quick-scrape-modal" role="dialog" aria-modal="true" aria-labelledby="quick-scrape-title"/);
  assert.match(header, /e\.key === 'Escape' && modal\.style\.display !== 'none'/);
  assert.match(header, /lastFocusedBeforeModal\.focus\(\)/);
  assert.match(header, /document\.body\.style\.overflow = 'hidden'/);

  // Info modal: focus lands after the visibility paint + returns on close.
  assert.match(footer, /setTimeout\(function \(\) \{[\s\S]*btn-close-global-info/);
  assert.match(footer, /lastInfoTrigger\.focus\(\)/);

  // Toasts render message text, never HTML.
  assert.match(footer, /toastText\.textContent = String\(message/);
  assert.doesNotMatch(footer, /toast\.innerHTML = '<span>' \+ message/);

  // Desktop-worker probes are gated on server-side agent sightings.
  assert.match(api, /agentSeenRecently/);
  assert.match(api, /FROM desktop_devices/);
  assert.match(overview, /serverData\.agentSeenRecently \|\| serverData\.anyRunning/);
  assert.match(header, /serverData\.agentSeenRecently \|\| serverData\.anyRunning/);

  // BBD stats degrade to a 200 payload with the reason.
  assert.match(api, /Google Sheet unavailable:/);
  assert.match(sellingPrices, /data\.error\) \{\s*\n\s*if \(bbdStatusText\) \{\s*\n\s*bbdStatusText\.textContent = data\.error/);

  // Desktop page tables scroll inside cards on narrow screens.
  assert.match(desktopEjs, /\.desktop-card \{[^}]*overflow-x:auto/);
  assert.match(desktopEjs, /\.desktop-table \{ min-width:600px; \}/);

  // Desktop UI responsive rules + favicon (no /favicon.ico 404).
  assert.match(desktopCss, /@media \(max-width: 860px\) \{[\s\S]*\.main-layout \{ flex-direction: column; \}/);
  assert.match(desktopCss, /@media \(max-width: 640px\) \{[\s\S]*\.brand-text \.subtitle \{ display: none; \}/);
  assert.match(desktopHtml, /<link rel="icon" href="data:image\/svg\+xml/);

  console.log('70-ui-fixes: OK');
}

main();
