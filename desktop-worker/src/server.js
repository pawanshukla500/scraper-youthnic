'use strict';

// Must run before anything else is required: the packaged layout keeps dependencies in engine\node_modules
// while the shared scraper modules live outside it (see module-paths.js).
require('./module-paths').ensureEngineModulesOnPath();

const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');

// When run directly, supervise ourselves so the engine can restart itself (for example to pick up a database
// connection granted by the server). Tests/probes (DESKTOP_NO_AUTOSTART=1) and required use are unaffected.
if (require.main === module) {
  const supervisor = require('./supervisor');
  if (supervisor.shouldSupervise()) {
    supervisor.supervise(__filename);
    return;
  }
  supervisor.exitWithSupervisor();
}

const { resolveConfigPath, resolveDataDir, resolveDownloadsDir, ensureWorkingDirectories, migrateLegacyEngineData } = require('./utils/data-dir');

// 1. Resolve worker-config.json robustly before loading any modules
function findConfig() {
  // WORKER_CONFIG_PATH / WORKER_DATA_DIR keep tests and unusual installs away from the default files.
  const resolved = resolveConfigPath();
  const candidates = [
    resolved,
    ...(process.env.WORKER_CONFIG_PATH ? [path.resolve(process.env.WORKER_CONFIG_PATH)] : []),
    path.resolve(__dirname, '..', '..', 'worker-config.json'),
    path.resolve(__dirname, '..', 'worker-config.json'),
    path.resolve(process.cwd(), 'worker-config.json'),
    path.resolve(__dirname, 'worker-config.json')
  ].filter((p, idx, arr) => p && arr.indexOf(p) === idx);
  for (const c of candidates) {
    if (fs.existsSync(c)) {
      try {
        return { path: c, data: JSON.parse(fs.readFileSync(c, 'utf8')) };
      } catch (_) {}
    }
  }
  return { path: resolved || candidates[0], data: { version: '1.0.0', port: 48291 } };
}

const DATA_DIR = resolveDataDir();
migrateLegacyEngineData(DATA_DIR);
ensureWorkingDirectories(DATA_DIR);
if (!process.env.WORKER_DATA_DIR) process.env.WORKER_DATA_DIR = DATA_DIR;
const DOWNLOAD_DIR = resolveDownloadsDir(DATA_DIR);
process.env.DOWNLOAD_DIR = DOWNLOAD_DIR;
const resolvedConfig = findConfig();
const initialConfig = resolvedConfig.data;
let configPath = resolvedConfig.path;

// 2. Populate environment variables before requiring any scraper modules. The root-app
// scrapers load src/config.js, which requires DATABASE_URL and must match db-client's database.
// A database connection granted by the server (cached, encrypted) is applied BEFORE any pool is built, unless
// the operator pinned their own databaseUrl in worker-config.json.
const bootGrant = require('./agent/boot-grant');
const databaseUrlPinned = !bootGrant.isPlaceholderDatabaseUrl(initialConfig.databaseUrl);
bootGrant.applyCachedGrantEnvAtBoot(DATA_DIR, { databaseUrlPinned });
const bootEnv = {
  PRICE_DATABASE_URL: process.env.PRICE_DATABASE_URL || null,
  OFFER_DATABASE_URL: process.env.OFFER_DATABASE_URL || null,
  AMAZON_DATABASE_URL: process.env.AMAZON_DATABASE_URL || null,
};
process.env.DATABASE_URL = require('./db/db-client').getDatabaseUrl();
if (!process.env.FLIPKART_EMAIL) {
  process.env.FLIPKART_EMAIL = 'seller@local';
}
if (!process.env.FLIPKART_PASSWORD) {
  process.env.FLIPKART_PASSWORD = 'local';
}
if (!process.env.DESKTOP_PORT && initialConfig.port) {
  process.env.DESKTOP_PORT = String(initialConfig.port);
}

const express = require('express');
const db = require('./db/db-client');
const bootDatabaseUrl = db.getDatabaseUrl();
const browserService = require('./scraper/browser-service');
if (!process.env.PUPPETEER_EXECUTABLE_PATH) {
  const detectedBrowser = browserService.resolveBrowserPath();
  if (detectedBrowser) process.env.PUPPETEER_EXECUTABLE_PATH = detectedBrowser;
}
const offerWorker = require('./scraper/offer-worker');
const priceWorker = require('./scraper/price-worker');
const recallWorker = require('./scraper/recall-worker');
const activeListingsWorker = require('./scraper/active-listings-worker');
const amazonWorker = require('./scraper/amazon-worker');
const myntraWorker = require('./scraper/myntra-worker');
const reviewsWorker = require('./scraper/reviews-worker');
const cronManager = require('./scheduler/cron-manager');
const githubUpdater = require('./updater/github-updater');
// Installed version: version.json inside the release (an update replaces it); the operator's config may be stale.
const APP_VERSION = githubUpdater.getCurrentVersion();
const { AutoUpdater } = require('./updater/auto-updater');
const authService = require('./auth/auth-service');
const stagingManager = require('./staging/staging-manager');
const { AgentClient } = require('./agent/agent-client');
const { applyGrant } = require('./agent/apply-grant');
const { executeCommand } = require('./agent/command-executor');
const { createQueueClaimer } = require('./queue/queue-claimer');
const { createRunClaimer } = require('./scheduler/run-claimer');
const marketplaceAuth = require('./auth/marketplace-auth');
const { formatErrorMessage } = require('./utils/format-error');

const app = express();
const server = http.createServer(app);

// Loopback origin and host validation to protect local daemon from malicious web pages
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin) {
    try {
      const parsedOrigin = new URL(origin);
      const host = parsedOrigin.hostname;
      if (host !== '127.0.0.1' && host !== 'localhost') {
        return res.status(403).json({ error: 'Cross-origin access from external web domains is forbidden.' });
      }
    } catch (_) {
      return res.status(403).json({ error: 'Invalid Origin header.' });
    }
  }

  const hostHeader = req.headers.host;
  if (hostHeader) {
    const hostOnly = hostHeader.split(':')[0].toLowerCase();
    if (hostOnly !== '127.0.0.1' && hostOnly !== 'localhost') {
      return res.status(403).json({ error: 'Invalid Host header for local desktop worker.' });
    }
  }

  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    if (req.method === 'OPTIONS') {
      return res.sendStatus(204);
    }
  }

  next();
});

app.use(express.json());
app.use(express.static(path.join(__dirname, 'ui')));

function getConfig() {
  const cfg = findConfig();
  configPath = cfg.path;
  return cfg.data;
}

function saveConfig(data) {
  fs.writeFileSync(configPath, JSON.stringify(data, null, 2), 'utf8');
}

// In-Memory Log Buffer (Keeps last 300 logs for streaming & UI viewing)
const logBuffer = [];
const CONSOLE_LOG_SOURCES = new Set(['Agent', 'DB', 'Queue', 'Auth', 'System', 'Updater', 'Staging']);
function addLog(source, level, message) {
  const item = {
    id: Date.now() + Math.random(),
    source,
    level,
    message,
    time: new Date().toLocaleTimeString()
  };
  logBuffer.push(item);
  if (logBuffer.length > 300) logBuffer.shift();
  if (CONSOLE_LOG_SOURCES.has(source)) {
    console.log(`[${String(source).toUpperCase()}] [${String(level || 'info').toUpperCase()}] ${message}`);
  }
  broadcastSSE('log', item);
}

// Attach event listeners to workers
offerWorker.on('log', (e) => addLog('Offers', e.level, e.message));
offerWorker.on('progress', (p) => broadcastSSE('offer_progress', p));
offerWorker.on('complete', (c) => {
  addLog('Offers', 'success', `Offer Scrape Completed: ${c.totalOffers} offers, ${c.totalListings} listings.`);
  broadcastSSE('offer_complete', c);
});
offerWorker.on('error', (err) => {
  const msg = formatErrorMessage(err);
  addLog('Offers', 'error', `Offer Scrape Failed: ${msg}`);
  broadcastSSE('offer_error', { message: msg });
});

priceWorker.on('log', (e) => addLog('Prices', e.level, e.message));
priceWorker.on('progress', (p) => broadcastSSE('price_progress', p));
priceWorker.on('complete', (c) => {
  addLog('Prices', 'success', `Price Scrape Completed: ${c.totalListings} listings (OK: ${c.okCount}, Fail: ${c.failCount}).`);
  broadcastSSE('price_complete', c);
});
priceWorker.on('error', (err) => {
  const msg = formatErrorMessage(err);
  addLog('Prices', 'error', `Price Scrape Failed: ${msg}`);
  broadcastSSE('price_error', { message: msg });
});

// Recall Worker Events
recallWorker.on('log', (e) => addLog('Recall', e.level, e.message));
recallWorker.on('progress', (p) => broadcastSSE('recall_progress', p));
recallWorker.on('complete', (c) => {
  addLog('Recall', 'success', `FBF Recall Scrape Completed: ${c.processed} processed, ${c.appendedRows} appended.`);
  broadcastSSE('recall_complete', c);
});
recallWorker.on('error', (err) => {
  const msg = formatErrorMessage(err);
  addLog('Recall', 'error', `FBF Recall Scrape Failed: ${msg}`);
  broadcastSSE('recall_error', { message: msg });
});

// Active Listings Worker Events
activeListingsWorker.on('log', (e) => addLog('ActiveListings', e.level, e.message));
activeListingsWorker.on('complete', (c) => {
  addLog('ActiveListings', 'success', 'Flipkart Active Listings Scrape completed.');
  broadcastSSE('active_listings_complete', c);
});
activeListingsWorker.on('error', (err) => {
  const msg = formatErrorMessage(err);
  addLog('ActiveListings', 'error', `Active Listings Scrape Failed: ${msg}`);
  broadcastSSE('active_listings_error', { message: msg });
});

// Amazon Worker Events
amazonWorker.on('log', (e) => addLog('Amazon', e.level, e.message));
amazonWorker.on('complete', (c) => {
  addLog('Amazon', 'success', `Amazon ASIN Scrape Completed: ${c.count || 0} ASIN(s).`);
  broadcastSSE('amazon_complete', c);
});
amazonWorker.on('error', (err) => {
  const msg = formatErrorMessage(err);
  addLog('Amazon', 'error', `Amazon ASIN Scrape Failed: ${msg}`);
  broadcastSSE('amazon_error', { message: msg });
});

// Myntra Worker Events
myntraWorker.on('log', (e) => addLog('Myntra', e.level, e.message));
myntraWorker.on('complete', (c) => {
  addLog('Myntra', 'success', 'Myntra Scrape completed.');
  broadcastSSE('myntra_complete', c);
});
myntraWorker.on('error', (err) => {
  const msg = formatErrorMessage(err);
  addLog('Myntra', 'error', `Myntra Scrape Failed: ${msg}`);
  broadcastSSE('myntra_error', { message: msg });
});

// Reviews Worker Events
reviewsWorker.on('log', (e) => addLog('Reviews', e.level, e.message));
reviewsWorker.on('complete', (c) => {
  addLog('Reviews', 'success', 'Reviews Scrape completed.');
  broadcastSSE('reviews_complete', c);
});
reviewsWorker.on('error', (err) => {
  const msg = formatErrorMessage(err);
  addLog('Reviews', 'error', `Reviews Scrape Failed: ${msg}`);
  broadcastSSE('reviews_error', { message: msg });
});

cronManager.on('log', (e) => addLog('Scheduler', e.level, e.message));
marketplaceAuth.otpGate.on('need_otp', (e) => {
  addLog('Session', 'warn', `${e.marketplace} is waiting for a one-time code — enter it in the Sessions tab.`);
  broadcastSSE('need_otp', e);
});
marketplaceAuth.otpGate.on('changed', (pending) => broadcastSSE('otp_pending', { pending }));

// --- Desktop agent (server-provisioned control plane, Protocol §8) ---
const agentClient = new AgentClient({
  configServerUrl: initialConfig.serverUrl,
  allowInsecureServer: initialConfig.allowInsecureServer === true,
  dataDir: DATA_DIR,
  appVersion: APP_VERSION,
  deviceName: initialConfig.deviceName || os.hostname(),
  log: (level, msg) => addLog('Agent', level, msg),
});
agentClient.loadCachedSessionSync();
authService.setAgentClient(agentClient);
process.env.WORKER_DEVICE_ID = agentClient.deviceId;
db.setRelay(agentClient, {
  onLog: (level, msg) => addLog('DB', level, msg),
  onTransportSwitch: (info) => broadcastSSE('db_transport', info),
});
cronManager.setReadinessGate(() => {
  if (databaseUrlPinned) return true;
  if (agentClient.token || authService.getSavedUser()) return true;
  return !bootGrant.isPlaceholderDatabaseUrl(db.getDatabaseUrl());
});

const queueClaimer = createQueueClaimer({
  db,
  workers: {
    offers: offerWorker,
    prices: priceWorker,
    recall: recallWorker,
    activeListings: activeListingsWorker,
    amazon: amazonWorker,
    reviews: reviewsWorker,
    myntra: myntraWorker,
  },
  log: (level, msg) => addLog('Queue', level, msg),
  deviceId: agentClient.deviceId,
});

// An engine restart is needed when the server grants a database the already-loaded scraper modules do not use.
let restartPending = false;
let restartReason = null;
function requestRestart(reason) {
  if (restartPending) return;
  restartPending = true;
  restartReason = reason;
  addLog('System', 'warn', `Engine restart needed: ${reason}.`);
  broadcastSSE('restart_pending', { reason, automatic: process.env.FDW_SUPERVISED === '1' });
  if (process.env.FDW_SUPERVISED !== '1') return; // no supervisor: the UI asks the operator to restart the app
  const attempt = () => {
    if (cronManager.isBusy()) return setTimeout(attempt, 10_000);
    addLog('System', 'info', 'Restarting the engine to apply the server settings…');
    return setTimeout(() => process.exit(75), 800);
  };
  setTimeout(attempt, 2_000);
}

function applyRemoteGrant(grant) {
  const summary = applyGrant(grant, {
    db,
    cronManager,
    log: (level, msg) => addLog('Agent', level, msg),
    saveMarketplaceCredentials: (name, creds) => marketplaceAuth.saveCredentials(name, creds),
    databaseUrlPinned,
    bootDatabaseUrl,
    bootEnv,
  });
  if (summary.restartRequired) {
    requestRestart('the server granted a different database connection');
  } else if (grant && grant.database && grant.database.url == null) {
    // Server DB is loopback-only: activate Admin HTTPS DB Relay in the background and wake scheduler/queue.
    db.testConnection().then((res) => {
      if (res && res.ok) {
        lastQueuePollError = null;
        if (process.env.DESKTOP_NO_AUTOSTART !== '1') {
          checkRemotePendingJobs();
          cronManager.notifyReady();
        }
      }
    }).catch(() => {});
  }
  return summary;
}

agentClient.on('grant', (grant) => applyRemoteGrant(grant));
agentClient.on('state', (state) => {
  if (state === 'signed-out') {
    db.resetTransportState();
    const cleared = authService.clearLocalAgentSession();
    if (cleared) {
      broadcastSSE('auth_change', { authenticated: false, user: null });
    }
  }
  addLog('Agent', 'info', `Agent state: ${state}`);
  broadcastSSE('agent_state', { agent: agentClient.getStatus() });
});
let commandQueue = Promise.resolve();
let lastHeartbeatDbStatus = { ok: false, latencyMs: null, transport: 'direct' };

agentClient.on('command', (command) => {
  commandQueue = commandQueue.then(async () => {
    try {
      const outcome = await executeCommand(command, {
        cronManager,
        stagingManager,
        githubUpdater,
        agentClient,
        marketplaceAuth,
        applyRemoteGrant,
        log: (level, msg) => addLog('Agent', level, msg),
      });
      addLog('Agent', outcome.status === 'done' ? 'success' : 'error', `Command ${command.command} #${command.id}: ${outcome.status}`);
      await agentClient.reportCommandResult(command.id, outcome.status, outcome.result).catch((err) => {
        addLog('Agent', 'warn', `Command result report failed: ${err.message}`);
      });
    } catch (err) {
      addLog('Agent', 'error', `Command ${command?.command || 'unknown'} #${command?.id || '?'} failed: ${err.message}`);
    }
  });
});
agentClient.setStatusProvider(async () => {
  const sessions = {};
  for (const mp of ['flipkart', 'amazon', 'myntra']) {
    const s = await marketplaceAuth.getSessionStatus(mp).catch(() => null);
    if (s) sessions[mp] = { state: s.state, method: s.method, lastValidatedAt: s.lastValidatedAt, cookieCount: s.cookieCount };
  }
  let dbStatus = { ...lastHeartbeatDbStatus, stale: true };
  try {
    const t = await Promise.race([
      db.testConnection(),
      new Promise((resolve) => setTimeout(() => resolve({ timedOut: true }), 4000)),
    ]);
    if (t && !t.timedOut) {
      const transport = t.transport || (typeof db.getTransportState === 'function' ? db.getTransportState().transport : 'direct');
      dbStatus = { ok: Boolean(t.ok), latencyMs: t.latencyMs ?? null, transport };
      lastHeartbeatDbStatus = dbStatus;
    }
  } catch (_) {}
  return {
    appVersion: APP_VERSION,
    grantVersion: agentClient.grant?.grantVersion || null,
    scheduleVersion: cronManager.remoteScheduleVersion ?? agentClient.grant?.schedule?.version ?? null,
    workers: {
      offers: { running: offerWorker.isRunning, jobId: offerWorker.currentJobId || null },
      prices: { running: priceWorker.isRunning, jobId: priceWorker.currentJobId || null },
      recall: { running: recallWorker.isRunning, jobId: recallWorker.currentJobId || null },
      activeListings: { running: activeListingsWorker.isRunning, jobId: activeListingsWorker.currentJobId || null },
      amazon: { running: amazonWorker.isRunning, jobId: amazonWorker.currentJobId || null },
      myntra: { running: myntraWorker.isRunning, jobId: myntraWorker.currentJobId || null },
      reviews: { running: reviewsWorker.isRunning, jobId: reviewsWorker.currentJobId || null },
    },
    sessions,
    db: dbStatus,
    updater: autoUpdater.getStatus(),
    queueListener: true,
    osUptimeSec: Math.round(os.uptime()),
  };
});

cronManager.setRemoteSchedulePusher(async ({ baseVersion, schedule }) => {
  if (!agentClient.token) throw new Error('Not signed in to the agent server');
  return agentClient.pushSchedule({ baseVersion, schedule });
});
cronManager.setScheduleRunClaimer(createRunClaimer(db), agentClient.deviceId);

// --- Automatic self-update (download + install when idle, restart to apply) ---
const autoUpdater = new AutoUpdater({
  updater: githubUpdater,
  enabled:
    process.env.DESKTOP_AUTO_UPDATE !== '0' &&
    initialConfig.autoUpdate !== false &&
    initialConfig.autoUpdateCheck !== false,
  checkIntervalMs: (Number(initialConfig.updateCheckIntervalHours) || 2) * 60 * 60 * 1000,
  bootDelayMs: 6000,
  isBusy: () =>
    offerWorker.isRunning || priceWorker.isRunning || recallWorker.isRunning ||
    activeListingsWorker.isRunning || amazonWorker.isRunning || myntraWorker.isRunning ||
    reviewsWorker.isRunning || cronManager.isPipelineRunning,
  log: (level, msg) => addLog('Updater', level, msg),
});
autoUpdater.on('update_available', (info) => {
  addLog('Updater', 'success', `🎉 Update Available: ${info.releaseName} (${info.releaseTag})!`);
  broadcastSSE('update_available', info);
});
autoUpdater.on('progress', (p) => broadcastSSE('update_progress', p));
autoUpdater.on('downloaded', ({ version }) => {
  addLog('Updater', 'success', `Update ${version} downloaded — installing when idle.`);
});
autoUpdater.on('applying', ({ version }) => {
  addLog('Updater', 'warn', `Installing update ${version}; the desktop app will restart (previous version restored automatically if the new build fails its health check).`);
});
autoUpdater.on('state', (status) => broadcastSSE('updater_state', { updater: status }));

// Remote Web Dashboard Job Queue Poller — claim logic lives in
// queue/queue-claimer.js (FOR UPDATE SKIP LOCKED + device stamps).
let lastQueuePollError = null;
async function checkRemotePendingJobs() {
  if (!databaseUrlPinned && !agentClient.token && !authService.getSavedUser() && bootGrant.isPlaceholderDatabaseUrl(db.getDatabaseUrl())) {
    return;
  }
  try {
    await queueClaimer.checkPendingJobs();
    lastQueuePollError = null;
  } catch (err) {
    const msg = formatErrorMessage(err);
    // Report each new failure once (for example a missing job table) instead of hiding it.
    if (msg !== lastQueuePollError) {
      lastQueuePollError = msg;
      addLog('Queue', 'error', `Job queue check failed: ${msg}`);
    }
  }
}

// Start PostgreSQL LISTEN on channel "job_queue_events" (<50ms instant trigger)
// Skipped in verification mode (DESKTOP_NO_AUTOSTART=1) so probes never claim jobs.
if (process.env.DESKTOP_NO_AUTOSTART !== '1') {
  queueClaimer.requeueOrphans().catch(() => {});
  db.startQueueListener(
    (event) => {
      addLog('Queue', 'info', `[NOTIFY] Instant event on table "${event.table}" for Job #${event.id} (Status: ${event.status})`);
      if (event && event.status === 'cancelled' && event.table && event.id) {
        const tableWorkerMap = {
          scrape_jobs: offerWorker,
          price_scrape_jobs: priceWorker,
          recall_scrape_jobs: recallWorker,
          active_listing_jobs: activeListingsWorker,
          amazon_asin_scrape_jobs: amazonWorker,
          myntra_scrape_jobs: myntraWorker,
          review_scrape_jobs: reviewsWorker,
        };
        const targetWorker = tableWorkerMap[event.table];
        if (targetWorker && targetWorker.isRunning && !targetWorker.shouldAbort && Number(targetWorker.currentJobId) === Number(event.id)) {
          addLog('Queue', 'warn', `Web dashboard cancelled Job #${event.id} on ${event.table}; stopping local worker...`);
          Promise.resolve(targetWorker.stop()).catch(() => {});
        }
        return;
      }
      checkRemotePendingJobs();
    },
    (level, msg) => addLog('Queue', level, msg)
  );

  // Fallback interval (runs every 15 seconds as a safety net against network blips)
  setInterval(checkRemotePendingJobs, 15000);
}

// Server-Sent Events (SSE) Clients
const sseClients = new Set();
function broadcastSSE(type, data) {
  const payload = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(payload);
    } catch (_) {
      sseClients.delete(client);
    }
  }
}

app.get('/api/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  sseClients.add(res);
  req.on('close', () => {
    sseClients.delete(res);
  });

  // Send initial state
  res.write(`event: initial_state\ndata: ${JSON.stringify({
    offerRunning: offerWorker.isRunning,
    priceRunning: priceWorker.isRunning,
    recallRunning: recallWorker.isRunning,
    activeListingsRunning: activeListingsWorker.isRunning,
    amazonRunning: amazonWorker.isRunning,
    myntraRunning: myntraWorker.isRunning,
    reviewsRunning: reviewsWorker.isRunning,
    user: authService.getSavedUser(),
    staging: stagingManager.getStagingStats(),
    logs: logBuffer.slice(-50)
  })}\n\n`);
});

// Middleware: Require Dashboard Authentication for Scraping & Controls
function requireAuth(req, res, next) {
  const user = authService.getSavedUser();
  if (!user) {
    return res.status(401).json({
      error: 'Authentication required. Please sign in with your web dashboard ID & password.'
    });
  }
  req.user = user;
  next();
}

// 0. Authentication Routes
app.post('/api/auth/login', async (req, res) => {
  const { email, password } = req.body || {};
  const result = await authService.login(email, password);
  if (result.success) {
    addLog('Auth', 'success', `User authenticated: ${result.user.name} (${result.user.email}) [${result.user.role}] via ${result.mode || 'local'}`);
    lastQueuePollError = null;
    db.resetTransportState();
    if (!restartPending) {
      // Probe direct PG / Admin HTTPS DB Relay right away without blocking the sign-in response.
      db.testConnection().then((dbRes) => {
        if (dbRes && dbRes.ok) {
          broadcastSSE('db_transport', { mode: dbRes.mode || 'direct', database: dbRes.database });
          if (process.env.DESKTOP_NO_AUTOSTART !== '1') {
            checkRemotePendingJobs();
            cronManager.notifyReady();
          }
        }
      }).catch(() => {});
    }
    broadcastSSE('auth_change', { authenticated: true, user: result.user });
    res.json(result);
  } else {
    addLog('Auth', 'warn', `Login failed for ${email || 'unknown'}: ${result.error}`);
    res.status(401).json(result);
  }
});

app.get('/api/auth/me', (req, res) => {
  const user = authService.getSavedUser();
  res.json({ authenticated: Boolean(user), user });
});

app.post('/api/auth/logout', async (req, res) => {
  await authService.logout();
  db.resetTransportState();
  addLog('Auth', 'info', 'User logged out from Desktop Worker.');
  broadcastSSE('auth_change', { authenticated: false, user: null });
  broadcastSSE('agent_state', { agent: agentClient.getStatus() });
  res.json({ success: true });
});

// 0b. Desktop agent control plane (Protocol §8)
app.get('/api/agent/status', (_req, res) => {
  res.json({
    success: true,
    agent: {
      ...agentClient.getStatus(),
      restartPending,
      restartReason,
      supervised: process.env.FDW_SUPERVISED === '1',
      databaseUrlPinned,
      appVersion: APP_VERSION,
      dbTransport: db.getTransportState(),
    },
    scheduler: cronManager.getStatus(),
    otpPending: marketplaceAuth.otpGate.pending(),
  });
});

app.post('/api/agent/sync', requireAuth, async (_req, res) => {
  try {
    db.resetTransportState();
    const grant = await agentClient.fetchGrant();
    applyRemoteGrant(grant);
    db.testConnection().catch(() => null);
    res.json({ success: true, agent: agentClient.getStatus() });
  } catch (err) {
    res.status(err.status || 502).json({ error: err.message });
  }
});

app.get('/api/sessions', requireAuth, async (_req, res) => {
  const sessions = {};
  for (const mp of ['flipkart', 'amazon', 'myntra']) {
    const status = await marketplaceAuth.getSessionStatus(mp).catch(() => ({ state: 'missing', method: null, cookieCount: 0 }));
    let creds = {};
    try { creds = marketplaceAuth.getConfiguredCredentials(mp) || {}; } catch (_) { /* none configured */ }
    // Only whether a login is configured is shown - never the e-mail or password.
    sessions[mp] = { ...status, credentialsConfigured: Boolean(creds.email && creds.password) };
  }
  res.json({ success: true, sessions, otpPending: marketplaceAuth.otpGate.pending() });
});

app.post('/api/sessions/:marketplace/credentials', requireAuth, async (req, res) => {
  const marketplace = String(req.params.marketplace || '').toLowerCase();
  if (!['flipkart', 'amazon', 'myntra'].includes(marketplace)) {
    return res.status(400).json({ error: `Unknown marketplace: ${marketplace}` });
  }
  const body = req.body || {};
  const email = body.email === null ? null : String(body.email || '').trim();
  const password = body.password === null ? null : String(body.password || '');
  const pricePhone = body.pricePhone === null ? null : String(body.pricePhone || '').trim();

  if (email !== null && password !== null) {
    if (!email || !password) {
      return res.status(400).json({ error: `${marketplace} login email/username and password are required.` });
    }
    if (/^seller@local$/i.test(email) || password === 'local') {
      return res.status(400).json({ error: 'Enter your real marketplace login credentials (placeholder values rejected).' });
    }
  }

  marketplaceAuth.saveCredentials(marketplace, {
    ...(email !== undefined ? { email } : {}),
    ...(password !== undefined ? { password } : {}),
    ...(pricePhone !== undefined ? { pricePhone } : {}),
  });
  await marketplaceAuth.clearCooldown(marketplace).catch(() => {});

  const stored = marketplaceAuth.getConfiguredCredentials(marketplace);
  if (marketplace === 'flipkart') {
    if (stored.email) process.env.FLIPKART_EMAIL = stored.email;
    if (stored.password) process.env.FLIPKART_PASSWORD = stored.password;
    if (stored.pricePhone) process.env.FLIPKART_PRICE_PHONE = stored.pricePhone;
  } else if (marketplace === 'amazon') {
    if (stored.email) process.env.AMAZON_EMAIL = stored.email;
    if (stored.password) process.env.AMAZON_PASSWORD = stored.password;
  } else if (marketplace === 'myntra') {
    if (stored.email) process.env.MYNTRA_EMAIL = stored.email;
    if (stored.password) process.env.MYNTRA_PASSWORD = stored.password;
  }

  addLog('Session', 'success', `Saved encrypted ${marketplace} login credentials locally (DPAPI protected).`);
  return res.json({
    success: true,
    marketplace,
    credentialsConfigured: Boolean(stored.email && stored.password),
    email: stored.email || '',
  });
});

app.post('/api/sessions/:marketplace/login', requireAuth, async (req, res) => {
  const marketplace = String(req.params.marketplace || '').toLowerCase();
  if (!['flipkart', 'amazon', 'myntra'].includes(marketplace)) {
    return res.status(400).json({ error: `Unknown marketplace: ${marketplace}` });
  }
  const mode = String(req.body?.mode || 'auto'); // auto | manual (skip the automatic attempt) | never-manual
  addLog('Session', 'info', `Starting ${marketplace} login (mode: ${mode}) via marketplace-auth…`);
  marketplaceAuth.ensureSession({
    marketplace,
    headless: false,
    skipAuto: mode === 'manual',
    allowManual: mode !== 'never-manual',
    notify: (msg) => addLog('Session', 'info', msg),
    onManual: () => broadcastSSE('need_login', { marketplace }),
    updatedByDevice: agentClient.deviceId,
  }).then((result) => {
    const { page, ...rest } = result;
    void page;
    broadcastSSE('login_update', { marketplace, ...rest });
  }).catch((err) => {
    addLog('Session', 'error', `${marketplace} login error: ${err.message}`);
  });
  res.json({ success: true, message: `${marketplace} login started.` });
});

app.post('/api/sessions/:marketplace/otp', requireAuth, (req, res) => {
  const marketplace = String(req.params.marketplace || '').toLowerCase();
  if (!['flipkart', 'amazon', 'myntra'].includes(marketplace)) {
    return res.status(400).json({ error: `Unknown marketplace: ${marketplace}` });
  }
  const accepted = marketplaceAuth.otpGate.submit(marketplace, req.body?.code);
  if (!accepted) {
    return res.status(409).json({ error: 'No sign-in is waiting for a code right now, or the code is not valid.' });
  }
  addLog('Session', 'success', `One-time code submitted for ${marketplace}.`);
  return res.json({ success: true });
});

app.post('/api/sessions/:marketplace/validate', requireAuth, async (req, res) => {
  const marketplace = String(req.params.marketplace || '').toLowerCase();
  if (!['flipkart', 'amazon', 'myntra'].includes(marketplace)) {
    return res.status(400).json({ error: `Unknown marketplace: ${marketplace}` });
  }
  try {
    const result = await marketplaceAuth.validateSession(marketplace, {
      notify: (msg) => addLog('Session', 'info', msg),
      updatedByDevice: agentClient.deviceId,
    });
    const { page, ...rest } = result;
    void page;
    return res.json({ success: true, marketplace, ...rest });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// 1. Status & Health
app.get('/api/status', async (req, res) => {
  let dbTest = { ok: false, error: 'Database status unavailable' };
  let loginState = { loggedIn: false, reason: 'check_failed' };
  try {
    dbTest = await db.testConnection();
  } catch (err) {
    dbTest = { ok: false, error: formatErrorMessage(err) };
  }
  try {
    loginState = await browserService.checkSavedLoginState();
  } catch (_) {}
  const cfg = getConfig();
  const currentUser = authService.getSavedUser();
  const stagingStats = stagingManager.getStagingStats();

  const memTotalMb = Math.round(os.totalmem() / (1024 * 1024));
  const memFreeMb = Math.round(os.freemem() / (1024 * 1024));
  const procMemMb = Math.round(process.memoryUsage().rss / (1024 * 1024));

  res.json({
    appName: cfg.appName || 'Flipkart Scraper Desktop Worker',
    version: APP_VERSION,
    db: dbTest,
    sellerLogin: loginState,
    user: currentUser,
    staging: stagingStats,
    browserPath: browserService.resolveBrowserPath(),
    browserDetected: Boolean(browserService.resolveBrowserPath()),
    queueListenerConnected: db.isQueueListenerConnected(),
    offerRunning: offerWorker.isRunning,
    priceRunning: priceWorker.isRunning,
    recallRunning: recallWorker.isRunning,
    activeListingsRunning: activeListingsWorker.isRunning,
    amazonRunning: amazonWorker.isRunning,
    myntraRunning: myntraWorker.isRunning,
    reviewsRunning: reviewsWorker.isRunning,
    pipelineRunning: cronManager.isPipelineRunning,
    scheduler: cronManager.getStatus(),
    system: {
      platform: os.platform(),
      cpus: os.cpus().length,
      memTotalMb,
      memFreeMb,
      procMemMb
    }
  });
});

// 1b. Shared Server Request Queue & Worker Job History
app.get('/api/queue/jobs', async (req, res) => {
  try {
    const snapshot = await db.getQueueJobsSnapshot({
      currentDeviceId: agentClient.deviceId,
    });
    res.json({
      success: true,
      deviceId: agentClient.deviceId,
      serverUrl: agentClient.serverUrl,
      ...snapshot,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message, jobs: [], summary: { queued: 0, running: 0, awaitingOtp: 0, completedToday: 0, failedToday: 0, listenerConnected: db.isQueueListenerConnected() } });
  }
});

app.post('/api/queue/poll', requireAuth, async (req, res) => {
  try {
    await checkRemotePendingJobs();
    const snapshot = await db.getQueueJobsSnapshot({
      currentDeviceId: agentClient.deviceId,
    });
    addLog('Queue', 'info', `Manual queue sync checked (${snapshot.summary.queued} queued, ${snapshot.summary.running} running).`);
    res.json({
      success: true,
      deviceId: agentClient.deviceId,
      ...snapshot,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/queue/jobs/:key/:id/cancel', requireAuth, async (req, res) => {
  const key = String(req.params.key || '');
  const id = Number(req.params.id);
  const workerMap = {
    offers: offerWorker,
    prices: priceWorker,
    recall: recallWorker,
    activeListings: activeListingsWorker,
    amazon: amazonWorker,
    myntra: myntraWorker,
    reviews: reviewsWorker,
  };
  const spec = (db.QUEUE_SPECS || []).find((s) => s.key === key);
  if (!spec || !Number.isInteger(id) || id < 1) {
    return res.status(400).json({ error: 'Invalid queue job reference.' });
  }
  try {
    const targetWorker = workerMap[key];
    const targetDb = typeof db.forTarget === 'function' ? db.forTarget(spec.target || 'primary') : db;
    if (targetWorker && targetWorker.isRunning && Number(targetWorker.currentJobId) === id) {
      await targetWorker.stop();
    } else {
      await targetDb.query(
        `UPDATE ${spec.table}
         SET status = 'cancelled', error_message = COALESCE(error_message, 'Cancelled from Desktop App'), finished_at = now()
         WHERE id = $1 AND status IN ('queued','pending','running','awaiting_otp')`,
        [id]
      );
      await targetDb.query('SELECT pg_notify($1, $2)', [
        'job_queue_events',
        JSON.stringify({ table: spec.table, id, status: 'cancelled' }),
      ]).catch(() => {});
    }
    addLog('Queue', 'warn', `Cancelled ${spec.label} Job #${id}.`);
    return res.json({ success: true, key, id, status: 'cancelled' });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// 2. Database Stats
app.get('/api/stats', async (req, res) => {
  try {
    const stats = await db.getDbStats();
    res.json(stats);
  } catch (err) {
    res.status(500).json({ error: err.message, totalOffers: 0, totalOfferListings: 0, totalUniqueListings: 0, todayPrices: 0 });
  }
});

// 3. Staging Queue Status
app.get('/api/staging/status', (req, res) => {
  res.json(stagingManager.getStagingStats());
});

app.post('/api/staging/flush', requireAuth, async (req, res) => {
  try {
    const result = await stagingManager.flushPendingStagedData((m) => addLog('Staging', 'info', m));
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 4. Offer Scraper Controls (Guarded with requireAuth)
app.post('/api/offers/start', requireAuth, async (req, res) => {
  if (offerWorker.isRunning) {
    return res.status(400).json({ error: 'Offer scraper is already running.' });
  }
  const { skipToday = true, maxOffers = 0, pauseMs = 2500 } = req.body || {};
  offerWorker.run({ skipToday, maxOffers, pauseMs }).catch(() => {});
  res.json({ success: true, message: 'Offer scraper started.' });
});

app.post('/api/offers/stop', requireAuth, async (req, res) => {
  try {
    await offerWorker.stop();
    res.json({ success: true, message: 'Offer scraper stopped.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 5. Price Scraper Controls (Guarded with requireAuth)
app.post('/api/prices/start', requireAuth, async (req, res) => {
  if (priceWorker.isRunning) {
    return res.status(400).json({ error: 'Price scraper is already running.' });
  }
  const cfg = getConfig();
  const body = req.body || {};
  const workers = Number(body.workers || cfg.priceWorkers || cfg.scraping?.priceWorkers || 3);
  const batchSize = Number(body.batchSize || cfg.priceBatchSize || cfg.scraping?.priceBatchSize || 60);
  const { forceAll = false, limit = 0 } = body;
  priceWorker.run({ forceAll, limit, batchSize, workers }).catch(() => {});
  res.json({ success: true, message: 'Price scraper started.' });
});

app.post('/api/prices/stop', requireAuth, async (req, res) => {
  try {
    await priceWorker.stop();
    res.json({ success: true, message: 'Price scraper stopped.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 6. Full Pipeline (Guarded with requireAuth)
app.post('/api/pipeline/start', requireAuth, async (req, res) => {
  if (cronManager.isPipelineRunning || offerWorker.isRunning || priceWorker.isRunning) {
    return res.status(400).json({ error: 'A scraper job is already running.' });
  }
  cronManager.runFullPipelineManually().catch(() => {});
  res.json({ success: true, message: 'Full pipeline started (Offers + Prices).' });
});

// 7. Flipkart Seller Login Management (Guarded with requireAuth)
app.post('/api/login/open', requireAuth, async (req, res) => {
  addLog('Session', 'info', 'Opening Flipkart Seller Hub in visible window for user login...');
  browserService.launchLoginWindow({
    onStatus: (msg) => addLog('Session', 'info', msg)
  }).then((result) => {
    broadcastSSE('login_update', result);
  }).catch((err) => {
    addLog('Session', 'error', `Login window error: ${err.message}`);
  });
  res.json({ success: true, message: 'Login window launched.' });
});

app.post('/api/login/auto', requireAuth, async (req, res) => {
  addLog('Session', 'info', 'Starting automated Flipkart Seller login with human typing cadence...');
  browserService.launchLoginWindow({
    onStatus: (msg) => addLog('Session', 'info', msg)
  }).then((result) => {
    broadcastSSE('login_update', result);
    if (result.loggedIn) {
      addLog('Session', 'success', 'Automated seller login succeeded and session saved!');
    }
  }).catch((err) => {
    addLog('Session', 'error', `Auto-login error: ${err.message}`);
  });
  res.json({ success: true, message: 'Automated human seller login started.' });
});

app.get('/api/login/status', async (req, res) => {
  const status = await browserService.checkSavedLoginState();
  res.json(status);
});

// 7b. FBF Recall Controls (Guarded with requireAuth)
app.post('/api/recalls/start', requireAuth, async (req, res) => {
  if (recallWorker.isRunning) {
    return res.status(400).json({ error: 'FBF Recall scraper is already running.' });
  }
  const { force = false } = req.body || {};
  recallWorker.run({ triggeredBy: 'desktop-manual', force }).catch(() => {});
  res.json({ success: true, message: 'FBF Recall scraper started.' });
});

// 7c. Active Listings Controls
app.post('/api/active-listings/start', requireAuth, async (req, res) => {
  if (activeListingsWorker.isRunning) return res.status(400).json({ error: 'Active listings scraper is already running.' });
  activeListingsWorker.run({ triggeredBy: req.user?.email || 'desktop-manual' }).catch(() => {});
  res.json({ success: true, message: 'Active listings scraper started.' });
});

app.post('/api/active-listings/stop', requireAuth, async (req, res) => {
  await activeListingsWorker.stop();
  res.json({ success: true, message: 'Active listings scraper stopped.' });
});

app.post('/api/active-listings/otp', requireAuth, (req, res) => {
  const { jobId, code } = req.body || {};
  try {
    const outcome = activeListingsWorker.submitOtp(jobId, code);
    addLog('Active Listings', 'success', `OTP submitted for Active Listings Job #${outcome.jobId}.`);
    res.json({ success: true, ...outcome });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// 7d. Amazon Scraper Controls
app.post('/api/amazon/start', requireAuth, async (req, res) => {
  if (amazonWorker.isRunning) return res.status(400).json({ error: 'Amazon scraper is already running.' });
  const { asins = [], rawText = '', mode = 'browser', workers = 2 } = req.body || {};
  const list = Array.isArray(asins) && asins.length
    ? asins
    : String(rawText || '').toUpperCase().match(/\b[A-Z0-9]{10}\b/g) || [];
  const cleanAsins = [...new Set(list.map((s) => String(s || '').trim().toUpperCase()).filter((s) => /^[A-Z0-9]{10}$/.test(s)))];
  if (!cleanAsins.length) {
    return res.status(400).json({ error: 'Enter at least one 10-character Amazon ASIN (e.g. B08N5WRWNW).' });
  }
  amazonWorker.run({ asins: cleanAsins, options: { mode, workers: Number(workers) || 2 }, triggeredBy: req.user?.email || 'desktop-manual' }).catch(() => {});
  res.json({ success: true, count: cleanAsins.length, message: `Amazon scraper started (${cleanAsins.length} ASINs).` });
});

app.post('/api/amazon/stop', requireAuth, async (req, res) => {
  await amazonWorker.stop();
  res.json({ success: true, message: 'Amazon scraper stopped.' });
});

// 7e. Myntra Scraper Controls
app.post('/api/myntra/start', requireAuth, async (req, res) => {
  if (myntraWorker.isRunning) return res.status(400).json({ error: 'Myntra scraper is already running.' });
  const { startUrl, categoryIds, maxPages, maxProducts, delayMs } = req.body || {};
  myntraWorker.run({ startUrl, categoryIds, maxPages, maxProducts, delayMs, triggeredBy: req.user?.email || 'desktop-manual' }).catch(() => {});
  res.json({ success: true, message: 'Myntra scraper started.' });
});

app.post('/api/myntra/stop', requireAuth, async (req, res) => {
  await myntraWorker.stop();
  res.json({ success: true, message: 'Myntra scraper stopped.' });
});

// 7f. Reviews Scraper Controls
app.post('/api/reviews/start', requireAuth, async (req, res) => {
  if (reviewsWorker.isRunning) return res.status(400).json({ error: 'Reviews scraper is already running.' });
  const { marketplace = 'flipkart', identifiers = [], rawText = '', lookbackDays = 20, maxPages = 10, purgePrevious = false } = req.body || {};
  const mp = String(marketplace || 'flipkart').toLowerCase();
  if (!['flipkart', 'amazon'].includes(mp)) {
    return res.status(400).json({ error: 'Marketplace must be flipkart or amazon.' });
  }
  const rawInput = Array.isArray(identifiers) && identifiers.length ? identifiers : rawText;
  const cleaned = typeof reviewsWorker.cleanIdentifiers === 'function' ? reviewsWorker.cleanIdentifiers(rawInput, mp) : [];
  if (!cleaned.length) {
    const hint = mp === 'amazon' ? '10-character Amazon ASIN (e.g. B08N5WRWNW)' : 'Flipkart FSN (8-24 alphanumeric chars)';
    return res.status(400).json({ error: `Enter at least one valid ${hint}.` });
  }
  reviewsWorker.run({ marketplace: mp, identifiers: cleaned, lookbackDays, maxPages, purgePrevious, triggeredBy: req.user?.email || 'desktop-manual' }).catch(() => {});
  res.json({ success: true, count: cleaned.length, message: `Reviews scraper started (${cleaned.length} ${mp} product(s)).` });
});

app.post('/api/reviews/stop', requireAuth, async (req, res) => {
  try {
    await reviewsWorker.stop();
    res.json({ success: true, message: 'Reviews scraper stopped.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/recalls/stop', requireAuth, async (req, res) => {
  try {
    await recallWorker.stop();
    res.json({ success: true, message: 'FBF Recall scraper stopped.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/recalls/status', (req, res) => {
  res.json({ isRunning: recallWorker.isRunning, currentJobId: recallWorker.currentJobId });
});

app.post('/api/recalls/otp', requireAuth, (req, res) => {
  const { jobId, code } = req.body || {};
  try {
    const outcome = recallWorker.submitOtp(jobId, code);
    addLog('Recall', 'success', `OTP submitted for FBF Recall Job #${outcome.jobId} from desktop UI.`);
    res.json({ success: true, ...outcome });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// 8. Scheduler API
app.get('/api/scheduler', (req, res) => {
  res.json(cronManager.getStatus());
});

app.post('/api/scheduler', requireAuth, (req, res) => {
  const { enabled, offerTime, priceTime, intervalHours, autoResume, timezone, tasks } = req.body || {};
  if (tasks && typeof tasks === 'object') {
    for (const [name, t] of Object.entries(tasks)) {
      const expr = t && typeof t === 'object' ? t.cron : null;
      if (typeof expr === 'string' && expr.trim() && !require('./scheduler/cron-expr').isValidCron(expr)) {
        return res.status(400).json({ error: `Invalid cron expression for ${name}: "${expr.trim().slice(0, 60)}". Use 5 fields: minute hour day-of-month month weekday.` });
      }
    }
  }
  if (typeof timezone === 'string' && timezone) {
    try { new Intl.DateTimeFormat('en-US', { timeZone: timezone }); } catch (_) {
      return res.status(400).json({ error: `Unknown timezone: ${timezone.slice(0, 60)}` });
    }
  }
  cronManager.updateConfig({ enabled, offerTime, priceTime, intervalHours, autoResume, timezone, tasks });
  res.json({ success: true, scheduler: cronManager.getStatus() });
});

app.post('/api/scheduler/run', requireAuth, async (req, res) => {
  const task = String((req.body && req.body.task) || '').trim();
  if (!task || !cronManager.isValidTask(task)) {
    return res.status(400).json({ success: false, error: `Unknown task: ${task || '(none)'}` });
  }
  if (cronManager.isBusy()) {
    return res.status(409).json({ success: false, error: 'A scrape task is already active.' });
  }
  try {
    addLog('Scheduler', 'info', `Manual trigger: starting ${task} scraper...`);
    cronManager.runTaskManually(task).catch((err) => {
      addLog('Scheduler', 'error', `Manual task ${task} failed: ${formatErrorMessage(err)}`);
    });
    res.json({ success: true, task, started: true });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// 9. Auto-Updater API
app.get('/api/updater/check', async (req, res) => {
  addLog('Updater', 'info', 'Checking GitHub Releases for updates...');
  const result = await githubUpdater.checkForUpdates();
  if (result.hasUpdate) {
    addLog('Updater', 'success', `New update available: ${result.releaseName} (${result.releaseTag})!`);
  } else {
    addLog('Updater', 'info', 'Desktop Worker is up to date.');
  }
  res.json({ ...result, autoUpdate: autoUpdater.getStatus() });
});

app.get('/api/updater/status', (req, res) => {
  res.json({
    success: true,
    currentVersion: githubUpdater.getCurrentVersion(),
    updater: autoUpdater.getStatus(),
  });
});

app.post('/api/updater/auto-update', requireAuth, (req, res) => {
  const enabled = req.body?.enabled !== false;
  const status = autoUpdater.setEnabled(enabled);
  try {
    saveConfig({ ...getConfig(), autoUpdate: enabled, autoUpdateCheck: enabled });
  } catch (_) {}
  addLog('Updater', 'info', `Automatic updates ${enabled ? 'enabled' : 'disabled'} by operator.`);
  broadcastSSE('updater_state', { updater: status });
  res.json({ success: true, updater: status });
});

app.post('/api/updater/apply-pending', requireAuth, async (req, res) => {
  const applied = await autoUpdater.applyPending();
  const status = autoUpdater.getStatus();
  if (!applied) {
    return res.json({
      success: true,
      applied: false,
      message: status.pendingVersion
        ? 'Update downloaded; will install automatically when no scrape is running.'
        : 'No downloaded update is waiting to install.',
      updater: status,
    });
  }
  res.json({ success: true, applied: true, updater: status });
});

app.post('/api/updater/apply', requireAuth, async (req, res) => {
  const { downloadUrl, checksumUrl, assetName, expectedSha256, assetDigest } = req.body || {};
  if (!downloadUrl) return res.status(400).json({ error: 'Missing downloadUrl.' });
  
  addLog('Updater', 'info', 'Downloading update package from GitHub Releases...');
  try {
    const outcome = await githubUpdater.applyUpdate(downloadUrl, (p) => {
      broadcastSSE('update_progress', p);
    }, {
      checksumUrl: checksumUrl || null,
      assetName: assetName || null,
      expectedSha256: expectedSha256 || assetDigest || null,
    });
    addLog('Updater', 'success', 'Update downloaded successfully. Restarting application...');
    res.json(outcome);
    setTimeout(() => {
      githubUpdater.triggerRestartUpdate(outcome.batchPath);
    }, 1500);
  } catch (err) {
    addLog('Updater', 'error', `Failed to apply update: ${err.message}`);
    res.status(500).json({ error: err.message });
  }
});

// 10. Config & DB Test
app.get('/api/config', (req, res) => {
  res.json(getConfig());
});

app.post('/api/config', requireAuth, (req, res) => {
  const current = getConfig();
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const nextAllowInsecure = body.allowInsecureServer !== undefined
    ? body.allowInsecureServer === true || body.allowInsecureServer === 'true'
    : current.allowInsecureServer === true;

  let normalizedServerUrl = current.serverUrl;
  if (typeof body.serverUrl === 'string' && body.serverUrl.trim()) {
    try {
      normalizedServerUrl = agentClient.setServerUrl(body.serverUrl.trim(), { allowInsecure: nextAllowInsecure });
    } catch (err) {
      return res.status(400).json({ success: false, error: err.message });
    }
  } else if (body.allowInsecureServer !== undefined) {
    agentClient.allowInsecureServer = nextAllowInsecure;
  }

  const hasExplicitDbUrl = Object.prototype.hasOwnProperty.call(body, 'databaseUrl');
  const trimmedDbUrl = hasExplicitDbUrl ? String(body.databaseUrl || '').trim() : null;

  const updated = {
    ...current,
    ...body,
    allowInsecureServer: nextAllowInsecure,
    ...(normalizedServerUrl ? { serverUrl: normalizedServerUrl } : {}),
    scraping: {
      ...(current.scraping && typeof current.scraping === 'object' ? current.scraping : {}),
      ...(body.priceWorkers != null ? { priceWorkers: Number(body.priceWorkers) } : {}),
      ...(body.priceBatchSize != null ? { priceBatchSize: Number(body.priceBatchSize) } : {}),
    },
  };
  if (hasExplicitDbUrl && !trimmedDbUrl) {
    delete updated.databaseUrl;
  } else if (trimmedDbUrl) {
    updated.databaseUrl = trimmedDbUrl;
  }
  saveConfig(updated);

  if (trimmedDbUrl) {
    db.updateDatabaseUrl(trimmedDbUrl);
    if (bootDatabaseUrl && trimmedDbUrl !== bootDatabaseUrl) {
      requestRestart('the database connection setting was updated');
    }
  } else if (hasExplicitDbUrl && !trimmedDbUrl && !bootGrant.isPlaceholderDatabaseUrl(current.databaseUrl)) {
    delete process.env.FDW_DATABASE_URL_OVERRIDE;
    const grantUrl = agentClient.grant && agentClient.grant.databaseUrl
      ? agentClient.grant.databaseUrl
      : null;
    let fallbackUrl = grantUrl;
    if (!fallbackUrl) {
      bootGrant.applyCachedGrantEnvAtBoot(DATA_DIR, { databaseUrlPinned: false });
      fallbackUrl = process.env.FDW_DATABASE_URL_OVERRIDE || db.DEFAULT_DATABASE_URL || process.env.DATABASE_URL;
    }
    if (fallbackUrl) db.updateDatabaseUrl(fallbackUrl);
    if (bootDatabaseUrl && fallbackUrl && fallbackUrl !== bootDatabaseUrl) {
      requestRestart('the manual database override was cleared');
    }
  }
  res.json({ success: true, config: updated, agent: agentClient.getStatus() });
});

app.post('/api/db/test', async (req, res) => {
  try {
    const { databaseUrl } = req.body || {};
    const result = await db.testConnection(databaseUrl);
    res.json(result);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/logs', (req, res) => {
  res.json(logBuffer);
});

// On startup: check for unpushed staging files and start background scheduler
// DESKTOP_NO_AUTOSTART=1 keeps verification probes side-effect free: no staging
// flush, no scheduler, no queue polling - the API stays fully testable.
if (process.env.DESKTOP_NO_AUTOSTART !== '1') {
  try {
    const { cleanupDownloadDir } = require(path.join(
      fs.existsSync(path.join(__dirname, '..', '..', 'src', 'scraper', 'offer-details.js'))
        ? path.join(__dirname, '..', '..', 'src')
        : (fs.existsSync(path.join(__dirname, '..', 'src', 'scraper', 'offer-details.js'))
            ? path.join(__dirname, '..', 'src')
            : path.join(process.cwd(), 'src')),
      'scraper',
      'offer-details'
    ));
    cleanupDownloadDir();
  } catch (_) {}
  stagingManager.flushPendingStagedData((m) => addLog('Staging', 'info', m)).catch(() => {});
  agentClient.restore().then((restored) => {
    if (restored.restored) {
      addLog('Agent', 'success', `Agent session restored (${restored.state}) as ${restored.user?.email || 'user'}.`);
      db.testConnection().then((dbRes) => {
        if (dbRes && dbRes.ok) {
          lastQueuePollError = null;
          checkRemotePendingJobs();
          cronManager.notifyReady();
        }
      }).catch(() => {});
    } else if (restored.expired) {
      const cleared = authService.clearLocalAgentSession();
      if (cleared) broadcastSSE('auth_change', { authenticated: false, user: null });
      addLog('Agent', 'warn', 'Saved web console session expired; please sign in again.');
    }
  }).catch(() => {});
  cronManager.start();
  recallWorker.startOtpRelayPolling();

  // Background self-update: boot check + interval checks download and
  // install new releases automatically when no scrape is running.
  // Disable with DESKTOP_AUTO_UPDATE=0 or "autoUpdate": false in config.
  autoUpdater.start();
} else {
  addLog('System', 'info', 'Autostart disabled via DESKTOP_NO_AUTOSTART=1 (verification mode).');
}

const PORT = process.env.DESKTOP_PORT || getConfig().port || 48291;
server.listen(PORT, '127.0.0.1', () => {
  addLog('System', 'info', `Desktop Worker Engine running at http://127.0.0.1:${PORT}`);
  console.log(`[DESKTOP WORKER] GUI server running at http://127.0.0.1:${PORT}`);
});

module.exports = { app, server };
