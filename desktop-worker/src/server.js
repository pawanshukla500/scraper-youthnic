'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');

// 1. Resolve worker-config.json robustly before loading any modules
function findConfig() {
  const candidates = [
    path.resolve(__dirname, '..', 'worker-config.json'),
    path.resolve(__dirname, '..', '..', 'worker-config.json'),
    path.resolve(process.cwd(), 'worker-config.json'),
    path.resolve(__dirname, 'worker-config.json')
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) {
      try {
        return { path: c, data: JSON.parse(fs.readFileSync(c, 'utf8')) };
      } catch (_) {}
    }
  }
  return { path: candidates[0], data: { version: '1.0.0', port: 48291 } };
}

const resolvedConfig = findConfig();
const initialConfig = resolvedConfig.data;
let configPath = resolvedConfig.path;

// 2. Populate environment variables before requiring any scraper modules
if (!process.env.DATABASE_URL) {
  process.env.DATABASE_URL = initialConfig.databaseUrl || 'postgresql://pawanshukla:Xchange4SQL%24@200.141.1.119:5433/scapingtoo';
}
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
const browserService = require('./scraper/browser-service');
const offerWorker = require('./scraper/offer-worker');
const priceWorker = require('./scraper/price-worker');
const recallWorker = require('./scraper/recall-worker');
const cronManager = require('./scheduler/cron-manager');
const githubUpdater = require('./updater/github-updater');
const authService = require('./auth/auth-service');
const stagingManager = require('./staging/staging-manager');

const app = express();
const server = http.createServer(app);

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
  addLog('Offers', 'error', `Offer Scrape Failed: ${err.message}`);
  broadcastSSE('offer_error', { message: err.message });
});

priceWorker.on('log', (e) => addLog('Prices', e.level, e.message));
priceWorker.on('progress', (p) => broadcastSSE('price_progress', p));
priceWorker.on('complete', (c) => {
  addLog('Prices', 'success', `Price Scrape Completed: ${c.totalListings} listings (OK: ${c.okCount}, Fail: ${c.failCount}).`);
  broadcastSSE('price_complete', c);
});
priceWorker.on('error', (err) => {
  addLog('Prices', 'error', `Price Scrape Failed: ${err.message}`);
  broadcastSSE('price_error', { message: err.message });
});

// Recall Worker Events
recallWorker.on('log', (e) => addLog('Recall', e.level, e.message));
recallWorker.on('progress', (p) => broadcastSSE('recall_progress', p));
recallWorker.on('complete', (c) => {
  addLog('Recall', 'success', `FBF Recall Scrape Completed: ${c.processed} processed, ${c.appendedRows} appended.`);
  broadcastSSE('recall_complete', c);
});
recallWorker.on('error', (err) => {
  addLog('Recall', 'error', `FBF Recall Scrape Failed: ${err.message}`);
  broadcastSSE('recall_error', { message: err.message });
});

cronManager.on('log', (e) => addLog('Scheduler', e.level, e.message));

// Remote Web Dashboard Job Queue Poller with Atomic SKIP LOCKED claim
async function checkRemotePendingJobs() {
  try {
    // 1. Pending/Queued Offer Scrapes (Atomic claim via FOR UPDATE SKIP LOCKED)
    if (!offerWorker.isRunning) {
      const claimOffer = await db.query(`
        UPDATE scrape_jobs
        SET status = 'running', started_at = now()
        WHERE id = (
          SELECT id FROM scrape_jobs
          WHERE status IN ('queued', 'pending')
          ORDER BY id ASC
          LIMIT 1
          FOR UPDATE SKIP LOCKED
        )
        RETURNING id, triggered_by
      `);
      if (claimOffer.rows.length > 0) {
        const job = claimOffer.rows[0];
        addLog('Queue', 'info', `[INSTANT TRIGGER] Claimed queued Offer Scrape Job #${job.id}. Starting desktop scrape...`);
        offerWorker.run({ skipToday: false, existingJobId: job.id }).catch(err => {
          addLog('Offers', 'error', `Remote offer job failed: ${err.message}`);
        });
      }
    }

    // 2. Pending/Queued Price Scrapes (Atomic claim via FOR UPDATE SKIP LOCKED)
    if (!priceWorker.isRunning) {
      const claimPrice = await db.query(`
        UPDATE price_scrape_jobs
        SET status = 'running', started_at = now()
        WHERE id = (
          SELECT id FROM price_scrape_jobs
          WHERE status IN ('queued', 'pending')
          ORDER BY id ASC
          LIMIT 1
          FOR UPDATE SKIP LOCKED
        )
        RETURNING id, triggered_by
      `);
      if (claimPrice.rows.length > 0) {
        const job = claimPrice.rows[0];
        addLog('Queue', 'info', `[INSTANT TRIGGER] Claimed queued Price Scrape Job #${job.id}. Starting desktop scrape...`);
        priceWorker.run({ forceAll: false, existingJobId: job.id }).catch(err => {
          addLog('Prices', 'error', `Remote price job failed: ${err.message}`);
        });
      }
    }

    // 3. Pending/Queued Recall Scrapes (Atomic claim via FOR UPDATE SKIP LOCKED)
    if (!recallWorker.isRunning) {
      const claimRecall = await db.query(`
        UPDATE recall_scrape_jobs
        SET status = 'running', started_at = now()
        WHERE id = (
          SELECT id FROM recall_scrape_jobs
          WHERE status IN ('queued', 'pending')
          ORDER BY id ASC
          LIMIT 1
          FOR UPDATE SKIP LOCKED
        )
        RETURNING id, triggered_by
      `);
      if (claimRecall.rows.length > 0) {
        const job = claimRecall.rows[0];
        addLog('Queue', 'info', `[INSTANT TRIGGER] Claimed queued FBF Recall Job #${job.id}. Starting desktop scrape...`);
        recallWorker.run({ existingJobId: job.id, triggeredBy: job.triggered_by || 'web-dashboard' }).catch(err => {
          addLog('Recall', 'error', `Remote recall job failed: ${err.message}`);
        });
      }
    }
  } catch (err) {
    // DB might be temporarily reconnecting
  }
}

// Start PostgreSQL LISTEN on channel "job_queue_events" (<50ms instant trigger)
db.startQueueListener(
  (event) => {
    addLog('Queue', 'info', `[NOTIFY] Instant event on table "${event.table}" for Job #${event.id} (Status: ${event.status})`);
    checkRemotePendingJobs();
  },
  (level, msg) => addLog('Queue', level, msg)
);

// Fallback interval (runs every 15 seconds as a safety net against network blips)
setInterval(checkRemotePendingJobs, 15000);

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
    addLog('Auth', 'success', `User authenticated: ${result.user.name} (${result.user.email}) [${result.user.role}]`);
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

app.post('/api/auth/logout', (req, res) => {
  authService.logout();
  addLog('Auth', 'info', 'User logged out from Desktop Worker.');
  broadcastSSE('auth_change', { authenticated: false, user: null });
  res.json({ success: true });
});

// 1. Status & Health
app.get('/api/status', async (req, res) => {
  const dbTest = await db.testConnection();
  const loginState = await browserService.checkSavedLoginState();
  const cfg = getConfig();
  const currentUser = authService.getSavedUser();
  const stagingStats = stagingManager.getStagingStats();

  const memTotalMb = Math.round(os.totalmem() / (1024 * 1024));
  const memFreeMb = Math.round(os.freemem() / (1024 * 1024));
  const procMemMb = Math.round(process.memoryUsage().rss / (1024 * 1024));

  res.json({
    appName: cfg.appName || 'Flipkart Scraper Desktop Worker',
    version: cfg.version || '1.0.0',
    db: dbTest,
    sellerLogin: loginState,
    user: currentUser,
    staging: stagingStats,
    browserPath: browserService.resolveBrowserPath(),
    offerRunning: offerWorker.isRunning,
    priceRunning: priceWorker.isRunning,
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

// 2. Database Stats
app.get('/api/stats', async (req, res) => {
  const stats = await db.getDbStats();
  res.json(stats);
});

// 3. Staging Queue Status
app.get('/api/staging/status', (req, res) => {
  res.json(stagingManager.getStagingStats());
});

app.post('/api/staging/flush', requireAuth, async (req, res) => {
  const result = await stagingManager.flushPendingStagedData((m) => addLog('Staging', 'info', m));
  res.json(result);
});

// 4. Offer Scraper Controls (Guarded with requireAuth)
app.post('/api/offers/start', requireAuth, async (req, res) => {
  if (offerWorker.isRunning) {
    return res.status(400).json({ error: 'Offer scraper is already running.' });
  }
  const { skipToday = true, maxOffers = 0 } = req.body || {};
  offerWorker.run({ skipToday, maxOffers }).catch(() => {});
  res.json({ success: true, message: 'Offer scraper started.' });
});

app.post('/api/offers/stop', requireAuth, async (req, res) => {
  await offerWorker.stop();
  res.json({ success: true, message: 'Offer scraper stopped.' });
});

// 5. Price Scraper Controls (Guarded with requireAuth)
app.post('/api/prices/start', requireAuth, async (req, res) => {
  if (priceWorker.isRunning) {
    return res.status(400).json({ error: 'Price scraper is already running.' });
  }
  const { forceAll = false, limit = 0, batchSize = 60, workers = 3 } = req.body || {};
  priceWorker.run({ forceAll, limit, batchSize, workers }).catch(() => {});
  res.json({ success: true, message: 'Price scraper started.' });
});

app.post('/api/prices/stop', requireAuth, async (req, res) => {
  await priceWorker.stop();
  res.json({ success: true, message: 'Price scraper stopped.' });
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

app.post('/api/recalls/stop', requireAuth, async (req, res) => {
  await recallWorker.stop();
  res.json({ success: true, message: 'FBF Recall scraper stopped.' });
});

app.get('/api/recalls/status', (req, res) => {
  res.json({ isRunning: recallWorker.isRunning, currentJobId: recallWorker.currentJobId });
});

// 8. Scheduler API
app.get('/api/scheduler', (req, res) => {
  res.json(cronManager.getStatus());
});

app.post('/api/scheduler', requireAuth, (req, res) => {
  const { enabled, offerTime, priceTime, intervalHours, autoResume } = req.body || {};
  cronManager.updateConfig({ enabled, offerTime, priceTime, intervalHours, autoResume });
  const cfg = getConfig();
  cfg.scheduler = { ...cfg.scheduler, enabled, offerTime, priceTime, intervalHours, autoResume };
  saveConfig(cfg);
  res.json({ success: true, scheduler: cronManager.getStatus() });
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
  res.json(result);
});

app.post('/api/updater/apply', requireAuth, async (req, res) => {
  const { downloadUrl } = req.body;
  if (!downloadUrl) return res.status(400).json({ error: 'Missing downloadUrl.' });
  
  addLog('Updater', 'info', 'Downloading update package from GitHub Releases...');
  try {
    const outcome = await githubUpdater.applyUpdate(downloadUrl, (p) => {
      broadcastSSE('update_progress', p);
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
  const updated = { ...current, ...req.body };
  saveConfig(updated);
  if (req.body.databaseUrl) {
    db.updateDatabaseUrl(req.body.databaseUrl);
  }
  res.json({ success: true, config: updated });
});

app.post('/api/db/test', async (req, res) => {
  const { databaseUrl } = req.body;
  const result = await db.testConnection(databaseUrl);
  res.json(result);
});

app.get('/api/logs', (req, res) => {
  res.json(logBuffer);
});

// On startup: check for unpushed staging files and start background scheduler
stagingManager.flushPendingStagedData((m) => addLog('Staging', 'info', m)).catch(() => {});
cronManager.start();

const PORT = process.env.DESKTOP_PORT || getConfig().port || 48291;
server.listen(PORT, '127.0.0.1', () => {
  addLog('System', 'info', `Desktop Worker Engine running at http://127.0.0.1:${PORT}`);
  console.log(`[DESKTOP WORKER] GUI server running at http://127.0.0.1:${PORT}`);
});

module.exports = { app, server };
