'use strict';

const EventEmitter = require('events');
const https = require('https');
const db = require('../db/db-client');
const { formatErrorMessage } = require('../utils/format-error');
const browserService = require('./browser-service');
const stagingManager = require('../staging/staging-manager');

function getPriceDb() {
  return typeof db.forTarget === 'function' ? db.forTarget('price') : db;
}

async function syncUniqueListingsCatalog(primaryDb, priceDb) {
  const isSameDirectDb =
    priceDb === primaryDb ||
    (typeof primaryDb.resolveTargetDatabaseUrl === 'function' &&
      primaryDb.resolveTargetDatabaseUrl('price') === primaryDb.resolveTargetDatabaseUrl('primary') &&
      !(typeof primaryDb.getTransportState === 'function' && primaryDb.getTransportState().transport === 'relay'));

  if (isSameDirectDb) {
    await priceDb.query(`
      INSERT INTO unique_listings (listing_id, fsn, sku, first_seen_on, last_seen_on, updated_at)
      SELECT DISTINCT ON (listing_id)
        listing_id, fsn, sku, scrape_date, scrape_date, now()
      FROM offer_listings
      WHERE listing_id IS NOT NULL AND btrim(listing_id) <> ''
        AND fsn IS NOT NULL AND btrim(fsn) <> ''
      ORDER BY listing_id, scrape_date DESC
      ON CONFLICT (listing_id) DO UPDATE SET
        fsn = EXCLUDED.fsn,
        sku = COALESCE(EXCLUDED.sku, unique_listings.sku),
        last_seen_on = GREATEST(unique_listings.last_seen_on, EXCLUDED.last_seen_on),
        updated_at = now()
    `);
    return;
  }

  const res = await primaryDb.query(`
    SELECT DISTINCT ON (listing_id)
      listing_id, fsn, sku, scrape_date
    FROM offer_listings
    WHERE listing_id IS NOT NULL AND btrim(listing_id) <> ''
      AND fsn IS NOT NULL AND btrim(fsn) <> ''
    ORDER BY listing_id, scrape_date DESC
  `);
  const rows = res.rows || [];
  const chunkSize = 200;
  for (let i = 0; i < rows.length; i += chunkSize) {
    const chunk = rows.slice(i, i + chunkSize);
    const values = [];
    const params = [];
    let p = 1;
    for (const r of chunk) {
      values.push(`($${p++},$${p++},$${p++},$${p++},$${p++},now())`);
      params.push(r.listing_id, r.fsn, r.sku || null, r.scrape_date, r.scrape_date);
    }
    await priceDb.query(
      `INSERT INTO unique_listings (listing_id, fsn, sku, first_seen_on, last_seen_on, updated_at)
       VALUES ${values.join(',')}
       ON CONFLICT (listing_id) DO UPDATE SET
         fsn = EXCLUDED.fsn,
         sku = COALESCE(EXCLUDED.sku, unique_listings.sku),
         last_seen_on = GREATEST(unique_listings.last_seen_on, EXCLUDED.last_seen_on),
         updated_at = now()`,
      params
    );
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function fetchProductHttp(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        'Cache-Control': 'no-cache',
        'Pragma': 'no-cache'
      },
      timeout: 12000
    }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => resolve({ statusCode: res.statusCode, body: data }));
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('Timeout')); });
  });
}

function buildProductUrl(fsn, listingId) {
  const base = process.env.FLIPKART_PRODUCT_URL_TEMPLATE || 'https://www.flipkart.com/product/p/itm';
  const u = new URL(base);
  u.searchParams.set('pid', fsn);
  u.searchParams.set('marketplace', 'FLIPKART');
  u.searchParams.set('lid', listingId);
  return u.toString();
}

function parsePriceFromHtml(body) {
  if (!body) return null;
  // 1. Flipkart internal FSP (Flipkart Selling Price)
  const mFsp = /"fsp"\s*:\s*(\d+)/.exec(body);
  if (mFsp && Number(mFsp[1]) > 0) return Number(mFsp[1]);

  // 2. Final price
  const mFinal = /"finalPrice"\s*:\s*(\d+)/.exec(body);
  if (mFinal && Number(mFinal[1]) > 0) return Number(mFinal[1]);

  // 3. JSON-LD Schema price
  const mSchema = /"price"\s*:\s*(\d+(?:\.\d+)?)\s*,\s*"priceCurrency"\s*:\s*"INR"/i.exec(body);
  if (mSchema && Number(mSchema[1]) > 0) return Number(mSchema[1]);

  // 4. Generic price key
  const mPrice = /"price"\s*:\s*(\d+)/.exec(body);
  if (mPrice && Number(mPrice[1]) > 0) return Number(mPrice[1]);

  // 5. Fallback HTML currency symbol pattern
  const mCurrency = /₹\s*([0-9,]+)/.exec(body);
  if (mCurrency) {
    const n = Number(mCurrency[1].replace(/,/g, ''));
    if (n > 0 && n < 10000000) return n;
  }

  return null;
}

class PriceWorker extends EventEmitter {
  constructor() {
    super();
    this.isRunning = false;
    this.shouldAbort = false;
    this.currentJobId = null;
    this.activeBrowser = null;
    this._runSeq = 0;
  }

  log(level, message) {
    const entry = { level, message, timestamp: new Date().toISOString() };
    this.emit('log', entry);
    console.log(`[PRICE WORKER] [${level.toUpperCase()}] ${message}`);
  }

  async appendDbLog(level, message) {
    if (!this.currentJobId) return;
    try {
      await getPriceDb().query(
        `INSERT INTO price_scrape_job_logs (job_id, level, message) VALUES ($1,$2,$3)`,
        [this.currentJobId, level, message]
      );
    } catch (_) {}
  }

  async stop() {
    if (!this.isRunning || this.shouldAbort) return;
    this.log('warn', 'Price scraping cancellation requested...');
    this.shouldAbort = true;
    if (this.currentJobId) {
      try {
        await getPriceDb().query(`UPDATE price_scrape_jobs SET status = 'cancelled', finished_at = now() WHERE id = $1 AND status <> 'cancelled'`, [this.currentJobId]);
      } catch (_) {}
    }
    if (this.activeBrowser) {
      try { await this.activeBrowser.close(); } catch (_) {}
      this.activeBrowser = null;
    }
    this.emit('cancelled');
  }

  async scrapeOneListing(page, row) {
    const url = buildProductUrl(row.fsn, row.listing_id);

    // 1. Fast Layer: High-speed direct HTTP GET (bypasses Akamai headless block, zero RAM/CPU load)
    try {
      const resp = await fetchProductHttp(url);
      if (resp.statusCode === 200 && resp.body && resp.body.length > 5000) {
        const price = parsePriceFromHtml(resp.body);
        if (price != null) {
          return { ok: true, price };
        }
        if (/currently unavailable|out of stock|sold out|item is unavailable/i.test(resp.body)) {
          return { ok: false, status: 'unavailable', error: 'OUT_OF_STOCK' };
        }
      }
    } catch (_) {
      // Fallback to browser below
    }

    // 2. Secondary Layer: Headless Chromium evaluation
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 25000 });
      const html = await page.content();
      const parsedPrice = parsePriceFromHtml(html);
      if (parsedPrice != null) {
        return { ok: true, price: parsedPrice };
      }

      // Check if product is unavailable
      if (/currently unavailable|out of stock|sold out|item is unavailable/i.test(html)) {
        return { ok: false, status: 'unavailable', error: 'OUT_OF_STOCK' };
      }

      // Fallback: evaluate DOM for ₹ price
      const domPrice = await page.evaluate(() => {
        const nodes = document.querySelectorAll('div, span');
        for (const el of nodes) {
          const t = (el.textContent || '').trim();
          const m = /^₹\s*([\d,]+(?:\.\d+)?)$/.exec(t);
          if (m) {
            const n = Number(m[1].replace(/,/g, ''));
            if (n > 0 && n < 10000000) return n;
          }
        }
        return null;
      });

      if (domPrice != null) {
        return { ok: true, price: domPrice };
      }

      return { ok: false, status: 'error', error: 'NO_PRICE_FOUND' };
    } catch (err) {
      return { ok: false, status: 'error', error: err.message };
    }
  }

  async flushBatch(items, scrapeDate) {
    if (!items.length) return { ok: 0, fail: 0 };
    const values = [];
    const params = [];
    let p = 1;
    let ok = 0;
    let fail = 0;

    for (const { row, result } of items) {
      if (result.ok) {
        ok++;
        values.push(`($${p++},$${p++},$${p++},'ok',NULL,$${p++},now(),0)`);
        params.push(row.listing_id, scrapeDate, result.price, this.currentJobId);
      } else {
        fail++;
        values.push(`($${p++},$${p++},NULL,$${p++},$${p++},$${p++},now(),1)`);
        params.push(row.listing_id, scrapeDate, result.status || 'error', result.error || 'ERR', this.currentJobId);
      }
    }

    const priceDb = getPriceDb();
    await priceDb.query(
      `INSERT INTO listing_selling_prices
         (listing_id, price_date, selling_price, status, error_message, job_id, scraped_at, attempt_count)
       VALUES ${values.join(',')}
       ON CONFLICT (listing_id, price_date) DO UPDATE SET
         selling_price = EXCLUDED.selling_price,
         status = EXCLUDED.status,
         error_message = EXCLUDED.error_message,
         job_id = EXCLUDED.job_id,
         scraped_at = now(),
         attempt_count = CASE
           WHEN EXCLUDED.status = 'ok' THEN 0
           ELSE COALESCE(listing_selling_prices.attempt_count, 0) + 1
         END`,
      params
    );

    await priceDb.query(
      `UPDATE price_scrape_jobs
       SET processed = processed + $1,
           ok_count = ok_count + $2,
           fail_count = fail_count + $3
       WHERE id = $4`,
      [items.length, ok, fail, this.currentJobId]
    );

    return { ok, fail };
  }

  async run({ forceAll = false, limit = 0, batchSize = 60, workers = 3, targetListings = null, existingJobId = null } = {}) {
    if (this.isRunning) {
      throw new Error('Price scraper is already running.');
    }

    const myRunSeq = ++this._runSeq;
    this.isRunning = true;
    this.shouldAbort = false;
    const startTime = Date.now();
    const scrapeDate = new Date().toISOString().slice(0, 10);
    const priceDb = getPriceDb();

    try {
      this.log('info', 'Connecting to database and validating price schema...');
      await db.ensureSchema();

      // Flush any unpushed staging files from prior interrupted runs
      await stagingManager.flushPendingStagedData((m) => this.log('info', m));

      // 1. Sync catalog from offer_listings into unique_listings
      this.log('info', 'Synchronizing unique listings from offer_listings...');
      await syncUniqueListingsCatalog(db, priceDb);

      // 2. Determine target listings (urgent subset or pending today)
      let pendingListings = [];
      if (Array.isArray(targetListings) && targetListings.length > 0) {
        const cleanUrgent = targetListings
          .filter((r) => r && r.listing_id && r.fsn)
          .map((r) => ({
            listing_id: String(r.listing_id).trim(),
            fsn: String(r.fsn).trim(),
            sku: r.sku ? String(r.sku).trim() : null,
          }));
        for (const r of cleanUrgent) {
          await priceDb.query(
            `INSERT INTO unique_listings (listing_id, fsn, sku, first_seen_on, last_seen_on, updated_at)
             VALUES ($1, $2, $3, CURRENT_DATE, CURRENT_DATE, now())
             ON CONFLICT (listing_id) DO UPDATE SET
               fsn = EXCLUDED.fsn,
               sku = COALESCE(EXCLUDED.sku, unique_listings.sku),
               updated_at = now()`,
            [r.listing_id, r.fsn, r.sku]
          ).catch(() => {});
        }
        pendingListings = limit > 0 ? cleanUrgent.slice(0, Math.floor(limit)) : cleanUrgent;
        this.log('info', `Urgent price queue targeting ${pendingListings.length} listing(s).`);
      } else {
        let querySql = '';
        let queryParams = [scrapeDate];
        if (forceAll) {
          querySql = `SELECT listing_id, fsn, sku FROM unique_listings ORDER BY listing_id`;
          queryParams = [];
        } else {
          querySql = `
            SELECT u.listing_id, u.fsn, u.sku
            FROM unique_listings u
            LEFT JOIN listing_selling_prices p
              ON p.listing_id = u.listing_id AND p.price_date = $1
            WHERE p.id IS NULL
               OR (
                 p.selling_price IS NULL
                 AND p.status IN ('error','unavailable')
                 AND COALESCE(p.attempt_count, 0) < 2
               )
            ORDER BY u.listing_id
          `;
        }

        if (limit > 0) {
          querySql += ` LIMIT ${Math.floor(limit)}`;
        }

        const pendingRes = await priceDb.query(querySql, queryParams);
        pendingListings = pendingRes.rows;
      }
      const totalPending = pendingListings.length;

      this.log('info', `Found ${totalPending} listing(s) pending price extraction for ${scrapeDate}.`);

      if (totalPending === 0) {
        this.log('info', 'All listings already have successful prices for today! No work needed.');
        if (existingJobId) {
          await priceDb.query(
            `UPDATE price_scrape_jobs SET status = 'success', finished_at = now(), total = 0, processed = 0 WHERE id = $1`,
            [Number(existingJobId)]
          ).catch(() => {});
        }
        this.emit('progress', { processed: 0, total: 0, okCount: 0, failCount: 0, percent: 100 });
        this.emit('complete', { totalListings: 0, okCount: 0, failCount: 0, durationSec: 0 });
        return;
      }

      // 3. Register or claim price_scrape_jobs in DB
      if (existingJobId) {
        this.currentJobId = Number(existingJobId);
        await priceDb.query(
          `UPDATE price_scrape_jobs SET status = 'running', started_at = now(), total = $1 WHERE id = $2`,
          [totalPending, this.currentJobId]
        );
        this.log('info', `Claimed existing Price Scrape Job #${this.currentJobId} on PostgreSQL.`);
      } else {
        const jobRes = await priceDb.query(
          `INSERT INTO price_scrape_jobs (status, started_at, scrape_date, total, processed, ok_count, fail_count, triggered_by)
           VALUES ('running', now(), $1, $2, 0, 0, 0, 'desktop-worker')
           RETURNING id`,
          [scrapeDate, totalPending]
        );
        this.currentJobId = jobRes.rows[0].id;
        this.log('info', `Registered Price Scrape Job #${this.currentJobId} on PostgreSQL.`);
      }

      if (this.shouldAbort) {
        if (this.currentJobId) {
          await priceDb.query(`UPDATE price_scrape_jobs SET status = 'cancelled', finished_at = now() WHERE id = $1`, [this.currentJobId]);
        }
        return;
      }
      await this.appendDbLog('info', `Starting price scrape: total=${totalPending}, workers=${workers}, batchSize=${batchSize}`);

      // 4. Launch lightweight browser instance
      this.log('info', `Launching lightweight Chromium browser with ${workers} tab worker(s)...`);
      this.activeBrowser = await browserService.createHeadlessBrowser({ headless: true });

      // Create worker pages with aggressive resource blocking
      const workerTabs = [];
      for (let i = 0; i < workers; i++) {
        const page = await this.activeBrowser.newPage();
        await page.setRequestInterception(true);
        page.on('request', (req) => {
          const type = req.resourceType();
          if (['image', 'media', 'font', 'stylesheet', 'websocket'].includes(type)) {
            req.abort();
          } else {
            req.continue();
          }
        });
        await page.setUserAgent(
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
        );
        workerTabs.push(page);
      }

      // 5. Process in batches
      const effectiveBatchSize = Math.max(10, Math.min(200, batchSize));
      const totalBatches = Math.ceil(totalPending / effectiveBatchSize);
      let cumulativeOk = 0;
      let cumulativeFail = 0;
      let totalProcessed = 0;

      for (let b = 0; b < totalBatches; b++) {
        if (this.shouldAbort) {
          this.log('warn', 'Price scrape aborted by user.');
          break;
        }

        const startIdx = b * effectiveBatchSize;
        const batch = pendingListings.slice(startIdx, startIdx + effectiveBatchSize);
        this.log('info', `Batch ${b + 1}/${totalBatches}: Scraping ${batch.length} listings...`);

        // Concurrent execution across worker tabs
        const batchResults = new Array(batch.length);
        let cursor = 0;

        const workerLoop = async (tabIndex) => {
          const page = workerTabs[tabIndex];
          while (true) {
            if (this.shouldAbort) break;
            const idx = cursor++;
            if (idx >= batch.length) break;

            const row = batch[idx];
            const res = await this.scrapeOneListing(page, row);
            batchResults[idx] = { row, result: res };

            // Polite pause
            const pauseMs = 350 + Math.floor(Math.random() * 350);
            await sleep(pauseMs);
          }
        };

        await Promise.all(workerTabs.map((_, i) => workerLoop(i)));

        if (this.shouldAbort) break;

        const validItems = batchResults.filter(Boolean);

        // Stage batch on local PC disk first — kept safe until pushed to DB
        const stagedBatchPath = stagingManager.stagePriceBatch(this.currentJobId, b + 1, scrapeDate, validItems);

        // Flush batch into PostgreSQL
        const flushed = await this.flushBatch(validItems, scrapeDate);

        // Confirmed committed in PostgreSQL: safely remove staging file from PC
        stagingManager.commitPriceBatchStaging(stagedBatchPath);

        cumulativeOk += flushed.ok;
        cumulativeFail += flushed.fail;
        totalProcessed += validItems.length;

        const percent = Math.round((totalProcessed / totalPending) * 100);
        const elapsedSec = (Date.now() - startTime) / 1000;
        const ratePerMin = elapsedSec > 0 ? Math.round((totalProcessed / elapsedSec) * 60) : 0;

        this.log('info', `Batch ${b + 1}/${totalBatches} flushed to DB: ${flushed.ok} OK, ${flushed.fail} failed. [${totalProcessed}/${totalPending}] (${ratePerMin} items/min)`);
        await this.appendDbLog('info', `Batch ${b + 1}/${totalBatches}: ok=${flushed.ok}, fail=${flushed.fail}, totalProcessed=${totalProcessed}`);

        this.emit('progress', {
          processed: totalProcessed,
          total: totalPending,
          okCount: cumulativeOk,
          failCount: cumulativeFail,
          currentBatch: b + 1,
          totalBatches,
          percent,
          ratePerMin
        });
      }

      // 6. Complete Job
      const finalStatus = this.shouldAbort ? 'cancelled' : 'success';
      await priceDb.query(
        `UPDATE price_scrape_jobs
         SET status = $1, finished_at = now()
         WHERE id = $2`,
        [finalStatus, this.currentJobId]
      );

      const durationSec = Math.round((Date.now() - startTime) / 1000);
      this.log('info', `Price Scraper finished (${finalStatus}) in ${durationSec}s! OK: ${cumulativeOk}, Failed: ${cumulativeFail}`);
      await this.appendDbLog('info', `Price scrape complete: status=${finalStatus}, total=${totalProcessed}, ok=${cumulativeOk}, fail=${cumulativeFail}, duration=${durationSec}s`);

      if (this.shouldAbort) {
        return {
          status: 'cancelled',
          aborted: true,
          totalListings: totalProcessed,
          okCount: cumulativeOk,
          failCount: cumulativeFail,
          jobId: this.currentJobId,
          durationSec
        };
      }

      this.emit('complete', {
        totalListings: totalProcessed,
        okCount: cumulativeOk,
        failCount: cumulativeFail,
        jobId: this.currentJobId,
        durationSec
      });

    } catch (err) {
      const errMsg = formatErrorMessage(err);
      this.log('error', `Price Scraper Fatal Error: ${errMsg}`);
      if (this.currentJobId) {
        await priceDb.query(`UPDATE price_scrape_jobs SET status = 'failed', error_message = $1, finished_at = now() WHERE id = $2`, [errMsg, this.currentJobId]).catch(() => {});
        await this.appendDbLog('error', `Fatal error: ${errMsg}`);
      }
      this.emit('error', err);
    } finally {
      if (this._runSeq === myRunSeq) {
        if (this.activeBrowser) {
          try { await this.activeBrowser.close(); } catch (_) {}
          this.activeBrowser = null;
        }
        this.isRunning = false;
        this.currentJobId = null;
      }
    }
  }
}

const priceWorkerInstance = new PriceWorker();
priceWorkerInstance.parsePriceFromHtml = parsePriceFromHtml;
module.exports = priceWorkerInstance;
