'use strict';

const { Pool, Client } = require('pg');
const fs = require('fs');
const path = require('path');
const httpsRelay = require('./https-relay');
const { formatErrorMessage, primaryErrorCode } = require('../utils/format-error');
const { isPlaceholderDatabaseUrl } = require('../agent/boot-grant');
const { resolveConfigPath } = require('../utils/data-dir');

const DEFAULT_DATABASE_URL = 'postgresql://postgres:postgres@localhost:5432/flipkart';
const MANAGED_SSL_HOSTS = /(neon\.tech|render\.com|prisma\.io|supabase\.co|supabase\.com|aivencloud\.com|cockroachlabs\.cloud|amazonaws\.com|ondigitalocean\.com|railway\.app|rlwy\.net)/i;
const DIRECT_COOLDOWN_MS = 300_000;
const RELAY_FAST_THRESHOLD_MS = 2_000;

const sslOverrideByUrl = new Map();
let activeTransport = 'direct'; // 'direct' | 'relay'
let directUnavailableUntil = 0;
let lastDirectError = null;
let transportHook = null;
let inFlightImplicitTest = null;

function isLoopbackUrl(url) {
  try {
    const host = new URL(String(url)).hostname.replace(/^\[(.*)\]$/, '$1').toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1';
  } catch (_) {
    return /@(127\.0\.0\.1|localhost|\[?::1\]?)(:|\/|$)/i.test(String(url || ''));
  }
}

function resolveSslFlag(url) {
  const s = String(url || '');
  if (sslOverrideByUrl.has(s)) return sslOverrideByUrl.get(s);
  if (/sslmode=disable/i.test(s)) return false;
  if (/sslmode=(require|verify-ca|verify-full|no-verify|prefer)|[?&]ssl=(true|1)/i.test(s)) return true;
  try {
    const host = new URL(s).hostname;
    if (MANAGED_SSL_HOSTS.test(host)) return true;
  } catch (_) {
    if (MANAGED_SSL_HOSTS.test(s)) return true;
  }
  return false;
}

function pgSslOption(enabled) {
  return enabled ? { rejectUnauthorized: false } : undefined;
}

function sanitizeDbTarget(url) {
  try {
    const u = new URL(String(url));
    const dbName = u.pathname ? decodeURIComponent(u.pathname.replace(/^\//, '')) : '';
    const port = u.port || '5432';
    return `${u.hostname}:${port}${dbName ? `/${dbName}` : ''}`;
  } catch (_) {
    return 'configured database';
  }
}

function loadConfig() {
  const candidates = [
    resolveConfigPath(),
    path.resolve(__dirname, '..', '..', 'worker-config.json'),
    path.resolve(__dirname, '..', '..', '..', 'worker-config.json'),
    path.resolve(process.cwd(), 'worker-config.json'),
  ];
  let fileConfig = {};
  for (const c of candidates) {
    if (c && fs.existsSync(c)) {
      try {
        fileConfig = JSON.parse(fs.readFileSync(c, 'utf8'));
        break;
      } catch (_) {}
    }
  }
  // A config file without databaseUrl (the scheduler writes one) must still resolve to a real URL.
  return {
    ...fileConfig,
    // FDW_DATABASE_URL_OVERRIDE: the database granted by the server (cached grant), set by server.js at boot.
    databaseUrl: process.env.FDW_DATABASE_URL_OVERRIDE || fileConfig.databaseUrl || process.env.DATABASE_URL || DEFAULT_DATABASE_URL,
  };
}

let currentConfig = loadConfig();
let pool = null;
const targetPools = new Map(); // normalized target ('price' | 'offer' | 'amazon') -> { url, pool }

function resolveTargetDatabaseUrl(target = 'primary') {
  const t = String(target || 'primary').trim().toLowerCase();
  if (t === 'price') return (process.env.PRICE_DATABASE_URL || '').trim() || currentConfig.databaseUrl;
  if (t === 'offer') return (process.env.OFFER_DATABASE_URL || process.env.PRICE_DATABASE_URL || '').trim() || currentConfig.databaseUrl;
  if (t === 'amazon') return (process.env.AMAZON_DATABASE_URL || '').trim() || currentConfig.databaseUrl;
  return currentConfig.databaseUrl;
}

function getPoolForTarget(target = 'primary') {
  const t = String(target || 'primary').trim().toLowerCase();
  const url = resolveTargetDatabaseUrl(t);
  if (t === 'primary' || url === currentConfig.databaseUrl) {
    if (!pool) initPool();
    return { target: t, url, targetPool: pool, isPrimaryUrl: true };
  }
  const cached = targetPools.get(t);
  if (cached && cached.url === url && cached.pool) {
    return { target: t, url, targetPool: cached.pool, isPrimaryUrl: false };
  }
  if (cached && cached.pool) {
    try { cached.pool.end(); } catch (_) {}
  }
  const useSsl = resolveSslFlag(url);
  const newPool = new Pool({
    connectionString: url,
    max: 6,
    idleTimeoutMillis: 20000,
    connectionTimeoutMillis: 8000,
    ssl: pgSslOption(useSsl),
  });
  newPool.on('error', (err) => {
    console.error(`[DB ${t.toUpperCase()} POOL ERROR]`, formatErrorMessage(err));
  });
  targetPools.set(t, { url, pool: newPool });
  return { target: t, url, targetPool: newPool, isPrimaryUrl: false };
}

function registerGlobalRelay() {
  global.__fdwDbRelay = {
    isActive: (_target) => activeTransport === 'relay' && httpsRelay.canUse(),
    query: (target, text, params) => httpsRelay.query(target, text, params),
    withClient: (target, fn) => httpsRelay.withClient(target, fn, { transactional: false }),
    withTransaction: (target, fn) => httpsRelay.withTransaction(target, fn),
    ping: (target) => httpsRelay.ping(target),
  };
}
registerGlobalRelay();

function setRelay(agentClient, { onLog, onTransportSwitch } = {}) {
  httpsRelay.configure(agentClient);
  transportHook = { onLog, onTransportSwitch };
}

function closeAllListenerClients() {
  for (const client of listenerClients.values()) {
    try { client.end(); } catch (_) {}
  }
  listenerClients.clear();
}

function setTransportMode(mode, details = {}) {
  const prev = activeTransport;
  activeTransport = mode;
  if (prev !== mode) {
    if (transportHook && typeof transportHook.onLog === 'function') {
      if (mode === 'relay') {
        const srv = httpsRelay.getAgentClient()?.serverUrl || 'web console';
        transportHook.onLog('info', `Direct PostgreSQL unavailable (${details.reason || 'timeout'}) — connected via Admin HTTPS DB Relay (${srv}).`);
      } else {
        transportHook.onLog('info', `Connected directly to PostgreSQL (${sanitizeDbTarget(currentConfig.databaseUrl)}).`);
      }
    }
    if (mode === 'relay' && activeListenerHooks) {
      closeAllListenerClients();
      if (listenerReconnectTimeout) {
        clearTimeout(listenerReconnectTimeout);
        listenerReconnectTimeout = null;
      }
    } else if (mode === 'direct' && activeListenerHooks && listenerClients.size === 0) {
      startQueueListener(activeListenerHooks.onNotification, activeListenerHooks.onLog);
    }
    if (transportHook && typeof transportHook.onTransportSwitch === 'function') {
      transportHook.onTransportSwitch({ mode, ...details });
    }
  }
}

function initPool(connStr) {
  if (pool) {
    try { pool.end(); } catch (_) {}
  }
  const url = connStr || currentConfig.databaseUrl;
  // Root-app modules (src/config.js) read DATABASE_URL, so they must use the same database as this pool.
  process.env.DATABASE_URL = url;
  const useSsl = resolveSslFlag(url);
  pool = new Pool({
    connectionString: url,
    max: 8,
    idleTimeoutMillis: 20000,
    connectionTimeoutMillis: 8000,
    ssl: pgSslOption(useSsl),
  });

  pool.on('error', (err) => {
    console.error('[DB POOL ERROR]', formatErrorMessage(err));
  });
  return pool;
}

initPool();

function isConnectionFailureError(err) {
  if (!err) return false;
  const code = primaryErrorCode(err);
  if (code && ['ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN'].includes(code)) {
    return true;
  }
  const msg = formatErrorMessage(err);
  return /connection timeout|connection terminated|connect ECONNREFUSED|does not support SSL|no pg_hba\.conf|ECONNRESET|timeout expired/i.test(msg);
}

function isSslNegotiationCandidate(res, usedSsl) {
  const msg = String(res && (res.error || res.message) || '');
  const code = String(res && (res.errorCode || res.code) || '');
  if (!usedSsl) {
    return /timeout|terminated|ECONNRESET|ETIMEDOUT|SSL|TLS|pg_hba|encryption|handshake/i.test(msg)
      || ['ETIMEDOUT', 'ECONNRESET'].includes(code);
  }
  return /does not support SSL|no pg_hba\.conf|EPROTO|wrong version number/i.test(msg);
}

async function tryActivateRelay(directReason = null) {
  if (!httpsRelay.canUse()) return null;
  const ping = await httpsRelay.ping('primary');
  if (!ping || !ping.ok) return null;
  directUnavailableUntil = Date.now() + DIRECT_COOLDOWN_MS;
  setTransportMode('relay', { reason: directReason, database: ping.database, latencyMs: ping.latencyMs });
  return {
    ok: true,
    mode: 'https-relay',
    transport: 'https-relay',
    database: ping.database,
    latencyMs: ping.latencyMs,
    target: 'https-relay',
    targets: ping.targets || {},
  };
}

async function executeWithFailover(directFn, relayFn) {
  if (activeTransport === 'relay' && httpsRelay.canUse()) {
    return relayFn();
  }
  if (!pool) initPool();
  try {
    return await directFn();
  } catch (err) {
    const cleanMsg = formatErrorMessage(err);
    const code = primaryErrorCode(err);
    if (isConnectionFailureError(err)) {
      if (!isLoopbackUrl(currentConfig.databaseUrl) && !sslOverrideByUrl.has(currentConfig.databaseUrl)) {
        const directProbe = await testDirectConnection(currentConfig.databaseUrl).catch(() => null);
        if (directProbe && directProbe.ok) {
          return directFn();
        }
      }
      if (httpsRelay.canUse()) {
        const relayRes = await tryActivateRelay(cleanMsg).catch(() => null);
        if (relayRes && relayRes.ok) {
          return relayFn();
        }
      }
    }
    if (!err.message && cleanMsg) {
      const wrapped = new Error(cleanMsg);
      if (code) wrapped.code = code;
      wrapped.cause = err;
      throw wrapped;
    }
    throw err;
  }
}

async function queryTarget(target, text, params) {
  const t = String(target || 'primary').trim().toLowerCase();
  return executeWithFailover(
    async () => {
      const { targetPool } = getPoolForTarget(t);
      return Array.isArray(params) && params.length > 0 ? targetPool.query(text, params) : targetPool.query(text);
    },
    () => httpsRelay.query(t, text, params)
  );
}

async function withClientTarget(target, fn) {
  const t = String(target || 'primary').trim().toLowerCase();
  return executeWithFailover(
    async () => {
      const { targetPool } = getPoolForTarget(t);
      const client = await targetPool.connect();
      try {
        return await fn(client);
      } finally {
        client.release();
      }
    },
    () => httpsRelay.withClient(t, fn, { transactional: false })
  );
}

async function withTransactionTarget(target, fn) {
  const t = String(target || 'primary').trim().toLowerCase();
  return executeWithFailover(
    () => withClientTarget(t, async (client) => {
      await client.query('BEGIN');
      try {
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    }),
    () => httpsRelay.withTransaction(t, fn)
  );
}

function forTarget(target = 'primary') {
  const t = String(target || 'primary').trim().toLowerCase();
  return {
    target: t,
    query: (text, params) => queryTarget(t, text, params),
    withClient: (fn) => withClientTarget(t, fn),
    withTransaction: (fn) => withTransactionTarget(t, fn),
  };
}

async function query(text, params) {
  return queryTarget('primary', text, params);
}

async function withClient(fn) {
  return withClientTarget('primary', fn);
}

async function withTransaction(fn) {
  return withTransactionTarget('primary', fn);
}

function connectionHint(err, url) {
  let host = '';
  let port = '5432';
  let database = '';
  try {
    const u = new URL(url);
    host = u.hostname;
    port = u.port || port;
    database = decodeURIComponent(u.pathname.replace(/^\//, ''));
  } catch (_) {}
  const target = host ? `${host}:${port}` : 'the database server';
  const code = primaryErrorCode(err);
  switch (code) {
    case 'ECONNREFUSED':
      return `Nothing is accepting PostgreSQL connections at ${target}. Start the database (docker compose up -d postgres, or node scripts/pg-embedded-start.js) or set "databaseUrl" in desktop-worker/worker-config.json.`;
    case 'ENOTFOUND':
      return `The host "${host}" in databaseUrl could not be resolved. Check "databaseUrl" in desktop-worker/worker-config.json.`;
    case 'ETIMEDOUT':
      return `Connection to ${target} timed out. Check that the server is online and its firewall allows this computer.`;
    case '28P01':
      return 'Password authentication failed. Check the user and password in "databaseUrl".';
    case '3D000':
      return `Database "${database}" does not exist. Create it, then run npm run migrate.`;
    default: {
      const msg = formatErrorMessage(err);
      if (/connection terminated due to connection timeout|timeout expired/i.test(msg)) {
        return `Connection to ${target} timed out. Check firewall/SSL access on port ${port} or ensure the web server has the latest release deployed for HTTPS DB Relay.`;
      }
      return null;
    }
  }
}

async function runSingleConnectionTest(url, useSsl, timeoutMs = 8000) {
  const tempPool = new Pool({
    connectionString: url,
    connectionTimeoutMillis: timeoutMs,
    ssl: pgSslOption(useSsl),
  });

  const start = Date.now();
  try {
    const res = await tempPool.query('SELECT current_database(), now()');
    const latencyMs = Date.now() - start;
    const dbName = res.rows[0].current_database;
    await tempPool.end();
    return { ok: true, database: dbName, latencyMs, ssl: useSsl, target: sanitizeDbTarget(url) };
  } catch (err) {
    try { await tempPool.end(); } catch (_) {}
    const hint = connectionHint(err, url);
    return {
      ok: false,
      error: formatErrorMessage(err),
      errorCode: primaryErrorCode(err),
      target: sanitizeDbTarget(url),
      ...(hint ? { hint } : {}),
    };
  }
}

async function testDirectConnection(url, { timeoutMs = 8000 } = {}) {
  const initialSsl = resolveSslFlag(url);
  const res = await runSingleConnectionTest(url, initialSsl, timeoutMs);
  if (res.ok) return { ...res, mode: 'direct', transport: 'direct' };

  const canRetrySsl =
    !isLoopbackUrl(url) &&
    !/sslmode=disable/i.test(String(url)) &&
    !sslOverrideByUrl.has(url) &&
    isSslNegotiationCandidate(res, initialSsl);

  if (canRetrySsl) {
    const altSsl = !initialSsl;
    const altRes = await runSingleConnectionTest(url, altSsl, timeoutMs);
    if (altRes.ok) {
      sslOverrideByUrl.set(url, altSsl);
      if (url === currentConfig.databaseUrl) {
        initPool(url);
        if (activeListenerHooks) {
          startQueueListener(activeListenerHooks.onNotification, activeListenerHooks.onLog);
        }
      }
      return { ...altRes, mode: 'direct', transport: 'direct', negotiatedSsl: true };
    }
  }
  return { ...res, mode: 'direct', transport: 'direct' };
}

async function runImplicitTestConnection() {
  if (activeTransport === 'relay' && Date.now() < directUnavailableUntil && httpsRelay.canUse()) {
    try {
      const ping = await httpsRelay.ping('primary');
      if (ping && ping.ok) {
        return {
          ok: true,
          mode: 'https-relay',
          transport: 'https-relay',
          database: ping.database,
          latencyMs: ping.latencyMs,
          target: 'https-relay',
          targets: ping.targets || {},
        };
      }
    } catch (err) {
      if (err && (err.status === 401 || err.status === 403)) {
        setTransportMode('direct', { reason: 'signed-out' });
      }
    }
  }

  const relayReady = httpsRelay.canUse();
  const isDefaultPlaceholder = isPlaceholderDatabaseUrl(currentConfig.databaseUrl);
  const directTimeoutMs = relayReady ? (isDefaultPlaceholder ? 2000 : 6000) : 12000;
  const directPromise = testDirectConnection(currentConfig.databaseUrl, { timeoutMs: directTimeoutMs });

  // When direct probe finishes later in the background, update transport/cooldown state cleanly.
  directPromise.then((res) => {
    if (res && res.ok) {
      directUnavailableUntil = 0;
      lastDirectError = null;
      setTransportMode('direct', { database: res.database });
    } else if (res) {
      lastDirectError = res.error;
      if (relayReady) directUnavailableUntil = Date.now() + DIRECT_COOLDOWN_MS;
    }
  }).catch(() => {});

  let directRes = null;
  if (relayReady) {
    let thresholdTimer = null;
    const winner = await Promise.race([
      directPromise.then((r) => ({ kind: 'direct', res: r })),
      new Promise((resolve) => {
        thresholdTimer = setTimeout(() => resolve({ kind: 'timeout' }), RELAY_FAST_THRESHOLD_MS);
        if (typeof thresholdTimer.unref === 'function') thresholdTimer.unref();
      }),
    ]);
    if (thresholdTimer) clearTimeout(thresholdTimer);
    if (winner.kind === 'direct' && winner.res && winner.res.ok) {
      return winner.res;
    }
    directRes = winner.kind === 'direct' ? winner.res : {
      ok: false,
      error: `Direct PostgreSQL did not respond within ${RELAY_FAST_THRESHOLD_MS}ms`,
      target: sanitizeDbTarget(currentConfig.databaseUrl),
      mode: 'direct',
      transport: 'direct',
    };
  } else {
    directRes = await directPromise;
    if (directRes.ok) return directRes;
  }

  lastDirectError = directRes.error;
  if (httpsRelay.canUse()) {
    try {
      const relayRes = await tryActivateRelay(directRes.error);
      if (relayRes && relayRes.ok) return relayRes;
    } catch (relayErr) {
      const rMsg = formatErrorMessage(relayErr);
      if (!httpsRelay.isSupported()) {
        directRes.hint = `${directRes.hint ? directRes.hint + ' ' : ''}Web server responded HTTP 404 on /api/desktop/db/ping — update the server deployment to enable HTTPS DB Relay.`;
      } else {
        directRes.relayError = rMsg;
      }
    }
  }
  return directRes;
}

async function testConnection(customUrl) {
  if (customUrl) {
    return testDirectConnection(customUrl, { timeoutMs: 8000 });
  }
  if (!inFlightImplicitTest) {
    inFlightImplicitTest = runImplicitTestConnection().finally(() => {
      inFlightImplicitTest = null;
    });
  }
  return inFlightImplicitTest;
}

const SCHEMA_SQL = `
-- Offers Scraper Tables
CREATE TABLE IF NOT EXISTS seller_sessions (
  id                SERIAL PRIMARY KEY,
  seller_email      TEXT NOT NULL UNIQUE,
  cookies_json      JSONB NOT NULL DEFAULT '[]'::jsonb,
  local_storage     JSONB NOT NULL DEFAULT '{}'::jsonb,
  is_logged_in      BOOLEAN NOT NULL DEFAULT FALSE,
  last_login_at     TIMESTAMPTZ,
  last_validated_at TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS scrape_jobs (
  id              SERIAL PRIMARY KEY,
  status          TEXT NOT NULL,
  started_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at     TIMESTAMPTZ,
  scrape_date     DATE NOT NULL DEFAULT (CURRENT_DATE),
  total_offers    INT,
  processed       INT DEFAULT 0,
  failed_offers   JSONB DEFAULT '[]'::jsonb,
  error_message   TEXT,
  triggered_by    TEXT,
  offer_queue     JSONB NOT NULL DEFAULT '[]'::jsonb
);

CREATE TABLE IF NOT EXISTS offers (
  offer_id          TEXT PRIMARY KEY,
  title             TEXT,
  offer_type        TEXT,
  status            TEXT,
  discount_text     TEXT,
  discount_pct      NUMERIC(8,2),
  start_date        TIMESTAMPTZ,
  end_date          TIMESTAMPTZ,
  last_scraped_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_job_id       INT REFERENCES scrape_jobs(id),
  raw_meta          JSONB
);
CREATE INDEX IF NOT EXISTS idx_offers_status ON offers(status);
CREATE INDEX IF NOT EXISTS idx_offers_type ON offers(offer_type);
CREATE INDEX IF NOT EXISTS idx_offers_last_scraped ON offers(last_scraped_at DESC);

CREATE TABLE IF NOT EXISTS offer_listings (
  id                BIGSERIAL PRIMARY KEY,
  offer_id          TEXT NOT NULL REFERENCES offers(offer_id) ON DELETE CASCADE,
  scrape_date       DATE NOT NULL,
  downloaded_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  job_id            INT REFERENCES scrape_jobs(id),
  listing_id        TEXT,
  fsn               TEXT,
  sku               TEXT,
  mrp               NUMERIC(12,2),
  selling_price     NUMERIC(12,2),
  benchmark_price   NUMERIC(12,2),
  raw_row           JSONB,
  UNIQUE (offer_id, listing_id, scrape_date)
);
CREATE INDEX IF NOT EXISTS idx_offer_listings_lid ON offer_listings(listing_id);
CREATE INDEX IF NOT EXISTS idx_offer_listings_fsn ON offer_listings(fsn);
CREATE INDEX IF NOT EXISTS idx_offer_listings_date ON offer_listings(scrape_date DESC);

CREATE TABLE IF NOT EXISTS sku_eligibility_daily (
  id                BIGSERIAL PRIMARY KEY,
  scrape_date       DATE NOT NULL,
  offer_id          TEXT NOT NULL,
  listing_id        TEXT NOT NULL,
  fsn               TEXT,
  sku               TEXT,
  offer_title       TEXT,
  offer_status      TEXT,
  offer_type        TEXT,
  discount_text     TEXT,
  offer_start       TIMESTAMPTZ,
  offer_end         TIMESTAMPTZ,
  mrp               NUMERIC(12,2),
  selling_price     NUMERIC(12,2),
  benchmark_price   NUMERIC(12,2),
  downloaded_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (scrape_date, offer_id, sku, listing_id)
);
CREATE INDEX IF NOT EXISTS idx_sku_eligibility_date ON sku_eligibility_daily(scrape_date DESC);
CREATE INDEX IF NOT EXISTS idx_sku_eligibility_sku ON sku_eligibility_daily(sku);

CREATE TABLE IF NOT EXISTS listing_first_seen (
  offer_id       TEXT NOT NULL REFERENCES offers(offer_id) ON DELETE CASCADE,
  listing_id     TEXT NOT NULL,
  fsn            TEXT,
  sku            TEXT,
  first_seen_on  DATE NOT NULL DEFAULT CURRENT_DATE,
  first_job_id   INT REFERENCES scrape_jobs(id),
  PRIMARY KEY (offer_id, listing_id)
);

-- Price Scraper Tables
CREATE TABLE IF NOT EXISTS unique_listings (
  listing_id     TEXT PRIMARY KEY,
  fsn            TEXT NOT NULL,
  sku            TEXT,
  first_seen_on  DATE NOT NULL DEFAULT CURRENT_DATE,
  last_seen_on   DATE NOT NULL DEFAULT CURRENT_DATE,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_unique_listings_fsn ON unique_listings(fsn);
CREATE INDEX IF NOT EXISTS idx_unique_listings_last_seen ON unique_listings(last_seen_on DESC);

CREATE TABLE IF NOT EXISTS listing_selling_prices (
  id              BIGSERIAL PRIMARY KEY,
  listing_id      TEXT NOT NULL REFERENCES unique_listings(listing_id) ON DELETE CASCADE,
  price_date      DATE NOT NULL,
  selling_price   NUMERIC(12,2),
  status          TEXT NOT NULL DEFAULT 'ok',
  error_message   TEXT,
  scraped_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  job_id          INT,
  attempt_count   INT NOT NULL DEFAULT 0,
  UNIQUE (listing_id, price_date)
);
CREATE INDEX IF NOT EXISTS idx_listing_prices_date ON listing_selling_prices(price_date DESC);
CREATE INDEX IF NOT EXISTS idx_listing_prices_listing ON listing_selling_prices(listing_id);

CREATE TABLE IF NOT EXISTS price_scrape_jobs (
  id              SERIAL PRIMARY KEY,
  status          TEXT NOT NULL CHECK (
    status IN ('queued','running','awaiting_otp','success','partial','failed','cancelled')
  ),
  started_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at     TIMESTAMPTZ,
  scrape_date     DATE NOT NULL DEFAULT (CURRENT_DATE),
  total           INT DEFAULT 0,
  processed       INT DEFAULT 0,
  ok_count        INT DEFAULT 0,
  fail_count      INT DEFAULT 0,
  error_message   TEXT,
  triggered_by    TEXT
);

CREATE TABLE IF NOT EXISTS price_scrape_job_logs (
  id         BIGSERIAL PRIMARY KEY,
  job_id     INT NOT NULL REFERENCES price_scrape_jobs(id) ON DELETE CASCADE,
  level      TEXT NOT NULL DEFAULT 'info',
  message    TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_price_job_logs_job ON price_scrape_job_logs(job_id, id);
`;

let schemaChecked = false;
const QUEUE_JOB_TABLES = [
  'scrape_jobs',
  'price_scrape_jobs',
  'recall_scrape_jobs',
  'active_listing_jobs',
  'amazon_asin_scrape_jobs',
  'myntra_scrape_jobs',
  'review_scrape_jobs',
];
const OPTIONS_JOB_TABLES = new Set([
  'scrape_jobs',
  'price_scrape_jobs',
  'recall_scrape_jobs',
  'review_scrape_jobs',
]);

async function ensureRootModuleSchemas() {
  const candidates = [
    path.resolve(__dirname, '..', '..', '..', 'src'),
    path.resolve(__dirname, '..', '..', 'src'),
    path.resolve(process.cwd(), 'src'),
  ];
  const rootSrc = candidates.find((c) => fs.existsSync(path.join(c, 'db', 'offerDb.js')));
  if (!rootSrc) return;
  for (const mod of ['offerDb', 'priceDb', 'amazonAsinDb', 'myntraDb', 'reviewsDb']) {
    try {
      const m = require(path.join(rootSrc, 'db', `${mod}.js`));
      if (m && typeof m.ensureSchema === 'function') {
        await m.ensureSchema();
      }
    } catch (_) {}
  }
}

async function ensureTargetQueueTriggers(target, tables) {
  const exec = forTarget(target);
  try {
    await exec.query(`
      CREATE OR REPLACE FUNCTION notify_job_queue_event()
      RETURNS trigger AS $$
      BEGIN
        IF NEW.status IN ('queued', 'pending', 'cancelled')
           AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM NEW.status) THEN
          PERFORM pg_notify('job_queue_events', json_build_object('table', TG_TABLE_NAME, 'id', NEW.id, 'status', NEW.status)::text);
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
    `);
    for (const table of tables) {
      await exec.query(`
        DO $$
        BEGIN
          IF to_regclass('public.${table}') IS NOT NULL THEN
            ALTER TABLE ${table}
              ADD COLUMN IF NOT EXISTS claimed_by_device TEXT,
              ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;
            ${OPTIONS_JOB_TABLES.has(table) ? `ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS options JSONB NOT NULL DEFAULT '{}'::jsonb;` : ''}
            DROP TRIGGER IF EXISTS trg_notify_${table} ON ${table};
            CREATE TRIGGER trg_notify_${table}
            AFTER INSERT OR UPDATE OF status ON ${table}
            FOR EACH ROW EXECUTE FUNCTION notify_job_queue_event();
          END IF;
        END $$;
      `).catch(() => {});
    }
  } catch (_) {}
}

async function ensureSchema() {
  if (schemaChecked) return;
  await query(SCHEMA_SQL);
  await ensureRootModuleSchemas();
  try {
    await queryTarget('price', `ALTER TABLE listing_selling_prices ADD COLUMN IF NOT EXISTS attempt_count INT NOT NULL DEFAULT 0;`);
  } catch (_) {}
  await ensureTargetQueueTriggers('primary', QUEUE_JOB_TABLES);
  if (resolveTargetDatabaseUrl('price') !== resolveTargetDatabaseUrl('primary')) {
    await ensureTargetQueueTriggers('price', ['price_scrape_jobs']);
  }
  if (resolveTargetDatabaseUrl('offer') !== resolveTargetDatabaseUrl('primary')
      && resolveTargetDatabaseUrl('offer') !== resolveTargetDatabaseUrl('price')) {
    await ensureTargetQueueTriggers('offer', ['active_listing_jobs']);
  } else if (resolveTargetDatabaseUrl('offer') === resolveTargetDatabaseUrl('price')
      && resolveTargetDatabaseUrl('offer') !== resolveTargetDatabaseUrl('primary')) {
    await ensureTargetQueueTriggers('offer', ['active_listing_jobs']);
  }
  schemaChecked = true;
}

const listenerClients = new Map();
let listenerReconnectTimeout = null;
let activeListenerHooks = null;

function isQueueListenerConnected() {
  return listenerClients.size > 0;
}

const QUEUE_SPECS = [
  {
    key: 'offers',
    target: 'primary',
    table: 'scrape_jobs',
    label: 'Flipkart Offers',
    sql: `SELECT id, status, COALESCE(processed, 0) AS processed, COALESCE(total_offers, 0) AS total,
                 0 AS ok_count, 0 AS fail_count, triggered_by, claimed_by_device, claimed_at,
                 started_at, finished_at, error_message
          FROM scrape_jobs ORDER BY id DESC LIMIT $1`,
  },
  {
    key: 'prices',
    target: 'price',
    table: 'price_scrape_jobs',
    label: 'Selling Prices',
    sql: `SELECT id, status, COALESCE(processed, 0) AS processed, COALESCE(total, 0) AS total,
                 COALESCE(ok_count, 0) AS ok_count, COALESCE(fail_count, 0) AS fail_count,
                 triggered_by, claimed_by_device, claimed_at, started_at, finished_at, error_message
          FROM price_scrape_jobs ORDER BY id DESC LIMIT $1`,
  },
  {
    key: 'recall',
    target: 'primary',
    table: 'recall_scrape_jobs',
    label: 'FBF Recalls',
    sql: `SELECT id, status, COALESCE(processed, 0) AS processed, COALESCE(total_recalls, 0) AS total,
                 COALESCE(appended_rows, 0) AS ok_count, COALESCE(skipped, 0) AS fail_count,
                 triggered_by, claimed_by_device, claimed_at, started_at, finished_at, error_message
          FROM recall_scrape_jobs ORDER BY id DESC LIMIT $1`,
  },
  {
    key: 'activeListings',
    target: 'offer',
    table: 'active_listing_jobs',
    label: 'Active Listings',
    sql: `SELECT id, status, COALESCE(updated_listings, 0) AS processed, COALESCE(total_listings, 0) AS total,
                 COALESCE(new_listings, 0) AS ok_count, 0 AS fail_count,
                 triggered_by, claimed_by_device, claimed_at, started_at, finished_at, error_message
          FROM active_listing_jobs ORDER BY id DESC LIMIT $1`,
  },
  {
    key: 'amazon',
    target: 'primary',
    table: 'amazon_asin_scrape_jobs',
    label: 'Amazon ASINs',
    sql: `SELECT id, status, COALESCE(processed, 0) AS processed, COALESCE(total, 0) AS total,
                 COALESCE(ok_count, 0) AS ok_count, COALESCE(fail_count, 0) AS fail_count,
                 triggered_by, claimed_by_device, claimed_at, COALESCE(started_at, created_at) AS started_at,
                 finished_at, error_message
          FROM amazon_asin_scrape_jobs ORDER BY id DESC LIMIT $1`,
  },
  {
    key: 'myntra',
    target: 'primary',
    table: 'myntra_scrape_jobs',
    label: 'Myntra Catalog',
    sql: `SELECT id, status, COALESCE(processed, 0) AS processed, COALESCE(total, 0) AS total,
                 COALESCE(ok_count, 0) AS ok_count, COALESCE(fail_count, 0) AS fail_count,
                 triggered_by, claimed_by_device, claimed_at, started_at, finished_at, error_message
          FROM myntra_scrape_jobs ORDER BY id DESC LIMIT $1`,
  },
  {
    key: 'reviews',
    target: 'primary',
    table: 'review_scrape_jobs',
    label: 'Product Reviews',
    sql: `SELECT id, status, COALESCE(processed, 0) AS processed, COALESCE(total, 0) AS total,
                 COALESCE(ok_count, 0) AS ok_count, COALESCE(fail_count, 0) AS fail_count,
                 triggered_by, claimed_by_device, claimed_at, started_at, finished_at, error_message
          FROM review_scrape_jobs ORDER BY id DESC LIMIT $1`,
  },
];

async function getQueueJobsSnapshot({ limitPerTable = 8, currentDeviceId = null } = {}) {
  const jobs = [];
  await Promise.all(QUEUE_SPECS.map(async (spec) => {
    try {
      const res = await queryTarget(spec.target || 'primary', spec.sql, [limitPerTable]);
      for (const r of res.rows) {
        jobs.push({
          key: spec.key,
          table: spec.table,
          label: spec.label,
          id: Number(r.id),
          status: r.status,
          processed: Number(r.processed || 0),
          total: Number(r.total || 0),
          okCount: Number(r.ok_count || 0),
          failCount: Number(r.fail_count || 0),
          triggeredBy: r.triggered_by || 'manual',
          claimedByDevice: r.claimed_by_device || null,
          thisDevice: Boolean(currentDeviceId && r.claimed_by_device && r.claimed_by_device === currentDeviceId),
          claimedAt: r.claimed_at || null,
          startedAt: r.started_at || null,
          finishedAt: r.finished_at || null,
          errorMessage: r.error_message || null,
          waitingOtp: r.status === 'awaiting_otp',
        });
      }
    } catch (err) {
      if (err && err.code === '42P01') return;
      console.warn(`[QUEUE SNAPSHOT] Skipped ${spec.table}:`, formatErrorMessage(err));
    }
  }));
  const rank = (s) => (s === 'awaiting_otp' ? 0 : s === 'running' ? 1 : (s === 'queued' || s === 'pending') ? 2 : 3);
  jobs.sort((a, b) => {
    const ra = rank(a.status);
    const rb = rank(b.status);
    if (ra !== rb) return ra - rb;
    const ta = a.startedAt ? new Date(a.startedAt).getTime() : 0;
    const tb = b.startedAt ? new Date(b.startedAt).getTime() : 0;
    return tb - ta || b.id - a.id;
  });
  const today = new Date().toISOString().slice(0, 10);
  const toUtcDate = (v) => {
    if (!v) return '';
    const d = v instanceof Date ? v : new Date(v);
    return Number.isNaN(d.getTime()) ? String(v).slice(0, 10) : d.toISOString().slice(0, 10);
  };
  const completedStatuses = new Set(['success', 'completed', 'partial']);
  const summary = {
    queued: jobs.filter((j) => j.status === 'queued' || j.status === 'pending').length,
    running: jobs.filter((j) => j.status === 'running').length,
    awaitingOtp: jobs.filter((j) => j.status === 'awaiting_otp').length,
    completedToday: jobs.filter((j) => completedStatuses.has(j.status) && toUtcDate(j.finishedAt || j.startedAt) === today).length,
    failedToday: jobs.filter((j) => j.status === 'failed' && toUtcDate(j.finishedAt || j.startedAt) === today).length,
    listenerConnected: isQueueListenerConnected(),
  };
  return { jobs: jobs.slice(0, 40), summary };
}

let listenerLastLogKey = null;

function logListenerOnce(onLog, key, level, msg) {
  if (!onLog || listenerLastLogKey === key) return;
  listenerLastLogKey = key;
  onLog(level, msg);
}

function getDistinctListenerTargets() {
  const seen = new Set();
  const list = [];
  for (const target of ['primary', 'price', 'offer']) {
    const url = resolveTargetDatabaseUrl(target);
    if (!url || isPlaceholderDatabaseUrl(url) || seen.has(url)) continue;
    seen.add(url);
    list.push({ target, url });
  }
  return list;
}

function scheduleListenerReconnect(delayMs) {
  if (listenerReconnectTimeout || !activeListenerHooks) return;
  listenerReconnectTimeout = setTimeout(() => {
    listenerReconnectTimeout = null;
    if (activeListenerHooks) {
      startQueueListener(activeListenerHooks.onNotification, activeListenerHooks.onLog);
    }
  }, delayMs);
  if (typeof listenerReconnectTimeout.unref === 'function') listenerReconnectTimeout.unref();
}

function startQueueListener(onNotification, onLog) {
  activeListenerHooks = { onNotification, onLog };
  closeAllListenerClients();
  if (listenerReconnectTimeout) {
    clearTimeout(listenerReconnectTimeout);
    listenerReconnectTimeout = null;
  }

  const relayInCooldown = directUnavailableUntil > Date.now() && httpsRelay.canUse();
  if (activeTransport === 'relay' || relayInCooldown) {
    logListenerOnce(onLog, 'relay-polling', 'info', 'Queue synced via Admin HTTPS DB Relay (15s polling; direct LISTEN bypassed).');
    scheduleListenerReconnect(60000);
    return;
  }

  const targets = getDistinctListenerTargets();
  for (const { target, url } of targets) {
    const useSsl = resolveSslFlag(url);
    const client = new Client({
      connectionString: url,
      ssl: pgSslOption(useSsl),
      connectionTimeoutMillis: 15000,
    });

    client.connect().then(async () => {
      if (activeTransport === 'relay' || (directUnavailableUntil > Date.now() && httpsRelay.canUse())) {
        try { await client.end(); } catch (_) {}
        return;
      }
      listenerClients.set(url, client);
      await client.query('LISTEN job_queue_events');
      logListenerOnce(
        onLog,
        `listen-active:${target}`,
        'info',
        target === 'primary'
          ? 'PostgreSQL LISTEN active on channel "job_queue_events" (instant <50ms dispatch)'
          : `PostgreSQL LISTEN active on ${target} database (${sanitizeDbTarget(url)})`
      );

      client.on('notification', (msg) => {
        try {
          const payload = msg.payload ? JSON.parse(msg.payload) : {};
          if (onNotification) onNotification(payload);
        } catch (_) {
          if (onNotification) onNotification({ raw: msg.payload });
        }
      });
    }).catch((err) => {
      const msg = formatErrorMessage(err);
      const useLongBackoff = httpsRelay.canUse();
      const waitMs = target === 'primary' ? (useLongBackoff ? DIRECT_COOLDOWN_MS : 8000) : 30000;
      if (useLongBackoff) {
        logListenerOnce(onLog, `listen-err:${target}:${msg}`, 'info', `Direct PostgreSQL LISTEN unavailable on ${target} (${msg}) — queue synced via Admin HTTPS DB Relay polling.`);
      } else {
        logListenerOnce(onLog, `listen-err:${target}:${msg}`, 'warn', `PostgreSQL LISTEN connect error on ${target}: ${msg}. Retrying in ${Math.round(waitMs / 1000)}s...`);
      }
      if (target === 'primary') {
        scheduleListenerReconnect(waitMs);
      }
    });

    client.on('error', (err) => {
      if (onLog) onLog('warn', `PostgreSQL LISTEN (${target}) connection lost: ${formatErrorMessage(err)}. Reconnecting...`);
      try { client.end(); } catch (_) {}
      listenerClients.delete(url);
      if (target === 'primary') {
        scheduleListenerReconnect(8000);
      }
    });

    client.on('end', () => {
      listenerClients.delete(url);
      if (target === 'primary') {
        scheduleListenerReconnect(8000);
      }
    });
  }
}

async function getDbStats() {
  try {
    const today = new Date().toISOString().slice(0, 10);
    const [offersRes, listingsRes, uniqueRes, pricesRes, jobsRes, recallRes] = await Promise.all([
      queryTarget('primary', 'SELECT COUNT(*)::int AS count FROM offers').catch(() => ({ rows: [{ count: 0 }] })),
      queryTarget('primary', 'SELECT COUNT(*)::int AS count FROM offer_listings').catch(() => ({ rows: [{ count: 0 }] })),
      queryTarget('price', 'SELECT COUNT(*)::int AS count FROM unique_listings').catch(() => ({ rows: [{ count: 0 }] })),
      queryTarget('price', 'SELECT COUNT(*)::int AS count, COUNT(CASE WHEN status=\'ok\' THEN 1 END)::int AS ok_count FROM listing_selling_prices WHERE price_date = $1', [today]).catch(() => ({ rows: [{ count: 0, ok_count: 0 }] })),
      queryTarget('primary', 'SELECT id, status, total_offers, processed, started_at FROM scrape_jobs ORDER BY id DESC LIMIT 1').catch(() => ({ rows: [] })),
      queryTarget('primary', 'SELECT COUNT(*)::int AS count FROM flipkart_recall_candidates').catch(() => ({ rows: [{ count: 0 }] }))
    ]);

    return {
      totalOffers: offersRes.rows[0]?.count || 0,
      totalListings: listingsRes.rows[0]?.count || 0,
      totalOfferListings: listingsRes.rows[0]?.count || 0,
      totalUniqueListings: uniqueRes.rows[0]?.count || 0,
      todayPrices: pricesRes.rows[0]?.count || 0,
      todayPricesOk: pricesRes.rows[0]?.ok_count || 0,
      totalRecalls: recallRes.rows[0]?.count || 0,
      latestOfferJob: jobsRes.rows[0] || null
    };
  } catch (err) {
    return {
      error: formatErrorMessage(err),
      totalOffers: 0,
      totalOfferListings: 0,
      totalUniqueListings: 0,
      todayPrices: 0
    };
  }
}

function getDatabaseUrl() {
  return currentConfig.databaseUrl;
}

function getTransportState() {
  return {
    mode: activeTransport,
    target: activeTransport === 'relay' ? 'https-relay' : sanitizeDbTarget(currentConfig.databaseUrl),
    relayAvailable: httpsRelay.canUse(),
    directError: lastDirectError,
  };
}

function resetTransportState() {
  activeTransport = 'direct';
  directUnavailableUntil = 0;
  lastDirectError = null;
  httpsRelay.resetSupportCache();
}

function updateDatabaseUrl(newUrl) {
  if (!newUrl || newUrl === currentConfig.databaseUrl) return;
  currentConfig.databaseUrl = newUrl;
  schemaChecked = false;
  resetTransportState();
  initPool(newUrl);
  if (activeListenerHooks) {
    startQueueListener(activeListenerHooks.onNotification, activeListenerHooks.onLog);
  }
}

module.exports = {
  pool,
  query,
  withClient,
  withTransaction,
  queryTarget,
  withClientTarget,
  withTransactionTarget,
  forTarget,
  resolveTargetDatabaseUrl,
  testConnection,
  ensureSchema,
  getDbStats,
  getDatabaseUrl,
  updateDatabaseUrl,
  setRelay,
  getTransportState,
  resetTransportState,
  tryActivateRelay,
  startQueueListener,
  isQueueListenerConnected,
  getQueueJobsSnapshot,
  QUEUE_SPECS,
  resolveSslFlag,
  sanitizeDbTarget,
  isLoopbackUrl,
};
