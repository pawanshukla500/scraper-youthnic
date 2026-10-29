'use strict';

/**
 * Sync unique Listing ID / FSN / SKU from offer_listings into unique_listings (Neon),
 * then push catalog to office when reachable (via offer sync + price catalog sync).
 */
const offerDb = require('../db/offerDb');
const logger = require('../utils/logger');

async function syncUniqueListingsFromOffers() {
  await offerDb.ensureSchema();

  const { rowCount } = await offerDb.query(`
    INSERT INTO unique_listings (listing_id, fsn, sku, first_seen_on, last_seen_on, updated_at)
    SELECT DISTINCT ON (listing_id)
      listing_id,
      fsn,
      sku,
      scrape_date,
      scrape_date,
      now()
    FROM offer_listings
    WHERE listing_id IS NOT NULL
      AND btrim(listing_id) <> ''
      AND fsn IS NOT NULL
      AND btrim(fsn) <> ''
    ORDER BY listing_id, scrape_date DESC
    ON CONFLICT (listing_id) DO UPDATE SET
      fsn = EXCLUDED.fsn,
      sku = COALESCE(EXCLUDED.sku, unique_listings.sku),
      last_seen_on = GREATEST(unique_listings.last_seen_on, EXCLUDED.last_seen_on),
      updated_at = now()
  `);

  const { rows } = await offerDb.query('SELECT COUNT(*)::int AS n FROM unique_listings');
  logger.info(
    { upsertedBatch: rowCount, totalUnique: rows[0].n, target: offerDb.isRemote ? 'neon' : 'local' },
    'Synced unique listings catalog'
  );

  // Mirror catalog into priceDb Neon tables if separate pool shares same DB — priceDb.ensureSchema already has unique_listings
  // Push to office via offer sync
  try {
    const { syncOffersNeonToLocal } = require('./sync-offer-db');
    await syncOffersNeonToLocal();
  } catch (err) {
    logger.warn({ err: err.message }, 'Offer/catalog push to office after unique sync failed');
  }

  // Also refresh priceDb catalog view from Neon (same DB usually — syncCatalog reads office)
  try {
    const { syncCatalogLocalToNeon } = require('./sync-price-db');
    // If office got catalog from offer sync, push ensures price Neon stays aligned when DBs differ
    await syncCatalogLocalToNeon();
  } catch (_) {
    /* ignore */
  }

  return rows[0].n;
}

module.exports = { syncUniqueListingsFromOffers };
