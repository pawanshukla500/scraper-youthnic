'use strict';

const { Pool, Client } = require('pg');
const fs = require('fs');
const path = require('path');

const DEFAULT_DATABASE_URL = 'postgresql://postgres:postgres@localhost:5432/flipkart';

function loadConfig() {
  const candidates = [
    ...(process.env.WORKER_CONFIG_PATH ? [path.resolve(process.env.WORKER_CONFIG_PATH)] : []),
    path.resolve(__dirname, '..', '..', 'worker-config.json'),
    path.resolve(__dirname, '..', '..', '..', 'worker-config.json'),
    path.resolve(__dirname, '..', 'worker-config.json'),
    path.resolve(process.cwd(), 'worker-config.json'),
  ];
  let fileConfig = {};
  for (const c of candidates) {
    if (fs.existsSync(c)) {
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

function initPool(connStr) {
  if (pool) {
    try { pool.end(); } catch (_) {}
  }
  const url = connStr || currentConfig.databaseUrl;
  // Root-app modules (src/config.js) read DATABASE_URL, so they must use the same database as this pool.
  process.env.DATABASE_URL = url;
  const isSsl = /sslmode=require|neon\.tech/i.test(url);
  pool = new Pool({
    connectionString: url,
    max: 8,
    idleTimeoutMillis: 20000,
    connectionTimeoutMillis: 10000,
    ssl: isSsl ? { rejectUnauthorized: false } : undefined,
  });

  pool.on('error', (err) => {
    console.error('[DB POOL ERROR]', err.message);
  });
  return pool;
}

initPool();

async function query(text, params) {
  if (!pool) initPool();
  return pool.query(text, params);
}

async function withClient(fn) {
  if (!pool) initPool();
  const client = await pool.connect();
  try {
    return await fn(client);
  } finally {
    client.release();
  }
}

async function withTransaction(fn) {
  return withClient(async (client) => {
    await client.query('BEGIN');
    try {
      const res = await fn(client);
      await client.query('COMMIT');
      return res;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    }
  });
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
  switch (err && err.code) {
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
    default:
      return null;
  }
}

async function testConnection(customUrl) {
  const testConn = customUrl || currentConfig.databaseUrl;
  const isSsl = /sslmode=require|neon\.tech/i.test(testConn);
  const tempPool = new Pool({
    connectionString: testConn,
    connectionTimeoutMillis: 7000,
    ssl: isSsl ? { rejectUnauthorized: false } : undefined,
  });

  const start = Date.now();
  try {
    const res = await tempPool.query('SELECT current_database(), now()');
    const latencyMs = Date.now() - start;
    const dbName = res.rows[0].current_database;
    await tempPool.end();
    return { ok: true, database: dbName, latencyMs };
  } catch (err) {
    try { await tempPool.end(); } catch (_) {}
    const hint = connectionHint(err, testConn);
    return { ok: false, error: err.message, ...(hint ? { hint } : {}) };
  }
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

async function ensureSchema() {
  if (schemaChecked) return;
  await query(SCHEMA_SQL);
  await ensureRootModuleSchemas();
  try {
    await query(`ALTER TABLE listing_selling_prices ADD COLUMN IF NOT EXISTS attempt_count INT NOT NULL DEFAULT 0;`);
  } catch (_) {}
  try {
    await query(`
      CREATE OR REPLACE FUNCTION notify_job_queue_event()
      RETURNS trigger AS $$
      BEGIN
        IF NEW.status IN ('queued', 'pending', 'cancelled') THEN
          PERFORM pg_notify('job_queue_events', json_build_object('table', TG_TABLE_NAME, 'id', NEW.id, 'status', NEW.status)::text);
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
    `);
    for (const table of QUEUE_JOB_TABLES) {
      await query(`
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
  schemaChecked = true;
}

let listenerClient = null;
let listenerReconnectTimeout = null;
let activeListenerHooks = null;

function isQueueListenerConnected() {
  return Boolean(listenerClient);
}

const QUEUE_SPECS = [
  {
    key: 'offers',
    table: 'scrape_jobs',
    label: 'Flipkart Offers',
    sql: `SELECT id, status, COALESCE(processed, 0) AS processed, COALESCE(total_offers, 0) AS total,
                 0 AS ok_count, 0 AS fail_count, triggered_by, claimed_by_device, claimed_at,
                 started_at, finished_at, error_message
          FROM scrape_jobs ORDER BY id DESC LIMIT $1`,
  },
  {
    key: 'prices',
    table: 'price_scrape_jobs',
    label: 'Selling Prices',
    sql: `SELECT id, status, COALESCE(processed, 0) AS processed, COALESCE(total, 0) AS total,
                 COALESCE(ok_count, 0) AS ok_count, COALESCE(fail_count, 0) AS fail_count,
                 triggered_by, claimed_by_device, claimed_at, started_at, finished_at, error_message
          FROM price_scrape_jobs ORDER BY id DESC LIMIT $1`,
  },
  {
    key: 'recall',
    table: 'recall_scrape_jobs',
    label: 'FBF Recalls',
    sql: `SELECT id, status, COALESCE(processed, 0) AS processed, COALESCE(total_recalls, 0) AS total,
                 COALESCE(appended_rows, 0) AS ok_count, COALESCE(skipped, 0) AS fail_count,
                 triggered_by, claimed_by_device, claimed_at, started_at, finished_at, error_message
          FROM recall_scrape_jobs ORDER BY id DESC LIMIT $1`,
  },
  {
    key: 'activeListings',
    table: 'active_listing_jobs',
    label: 'Active Listings',
    sql: `SELECT id, status, COALESCE(updated_listings, 0) AS processed, COALESCE(total_listings, 0) AS total,
                 COALESCE(new_listings, 0) AS ok_count, 0 AS fail_count,
                 triggered_by, claimed_by_device, claimed_at, started_at, finished_at, error_message
          FROM active_listing_jobs ORDER BY id DESC LIMIT $1`,
  },
  {
    key: 'amazon',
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
    table: 'myntra_scrape_jobs',
    label: 'Myntra Catalog',
    sql: `SELECT id, status, COALESCE(processed, 0) AS processed, COALESCE(total, 0) AS total,
                 COALESCE(ok_count, 0) AS ok_count, COALESCE(fail_count, 0) AS fail_count,
                 triggered_by, claimed_by_device, claimed_at, started_at, finished_at, error_message
          FROM myntra_scrape_jobs ORDER BY id DESC LIMIT $1`,
  },
  {
    key: 'reviews',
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
  for (const spec of QUEUE_SPECS) {
    try {
      const res = await query(spec.sql, [limitPerTable]);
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
      if (err && err.code === '42P01') continue;
      console.warn(`[QUEUE SNAPSHOT] Skipped ${spec.table}:`, err.message);
    }
  }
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

function startQueueListener(onNotification, onLog) {
  activeListenerHooks = { onNotification, onLog };
  if (listenerClient) {
    try { listenerClient.end(); } catch (_) {}
    listenerClient = null;
  }
  if (listenerReconnectTimeout) {
    clearTimeout(listenerReconnectTimeout);
    listenerReconnectTimeout = null;
  }

  const url = currentConfig.databaseUrl;
  const isSsl = /sslmode=require|neon\.tech/i.test(url);
  const client = new Client({
    connectionString: url,
    ssl: isSsl ? { rejectUnauthorized: false } : undefined,
    connectionTimeoutMillis: 10000,
  });

  client.connect().then(async () => {
    listenerClient = client;
    await client.query('LISTEN job_queue_events');
    if (onLog) onLog('info', 'PostgreSQL LISTEN active on channel "job_queue_events" (instant <50ms dispatch)');
    
    client.on('notification', (msg) => {
      try {
        const payload = msg.payload ? JSON.parse(msg.payload) : {};
        if (onNotification) onNotification(payload);
      } catch (_) {
        if (onNotification) onNotification({ raw: msg.payload });
      }
    });
  }).catch((err) => {
    if (onLog) onLog('warn', `PostgreSQL LISTEN connect error: ${err.message}. Retrying in 8s...`);
    listenerReconnectTimeout = setTimeout(() => startQueueListener(onNotification, onLog), 8000);
  });

  client.on('error', (err) => {
    if (onLog) onLog('warn', `PostgreSQL LISTEN connection lost: ${err.message}. Reconnecting...`);
    try { client.end(); } catch (_) {}
    listenerClient = null;
    if (!listenerReconnectTimeout) {
      listenerReconnectTimeout = setTimeout(() => startQueueListener(onNotification, onLog), 8000);
    }
  });

  client.on('end', () => {
    listenerClient = null;
    if (!listenerReconnectTimeout) {
      listenerReconnectTimeout = setTimeout(() => startQueueListener(onNotification, onLog), 8000);
    }
  });
}

async function getDbStats() {
  try {
    const today = new Date().toISOString().slice(0, 10);
    const [offersRes, listingsRes, uniqueRes, pricesRes, jobsRes, recallRes] = await Promise.all([
      query('SELECT COUNT(*)::int AS count FROM offers').catch(() => ({ rows: [{ count: 0 }] })),
      query('SELECT COUNT(*)::int AS count FROM offer_listings').catch(() => ({ rows: [{ count: 0 }] })),
      query('SELECT COUNT(*)::int AS count FROM unique_listings').catch(() => ({ rows: [{ count: 0 }] })),
      query('SELECT COUNT(*)::int AS count, COUNT(CASE WHEN status=\'ok\' THEN 1 END)::int AS ok_count FROM listing_selling_prices WHERE price_date = $1', [today]).catch(() => ({ rows: [{ count: 0, ok_count: 0 }] })),
      query('SELECT id, status, total_offers, processed, started_at FROM scrape_jobs ORDER BY id DESC LIMIT 1').catch(() => ({ rows: [] })),
      query('SELECT COUNT(*)::int AS count FROM flipkart_recall_candidates').catch(() => ({ rows: [{ count: 0 }] }))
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
      error: err.message,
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

function updateDatabaseUrl(newUrl) {
  if (!newUrl || newUrl === currentConfig.databaseUrl) return;
  currentConfig.databaseUrl = newUrl;
  schemaChecked = false;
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
  testConnection,
  ensureSchema,
  getDbStats,
  getDatabaseUrl,
  updateDatabaseUrl,
  startQueueListener,
  isQueueListenerConnected,
  getQueueJobsSnapshot,
  QUEUE_SPECS,
};
