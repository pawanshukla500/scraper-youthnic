'use strict';

/**
 * Dual-DB sync for selling prices:
 * 1) Catalog: office/local Postgres → Neon (before overnight scrape)
 * 2) Prices: Neon → office/local (when local is online)
 */

const officeDb = require('../db/officeDb');
const priceDb = require('../db/priceDb');
const logger = require('../utils/logger');

async function pingLocal() {
  return officeDb.ping();
}

async function getSyncCursor(key) {
  await priceDb.ensureSchema();
  const { rows } = await priceDb.query(
    `SELECT value FROM price_sync_state WHERE key = $1`,
    [key]
  );
  return rows[0]?.value || null;
}

async function setSyncCursor(key, value) {
  await priceDb.query(
    `INSERT INTO price_sync_state (key, value, updated_at)
     VALUES ($1, $2, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [key, String(value)]
  );
}

/**
 * Push unique_listings from office DB → Neon so overnight scrape has a catalog
 * even if office Postgres goes offline later.
 */
async function syncCatalogLocalToNeon() {
  await priceDb.ensureSchema();

  if (!priceDb.isRemote) {
    return { skipped: true, reason: 'price_db_is_local' };
  }

  if (!(await pingLocal())) {
    logger.warn('Catalog sync skipped — office Postgres unreachable');
    return { skipped: true, reason: 'local_offline' };
  }

  const { rows } = await officeDb.query(
    `SELECT listing_id, fsn, sku, first_seen_on, last_seen_on
     FROM unique_listings
     ORDER BY listing_id`
  );

  if (!rows.length) {
    return { upserted: 0, total: 0 };
  }

  const chunkSize = 400;
  let upserted = 0;
  for (let i = 0; i < rows.length; i += chunkSize) {
    const chunk = rows.slice(i, i + chunkSize);
    const values = [];
    const params = [];
    let p = 1;
    for (const r of chunk) {
      values.push(`($${p++},$${p++},$${p++},$${p++},$${p++},now())`);
      params.push(r.listing_id, r.fsn, r.sku, r.first_seen_on, r.last_seen_on);
    }
    const { rowCount } = await priceDb.query(
      `INSERT INTO unique_listings
         (listing_id, fsn, sku, first_seen_on, last_seen_on, updated_at)
       VALUES ${values.join(',')}
       ON CONFLICT (listing_id) DO UPDATE SET
         fsn = EXCLUDED.fsn,
         sku = COALESCE(EXCLUDED.sku, unique_listings.sku),
         last_seen_on = GREATEST(unique_listings.last_seen_on, EXCLUDED.last_seen_on),
         updated_at = now()`,
      params
    );
    upserted += rowCount || chunk.length;
  }

  const { rows: countRows } = await priceDb.query(
    'SELECT COUNT(*)::int AS n FROM unique_listings'
  );
  logger.info(
    { upserted, neonTotal: countRows[0].n },
    'Synced unique listings catalog → Neon'
  );
  return { upserted, total: countRows[0].n };
}

/**
 * Pull listing_selling_prices (and missing catalog rows) from primary DB → office DB.
 */
async function syncPricesNeonToLocal({ daysBack = 14 } = {}) {
  await priceDb.ensureSchema();

  if (!(await pingLocal())) {
    logger.warn('Price sync skipped — office Postgres unreachable');
    return { skipped: true, reason: 'local_offline' };
  }

  const cursor = await getSyncCursor('prices_to_local_scraped_at');
  const since =
    cursor ||
    new Date(Date.now() - Math.max(1, daysBack) * 24 * 60 * 60 * 1000).toISOString();

  // Ensure catalog rows exist locally for any Neon prices we will insert
  const { rows: catalog } = await priceDb.query(
    `SELECT DISTINCT u.listing_id, u.fsn, u.sku, u.first_seen_on, u.last_seen_on
     FROM unique_listings u
     JOIN listing_selling_prices p ON p.listing_id = u.listing_id
     WHERE p.scraped_at > $1::timestamptz
     ORDER BY u.listing_id`,
    [since]
  );

  let catalogUpserted = 0;
  const chunkSize = 400;
  for (let i = 0; i < catalog.length; i += chunkSize) {
    const chunk = catalog.slice(i, i + chunkSize);
    const values = [];
    const params = [];
    let p = 1;
    for (const r of chunk) {
      values.push(`($${p++},$${p++},$${p++},$${p++},$${p++},now())`);
      params.push(r.listing_id, r.fsn, r.sku, r.first_seen_on, r.last_seen_on);
    }
    if (!values.length) continue;
    const { rowCount } = await officeDb.query(
      `INSERT INTO unique_listings
         (listing_id, fsn, sku, first_seen_on, last_seen_on, updated_at)
       VALUES ${values.join(',')}
       ON CONFLICT (listing_id) DO UPDATE SET
         fsn = EXCLUDED.fsn,
         sku = COALESCE(EXCLUDED.sku, unique_listings.sku),
         last_seen_on = GREATEST(unique_listings.last_seen_on, EXCLUDED.last_seen_on),
         updated_at = now()`,
      params
    );
    catalogUpserted += rowCount || chunk.length;
  }

  const { rows: prices } = await priceDb.query(
    `SELECT listing_id, price_date, selling_price, status, error_message, scraped_at, job_id
     FROM listing_selling_prices
     WHERE scraped_at > $1::timestamptz
     ORDER BY scraped_at ASC
     LIMIT 50000`,
    [since]
  );

  let priceUpserted = 0;
  let maxScraped = since;
  for (let i = 0; i < prices.length; i += chunkSize) {
    const chunk = prices.slice(i, i + chunkSize);
    const values = [];
    const params = [];
    let p = 1;
    for (const r of chunk) {
      values.push(
        `($${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++})`
      );
      params.push(
        r.listing_id,
        r.price_date,
        r.selling_price,
        r.status,
        r.error_message,
        r.scraped_at,
        r.job_id
      );
      if (r.scraped_at && new Date(r.scraped_at) > new Date(maxScraped)) {
        maxScraped = new Date(r.scraped_at).toISOString();
      }
    }
    if (!values.length) continue;
    const { rowCount } = await officeDb.query(
      `INSERT INTO listing_selling_prices
         (listing_id, price_date, selling_price, status, error_message, scraped_at, job_id)
       VALUES ${values.join(',')}
       ON CONFLICT (listing_id, price_date) DO UPDATE SET
         selling_price = EXCLUDED.selling_price,
         status = EXCLUDED.status,
         error_message = EXCLUDED.error_message,
         scraped_at = EXCLUDED.scraped_at,
         job_id = EXCLUDED.job_id`,
      params
    );
    priceUpserted += rowCount || chunk.length;
  }

  if (prices.length) {
    await setSyncCursor('prices_to_local_scraped_at', maxScraped);
  }

  logger.info(
    { catalogUpserted, priceUpserted, since, maxScraped },
    'Synced selling prices Neon → office Postgres'
  );
  return { catalogUpserted, priceUpserted, since, maxScraped };
}

/** Full sync cycle used by cron / after scrape */
async function runPriceDbSyncCycle() {
  const catalog = await syncCatalogLocalToNeon().catch((err) => {
    logger.warn({ err: err.message }, 'Catalog → Neon sync failed');
    return { error: err.message };
  });
  const prices = await syncPricesNeonToLocal().catch((err) => {
    logger.warn({ err: err.message }, 'Neon → local price sync failed');
    return { error: err.message };
  });
  return { catalog, prices };
}

module.exports = {
  pingLocal,
  syncCatalogLocalToNeon,
  syncPricesNeonToLocal,
  runPriceDbSyncCycle,
};
