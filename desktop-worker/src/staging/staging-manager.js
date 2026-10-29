'use strict';

const fs = require('fs');
const path = require('path');
const db = require('../db/db-client');

function resolveDataDir() {
  if (process.env.WORKER_DATA_DIR && fs.existsSync(process.env.WORKER_DATA_DIR)) {
    return process.env.WORKER_DATA_DIR;
  }
  const candidates = [
    path.resolve(__dirname, '..', '..', 'data'),
    path.resolve(__dirname, '..', '..', '..', 'data'),
    path.resolve(process.cwd(), 'data'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return candidates[0];
}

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

    log(`Found ${stats.totalPending} unpushed staging files on PC. Verifying and pushing to Hostinger PostgreSQL...`);
    let flushedCount = 0;

    // 1. Flush pending price batches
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

          await db.query(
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
