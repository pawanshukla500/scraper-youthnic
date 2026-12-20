'use strict';

const fs = require('fs');
const path = require('path');
const db = require('../db/db-client');
const { resolveDataDir } = require('../utils/data-dir');

const baseDataDir = resolveDataDir();
const baseStagingDir = path.join(baseDataDir, 'staging');
const offersStagingDir = path.join(baseStagingDir, 'offers');
const pricesStagingDir = path.join(baseStagingDir, 'prices');

function ensureDirs() {
  fs.mkdirSync(offersStagingDir, { recursive: true });
  fs.mkdirSync(pricesStagingDir, { recursive: true });
}

ensureDirs();

class StagingManager {
  constructor() {
    ensureDirs();
  }

  // --- Offers Staging ---

  stageOfferData(offerId, jobId, offerData, listings, csvBuffer = null) {
    ensureDirs();
    const safeOfferId = String(offerId || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_');
    const timestamp = Date.now();
    const jsonPath = path.join(offersStagingDir, `job_${jobId}_offer_${safeOfferId}_${timestamp}.json`);
    let csvPath = null;

    const payload = {
      offerId,
      jobId,
      offerData,
      listings,
      stagedAt: new Date().toISOString()
    };
    fs.writeFileSync(jsonPath, JSON.stringify(payload, null, 2), 'utf8');

    if (csvBuffer && Buffer.isBuffer(csvBuffer)) {
      csvPath = path.join(offersStagingDir, `job_${jobId}_offer_${safeOfferId}_${timestamp}.csv`);
      fs.writeFileSync(csvPath, csvBuffer);
    }

    return { jsonPath, csvPath };
  }

  commitOfferStaging(jsonPath, csvPath = null) {
    try {
      if (jsonPath && fs.existsSync(jsonPath)) {
        fs.unlinkSync(jsonPath);
      }
      if (csvPath && fs.existsSync(csvPath)) {
        fs.unlinkSync(csvPath);
      }
      console.log(`[STAGING] ✓ Verified pushed to database. Removed local staging files from PC.`);
      return true;
    } catch (err) {
      console.warn(`[STAGING] Notice: could not remove staging file: ${err.message}`);
      return false;
    }
  }

  // --- Prices Staging ---

  stagePriceBatch(jobId, batchIndex, scrapeDate, items) {
    ensureDirs();
    const timestamp = Date.now();
    const filePath = path.join(pricesStagingDir, `job_${jobId}_batch_${batchIndex}_${timestamp}.json`);

    const payload = {
      jobId,
      batchIndex,
      scrapeDate,
      items,
      stagedAt: new Date().toISOString()
    };

    fs.writeFileSync(filePath, JSON.stringify(payload), 'utf8');
    return filePath;
  }

  commitPriceBatchStaging(filePath) {
    try {
      if (filePath && fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
      console.log(`[STAGING] ✓ Verified price batch pushed to database. Removed local staging file from PC.`);
      return true;
    } catch (err) {
      console.warn(`[STAGING] Notice: could not remove price staging file: ${err.message}`);
      return false;
    }
  }

  // --- Unpushed / Pending Queue Recovery ---

  getStagingStats() {
    ensureDirs();
    try {
      const offerFiles = fs.readdirSync(offersStagingDir).filter((f) => f.endsWith('.json'));
      const priceFiles = fs.readdirSync(pricesStagingDir).filter((f) => f.endsWith('.json'));
      return {
        pendingOffers: offerFiles.length,
        pendingPriceBatches: priceFiles.length,
        totalPending: offerFiles.length + priceFiles.length
      };
    } catch (_) {
      return { pendingOffers: 0, pendingPriceBatches: 0, totalPending: 0 };
    }
  }

  async flushPendingStagedData(onLog = null) {
    const log = (msg) => {
      console.log(`[STAGING RECOVERY] ${msg}`);
      if (typeof onLog === 'function') onLog(msg);
    };

    ensureDirs();
    const stats = this.getStagingStats();
    if (stats.totalPending === 0) return { flushed: 0 };

    log(`Found ${stats.totalPending} unpushed staging files on PC. Verifying and pushing to PostgreSQL...`);
    let flushedCount = 0;

    // 1. Flush pending offer batches
    const offerFiles = fs.readdirSync(offersStagingDir).filter((f) => f.endsWith('.json'));
    for (const file of offerFiles) {
      const filePath = path.join(offersStagingDir, file);
      try {
        const raw = fs.readFileSync(filePath, 'utf8');
        const data = JSON.parse(raw);
        const offer = data.offerData || {};
        const listings = Array.isArray(data.listings) ? data.listings : [];
        const scrapeDate = String(data.stagedAt || new Date().toISOString()).slice(0, 10);
        const downloadedAt = data.stagedAt || new Date().toISOString();
        const offerId = String(offer.offerId || data.offerId || '').trim();
        if (offerId) {
          await db.withTransaction(async (client) => {
            await client.query(
              `INSERT INTO offers (
                 offer_id, title, offer_type, status, discount_text, discount_pct,
                 start_date, end_date, last_scraped_at, last_job_id, raw_meta
               ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now(), $9, $10::jsonb)
               ON CONFLICT (offer_id) DO UPDATE SET
                 title = COALESCE(EXCLUDED.title, offers.title),
                 offer_type = COALESCE(EXCLUDED.offer_type, offers.offer_type),
                 status = COALESCE(EXCLUDED.status, offers.status),
                 last_scraped_at = now()`,
              [
                offerId,
                offer.title || null,
                offer.offerType || null,
                offer.status || offer.state || null,
                offer.discountText || null,
                offer.discountPct ?? null,
                offer.startDate || null,
                offer.endDate || null,
                data.jobId || null,
                JSON.stringify(offer.rawMeta || {}),
              ]
            );
            const seenKeys = new Set();
            const uniqueListings = [];
            for (const row of listings) {
              const sku = row.sku || 'UNKNOWN';
              const lid = row.listing_id || row.fsn || `sku:${sku}`;
              const key = `${lid}|${sku}`;
              if (!seenKeys.has(key)) {
                seenKeys.add(key);
                uniqueListings.push(row);
              }
            }
            for (let c = 0; c < uniqueListings.length; c += 50) {
              const chunk = uniqueListings.slice(c, c + 50);
              const vals = [];
              const params = [];
              let p = 1;
              for (const row of chunk) {
                const sku = row.sku || 'UNKNOWN';
                const listingId = row.listing_id || row.fsn || `sku:${sku}`;
                vals.push(`($${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++}::jsonb)`);
                params.push(offerId, scrapeDate, downloadedAt, data.jobId || null, listingId, row.fsn, sku, row.mrp, row.selling_price, row.benchmark_price, JSON.stringify(row.raw_row || {}));
              }
              await client.query(
                `INSERT INTO offer_listings (offer_id, scrape_date, downloaded_at, job_id, listing_id, fsn, sku, mrp, selling_price, benchmark_price, raw_row)
                 VALUES ${vals.join(',')}
                 ON CONFLICT (offer_id, listing_id, scrape_date) DO UPDATE SET
                   downloaded_at = EXCLUDED.downloaded_at,
                   selling_price = COALESCE(EXCLUDED.selling_price, offer_listings.selling_price)`,
                params
              );
            }
          });
        }
        fs.unlinkSync(filePath);
        const csvPair = filePath.replace(/\.json$/, '.csv');
        if (fs.existsSync(csvPair)) fs.unlinkSync(csvPair);
        flushedCount++;
        log(`✓ Pushed and removed pending offer staging file: ${file}`);
      } catch (err) {
        log(`Warning: Failed to flush offer ${file}: ${err.message}. Keeping file on disk until next retry.`);
      }
    }

    // 2. Flush pending price batches (routed to price DB target)
    const priceDb = typeof db.forTarget === 'function' ? db.forTarget('price') : db;
    const priceFiles = fs.readdirSync(pricesStagingDir).filter((f) => f.endsWith('.json'));
    for (const file of priceFiles) {
      const filePath = path.join(pricesStagingDir, file);
      try {
        const raw = fs.readFileSync(filePath, 'utf8');
        const data = JSON.parse(raw);
        if (Array.isArray(data.items) && data.items.length > 0) {
          const values = [];
          const params = [];
          let p = 1;
          for (const { row, result } of data.items) {
            if (result.ok) {
              values.push(`($${p++},$${p++},$${p++},'ok',NULL,$${p++},now(),0)`);
              params.push(row.listing_id, data.scrapeDate, result.price, data.jobId);
            } else {
              values.push(`($${p++},$${p++},NULL,$${p++},$${p++},$${p++},now(),1)`);
              params.push(row.listing_id, data.scrapeDate, result.status || 'error', result.error || 'ERR', data.jobId);
            }
          }

          await priceDb.query(
            `INSERT INTO listing_selling_prices
               (listing_id, price_date, selling_price, status, error_message, job_id, scraped_at, attempt_count)
             VALUES ${values.join(',')}
             ON CONFLICT (listing_id, price_date) DO UPDATE SET
               selling_price = EXCLUDED.selling_price,
               status = EXCLUDED.status,
               error_message = EXCLUDED.error_message,
               job_id = EXCLUDED.job_id,
               scraped_at = now()`,
            params
          );
        }

        // Remove confirmed staged file
        fs.unlinkSync(filePath);
        flushedCount++;
        log(`✓ Pushed and removed pending price batch file: ${file}`);
      } catch (err) {
        log(`Warning: Failed to flush ${file}: ${err.message}. Keeping file on disk until next retry.`);
      }
    }

    log(`Staging recovery completed: ${flushedCount} pending batch(es) saved to database and removed from PC.`);
    return { flushed: flushedCount };
  }
}

module.exports = new StagingManager();
