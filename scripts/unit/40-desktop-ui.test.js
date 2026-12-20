'use strict';

/**
 * Desktop UI behaviour in real headless Chrome, against a canned engine API (no engine, DB or network).
 *
 * Covers what an operator sees and does: the sign-in screen and its error messages, the server-connection
 * card, marketplace session cards for every state, the one-time-code prompt, the restart banner, and the
 * scheduler's cron round trip. The engine side of these screens is covered by the other unit tests and by
 * the end-to-end test.
 */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const puppeteer = require('puppeteer-core');
const { resolveBrowserPath } = require('../../desktop-worker/src/scraper/browser-service');

const UI_DIR = path.join(__dirname, '..', '..', 'desktop-worker', 'src', 'ui');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeApi() {
  const now = Date.now();
  const user = { name: 'Store Admin', email: 'admin@example.com', role: 'admin' };
  const task = (enabled, time, cron) => ({ enabled, time, days: [0, 1, 2, 3, 4, 5, 6], cron: cron || null, nextIn: '1h', nextRun: 'Today', lastRunDate: null, lastResult: null, lastDurationMs: null });
  const state = {
    authed: false,
    loginReply: null,
    posts: [],
    otpAccepts: true,
    agent: {
      state: 'signed-out', deviceId: 'dev-123', serverUrl: 'https://scraper.example.test', user: null, tokenExpiresAt: null,
      grantVersion: null, scheduleVersion: null, lastHeartbeatAt: null, lastError: null,
      restartPending: false, restartReason: null, supervised: true, databaseUrlPinned: false,
    },
    otpPending: [],
    sessions: {
      flipkart: { state: 'valid', method: 'auto', cookieCount: 42, lastValidatedAt: new Date(now - 720000).toISOString(), credentialsConfigured: true },
      amazon: { state: 'login_failed', method: null, cookieCount: 0, credentialsConfigured: true, nextAttemptAt: new Date(now + 9000000).toISOString(), lastError: 'Captcha could not be solved' },
      myntra: { state: 'missing', method: null, cookieCount: 0, credentialsConfigured: false },
    },
    scheduler: {
      enabled: true, timezone: 'Asia/Kolkata', timezoneLabel: 'Asia/Kolkata', offerTime: '09:00', priceTime: '11:00',
      remoteScheduleVersion: 7, deferred: [],
      tasks: {
        offers: task(true, '09:00', '0 9,15 * * *'), prices: task(true, '11:00'), recall: task(false, '23:00'),
        activeListings: task(false, '06:00'), amazon: task(false, '06:00'), myntra: task(false, '01:00'), reviews: task(false, '08:00'),
      },
    },
  };

  function handle(req, res, url, body) {
    const send = (obj, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.method === 'POST') state.posts.push({ url, body });
    switch (url) {
      case '/api/auth/me': return send({ authenticated: state.authed, user: state.authed ? user : null });
      case '/api/auth/login': return state.loginReply ? send(state.loginReply.body, state.loginReply.code) : send({ success: true, user });
      case '/api/agent/status': return send({ success: true, agent: state.agent, scheduler: state.scheduler, otpPending: state.otpPending });
      case '/api/agent/sync': return send({ success: true, agent: state.agent });
      case '/api/sessions': return state.authed ? send({ success: true, sessions: state.sessions, otpPending: state.otpPending }) : send({ error: 'auth' }, 401);
      case '/api/status': return send({ version: '1.1.0', user: state.authed ? user : null, db: { ok: true, latencyMs: 12, database: 'x' }, system: { procMemMb: 1, memFreeMb: 1 }, scheduler: state.scheduler, staging: { pending: 0 } });
      case '/api/scheduler': return send({ success: true, scheduler: state.scheduler });
      case '/api/events':
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.write('event: initial_state\ndata: {"logs":[]}\n\n');
        return undefined;
      default:
        if (/^\/api\/sessions\/[a-z]+\/otp$/.test(url)) return state.otpAccepts ? send({ success: true }) : send({ error: 'No sign-in is waiting for a code right now, or the code is not valid.' }, 409);
        if (/^\/api\/sessions\/[a-z]+\/(login|validate)$/.test(url)) return send({ success: true, ok: true });
        return send({});
    }
  }

  const server = http.createServer((req, res) => {
    const url = req.url.split('?')[0];
    if (url.startsWith('/api/')) {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        let body = null;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null'); } catch (_) { body = null; }
        handle(req, res, url, body);
      });
      return;
    }
    const file = path.join(UI_DIR, url === '/' ? 'index.html' : url);
    if (!file.startsWith(UI_DIR) || !fs.existsSync(file)) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  return { server, state, user };
}

async function main() {
  const executablePath = resolveBrowserPath();
  if (!executablePath) {
    console.log('40-desktop-ui: SKIPPED (no Chrome/Edge available)');
    return;
  }
  const { server, state, user } = makeApi();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await puppeteer.launch({ executablePath, headless: 'new', args: ['--no-sandbox', '--disable-gpu'] });
  const problems = [];

  async function open(width = 1140, height = 780) {
    const page = await browser.newPage();
    await page.setViewport({ width, height });
    page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
    page.on('console', (m) => {
      if (m.type() === 'error' && !/EventSource|Failed to load resource/.test(m.text())) problems.push(`console: ${m.text()}`);
    });
    await page.goto(base, { waitUntil: 'domcontentloaded' });
    await sleep(500);
    return page;
  }
  const text = (page, sel) => page.$eval(sel, (n) => n.textContent.trim());
  const visible = (page, sel) => page.$eval(sel, (n) => !n.classList.contains('hidden') && getComputedStyle(n).display !== 'none');
  const tab = (page, id) => page.evaluate((t) => document.querySelector(`[data-tab="${t}"]`).click(), id);

  try {
    /* 1 - signed out: overlay, server host, register link, password toggle */
    let page = await open();
    assert.ok(await visible(page, '#auth-modal'), 'sign-in overlay is shown when signed out');
    assert.strictEqual(await text(page, '#auth-server-host'), 'scraper.example.test');
    assert.strictEqual(await page.$eval('#auth-register-link', (a) => a.getAttribute('href')), 'https://scraper.example.test/register');
    assert.strictEqual(await page.$eval('#input-auth-email', (n) => n.placeholder), 'you@company.com', 'no personal address baked into the placeholder');
    assert.match(await text(page, '#agent-badge .text'), /signed out/i);

    await page.click('#btn-toggle-password');
    assert.strictEqual(await page.$eval('#input-auth-password', (n) => n.type), 'text');
    await page.click('#btn-toggle-password');
    assert.strictEqual(await page.$eval('#input-auth-password', (n) => n.type), 'password');

    /* 2 - every error code maps to its own message */
    await page.type('#input-auth-email', 'admin@example.com');
    await page.type('#input-auth-password', 'secret-pass');
    const expectations = [
      ['invalid_credentials', 401, /not accepted/i],
      ['not_admin', 403, /not an admin/i],
      ['rate_limited', 429, /too many failed attempts/i],
      ['unreachable', 503, /cannot reach the server/i],
      ['https_required', 400, /secure \(HTTPS\)/i],
      ['firewall_challenge', 429, /firewall \(Cloudflare\)/i],
    ];
    for (const [code, status, pattern] of expectations) {
      state.loginReply = { code: status, body: { success: false, code, error: 'raw engine text' } };
      await page.click('#btn-submit-auth');
      await page.waitForFunction(() => !document.getElementById('auth-error-alert').classList.contains('hidden'));
      assert.match(await text(page, '#auth-error-text'), pattern, `message for ${code}`);
      assert.strictEqual(await visible(page, '#auth-error-link'), code === 'not_admin', 'web console link only for not_admin');
      assert.strictEqual(await page.$eval('#btn-submit-auth', (n) => n.disabled), false, 'button re-enabled after an error');
      await page.evaluate(() => document.getElementById('auth-error-alert').classList.add('hidden'));
    }

    /* 3 - successful sign-in closes the overlay and shows the user */
    state.loginReply = null;
    state.authed = true;
    Object.assign(state.agent, { state: 'connected', user, lastHeartbeatAt: new Date().toISOString(), grantVersion: 'abcdef1234567890', scheduleVersion: 7, tokenExpiresAt: new Date(Date.now() + 80 * 86400000).toISOString() });
    await page.click('#btn-submit-auth');
    await page.waitForFunction(() => document.getElementById('auth-modal').classList.contains('hidden'));
    assert.strictEqual(await text(page, '#nav-user-name'), 'Store Admin');
    await page.waitForFunction(() => /connected/i.test(document.querySelector('#agent-badge .text').textContent));
    assert.strictEqual(await text(page, '#brand-subtitle'), 'Desktop Node · scraper.example.test');
    assert.strictEqual(await page.$eval('#input-auth-password', (n) => n.value), '', 'password cleared after sign-in');

    /* 4 - server card */
    await tab(page, 'tab-settings');
    assert.strictEqual(await text(page, '#server-state-badge'), 'Connected');
    assert.strictEqual(await text(page, '#srv-url'), 'https://scraper.example.test');
    assert.strictEqual(await text(page, '#srv-device'), 'dev-123');
    assert.strictEqual(await text(page, '#srv-schedule'), 'v7');
    assert.strictEqual(await text(page, '#srv-db'), 'Provided by the web console');
    await page.click('#btn-sync-now');
    await page.waitForFunction(() => /up to date/i.test(document.getElementById('sync-feedback').textContent));
    assert.ok(state.posts.some((p) => p.url === '/api/agent/sync'), 'Sync now calls the engine');

    /* 5 - marketplace cards */
    await tab(page, 'tab-session');
    await page.waitForSelector('.mp-card');
    assert.strictEqual(await page.$$eval('.mp-card', (n) => n.length), 3);
    const card = (mp) => `.mp-card[data-marketplace="${mp}"]`;
    assert.match(await text(page, `${card('flipkart')} .badge`), /signed in/i);
    assert.match(await text(page, `${card('amazon')} .badge`), /sign-in failed/i);
    assert.match(await text(page, `${card('amazon')} .mp-error`), /captcha/i);
    assert.match(await text(page, `${card('amazon')} .mp-meta`), /Next automatic try\s*in /i);
    assert.match(await text(page, `${card('myntra')} .badge`), /not signed in/i);
    assert.strictEqual(await page.$eval(`${card('myntra')} [data-act="auto"]`, (b) => b.disabled), true, 'auto sign-in needs a server-provided login');
    assert.strictEqual(await page.$eval(`${card('myntra')} [data-act="validate"]`, (b) => b.disabled), true, 'nothing to check without a session');
    assert.match(await text(page, `${card('myntra')} .hint`), /Marketplace credentials/);
    const html = await page.$eval('#mp-session-grid', (n) => n.innerHTML);
    assert.ok(!/admin@example\.com|password/i.test(html.replace(/Marketplace passwords/gi, '')), 'no account identifiers or passwords in the cards');

    await page.click(`${card('amazon')} [data-act="manual"]`);
    await page.waitForFunction(() => /Opening Chrome/.test(document.querySelector('.mp-card[data-marketplace="amazon"] .mp-message').textContent));
    const loginPost = state.posts.filter((p) => p.url === '/api/sessions/amazon/login').pop();
    assert.deepStrictEqual(loginPost.body, { mode: 'manual' });
    assert.strictEqual(await page.$eval(`${card('amazon')} [data-act="manual"]`, (b) => b.disabled), true, 'buttons are disabled while a sign-in runs');

    /* 6 - one-time code prompt */
    state.otpPending = [{ marketplace: 'amazon', since: new Date().toISOString() }];
    await page.evaluate(() => window.FdwAgentUi.refreshSessions());
    await page.waitForFunction(() => !document.getElementById('otp-dialog').classList.contains('hidden'));
    assert.match(await text(page, '#otp-subtitle'), /Amazon is waiting/);
    assert.match(await text(page, `${card('amazon')} .badge`), /waiting for code/i);
    await page.type('#otp-input', '12');
    await page.click('#btn-otp-submit');
    assert.ok(await visible(page, '#otp-error'), 'a too-short code is rejected before it is sent');
    assert.ok(!state.posts.some((p) => /\/otp$/.test(p.url)), 'invalid code never reaches the engine');
    state.otpAccepts = false;
    await page.$eval('#otp-input', (n) => { n.value = ''; });
    await page.type('#otp-input', '481516');
    await page.click('#btn-otp-submit');
    await page.waitForFunction(() => /not valid/.test(document.getElementById('otp-error').textContent));
    state.otpAccepts = true;
    await page.click('#btn-otp-submit');
    await page.waitForFunction(() => document.getElementById('otp-dialog').classList.contains('hidden'));
    const otpPost = state.posts.filter((p) => p.url === '/api/sessions/amazon/otp').pop();
    assert.deepStrictEqual(otpPost.body, { code: '481516' });

    /* 6b - job-based OTP (kind: 'recall', no marketplace field) never says "undefined is waiting" */
    state.otpPending = [{ kind: 'recall', jobId: 31, target: 'recall' }];
    await page.evaluate(() => window.FdwAgentUi.refreshAgent());
    await page.waitForFunction(() => !document.getElementById('otp-dialog').classList.contains('hidden'));
    const jobOtpSub = await text(page, '#otp-subtitle');
    assert.ok(!/undefined/i.test(jobOtpSub), `OTP subtitle must never contain undefined (got: ${jobOtpSub})`);
    assert.match(jobOtpSub, /FBF Recall #31/i);
    await page.type('#otp-input', '654321');
    await page.click('#btn-otp-submit');
    await page.waitForFunction(() => document.getElementById('otp-dialog').classList.contains('hidden'));
    const recallOtpPost = state.posts.filter((p) => p.url === '/api/recalls/otp').pop();
    assert.deepStrictEqual(recallOtpPost.body, { jobId: 31, code: '654321' });
    state.otpPending = [];

    /* 7 - scheduler: banner, cron round trip, validation, styled Recall Start button */
    await tab(page, 'tab-scheduler');
    const recallBtnCls = await page.$eval('#btn-start-recall', (n) => n.className);
    assert.ok(recallBtnCls.includes('btn-primary') || recallBtnCls.includes('btn-secondary'), `btn-start-recall must have styled button variant (got: ${recallBtnCls})`);
    await page.waitForFunction(() => !document.getElementById('sched-managed-banner').classList.contains('hidden'));
    assert.match(await text(page, '#sched-managed-detail'), /version 7/);
    assert.strictEqual(await page.$eval('#sched-cron-offers', (n) => n.value), '0 9,15 * * *');
    assert.strictEqual(await page.$eval('#sched-cron-prices', (n) => n.value), '');
    let dialogs = [];
    page.on('dialog', async (d) => { dialogs.push(d.message()); await d.accept(); });
    await page.$eval('#sched-cron-prices', (n) => { n.value = 'not a cron'; });
    await page.click('#btn-save-scheduler');
    await sleep(200);
    assert.ok(dialogs.some((m) => /not valid/.test(m)), 'a malformed cron is rejected on the client');
    assert.ok(!state.posts.some((p) => p.url === '/api/scheduler'), 'nothing is sent for an invalid cron');
    dialogs = [];
    await page.$eval('#sched-cron-prices', (n) => { n.value = '*/30 8-18 * * 1-5'; });
    await page.click('#btn-save-scheduler');
    await sleep(300);
    const saved = state.posts.filter((p) => p.url === '/api/scheduler').pop();
    assert.strictEqual(saved.body.tasks.prices.cron, '*/30 8-18 * * 1-5');
    assert.strictEqual(saved.body.tasks.offers.cron, '0 9,15 * * *', 'existing crons round-trip untouched');
    assert.strictEqual(saved.body.tasks.recall.cron, null, 'an empty field clears the cron');

    /* 8 - degraded server + restart-required banner */
    Object.assign(state.agent, { state: 'degraded', lastError: 'getaddrinfo ENOTFOUND', restartPending: true, restartReason: 'The server changed this desktop\'s database.' });
    await page.evaluate(() => window.FdwAgentUi.refreshAgent());
    await page.waitForFunction(() => !document.getElementById('restart-banner').classList.contains('hidden'));
    assert.match(await text(page, '#restart-detail'), /restarts by itself/i);
    assert.match(await text(page, '#agent-badge .text'), /offline/i);
    await tab(page, 'tab-settings');
    assert.match(await text(page, '#srv-error'), /ENOTFOUND/);
    await page.click('#btn-restart-dismiss');
    assert.ok(!(await visible(page, '#restart-banner')), 'banner can be dismissed');
    state.agent.supervised = false;
    state.agent.restartReason = 'New database.';
    state.agent.restartPending = false;
    await page.evaluate(() => window.FdwAgentUi.refreshAgent());
    state.agent.restartPending = true;
    await page.evaluate(() => window.FdwAgentUi.refreshAgent());
    await page.waitForFunction(() => !document.getElementById('restart-banner').classList.contains('hidden'));
    assert.match(await text(page, '#restart-detail'), /close and reopen/i, 'unsupervised installs are told to restart by hand');

    /* 9 - server text is never interpreted as HTML */
    Object.assign(state.agent, { state: 'degraded', lastError: '<img src=x onerror="window.__xss=1">' });
    state.sessions.amazon.lastError = '<img src=x onerror="window.__xss=1">';
    await page.evaluate(() => Promise.all([window.FdwAgentUi.refreshAgent(), window.FdwAgentUi.refreshSessions()]));
    await sleep(200);
    assert.strictEqual(await page.evaluate(() => window.__xss), undefined, 'markup in server text stays text');

    /* 9b - Flipkart encrypted credentials card inside Marketplace Logins submits cleanly */
    await tab(page, 'tab-session');
    await page.type('#input-fk-cred-email', 'seller@example.com');
    await page.type('#input-fk-cred-password', 'secret123');
    await page.click('#btn-save-fk-creds');
    await page.waitForFunction(() => /saved/i.test(document.getElementById('fk-cred-feedback').textContent));
    const fkCredPost = state.posts.filter((p) => p.url === '/api/sessions/flipkart/credentials').pop();
    assert.deepStrictEqual(fkCredPost.body, { email: 'seller@example.com', password: 'secret123' });
    assert.strictEqual(await page.$eval('#input-fk-cred-password', (n) => n.value), '', 'Flipkart password field cleared after save');

    /* 10 - narrow window & mobile (390px): header stays clean and zero horizontal overflow */
    await page.close();
    state.agent.restartPending = false;
    state.agent.lastError = null;
    state.agent.state = 'connected';
    page = await open(950, 650);
    const header = await page.$eval('.top-nav', (n) => n.getBoundingClientRect().height);
    assert.ok(header < 80, `header does not wrap at the shell's minimum width (was ${header}px)`);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 1, `no horizontal overflow at 950px (was ${overflow}px)`);
    await page.close();

    page = await open(390, 844);
    const mobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(mobileOverflow <= 1, `no horizontal overflow at 390px mobile width (was ${mobileOverflow}px)`);
    await page.close();

    /* 11 - signed out again: sessions are cleared, overlay returns */
    page = await open();
    state.authed = false;
    state.agent.state = 'signed-out';
    await page.evaluate(() => fetch('/api/auth/me').then(() => window.FdwAgentUi.setSignedIn(false)));
    await page.waitForFunction(() => document.querySelectorAll('.mp-card').length === 0);
    await page.close();

    assert.deepStrictEqual(problems, [], `page errors: ${problems.join(' | ')}`);
    console.log('40-desktop-ui: OK');
  } finally {
    await browser.close().catch(() => {});
    server.close();
  }
}

main().then(() => process.exit(0), (err) => {
  console.error('40-desktop-ui failed:', err && err.stack ? err.stack : err);
  process.exit(1);
});
