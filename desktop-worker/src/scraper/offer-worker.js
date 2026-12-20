'use strict';

const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');
const db = require('../db/db-client');
const { formatErrorMessage } = require('../utils/format-error');
const browserService = require('./browser-service');
const marketplaceAuth = require('../auth/marketplace-auth');
const stagingManager = require('../staging/staging-manager');
const { resolveDataDir } = require('../utils/data-dir');

// Import existing robust scraper modules
function findRootSrc() {
  const candidates = [
    path.resolve(__dirname, '..', '..', '..', 'src'),
    path.resolve(__dirname, '..', '..', 'src'),
    path.resolve(process.cwd(), 'src'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, 'config.js'))) return c;
  }
  return candidates[0];
}
const rootSrc = findRootSrc();
const config = require(path.join(rootSrc, 'config'));
const { collectOfferRows, dismissFlipkartOverlays } = require(path.join(rootSrc, 'scraper', 'offers-list'));
const { scrapeOfferDetails, cleanupDownloadDir } = require(path.join(rootSrc, 'scraper', 'offer-details'));

const PROMO_URL = 'https://seller.flipkart.com/index.html#dashboard/promo/fk/listV2?offerState=OPTED_IN&filters=%7B%22status%22%3A%5B%22ONGOING%22%5D%7D&source=nav-menu';

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

class OfferWorker extends EventEmitter {
  constructor() {
    super();
    this.isRunning = false;
    this.shouldAbort = false;
    this.currentJobId = null;
    this.activeBrowser = null;
    this._runSeq = 0;
  }

  log(level, message) {
    const entry = {
      level,
      message,
      timestamp: new Date().toISOString()
    };
    this.emit('log', entry);
    console.log(`[OFFER WORKER] [${level.toUpperCase()}] ${message}`);
  }

  async stop() {
    if (!this.isRunning || this.shouldAbort) return;
    this.log('warn', 'Offer scraping cancellation requested...');
    this.shouldAbort = true;
    if (this.currentJobId) {
      try {
        await db.query(`UPDATE scrape_jobs SET status = 'cancelled', finished_at = now() WHERE id = $1 AND status <> 'cancelled'`, [this.currentJobId]);
      } catch (_) {}
    }
    if (this.activeBrowser) {
      await browserService.closeResilientBrowser(this.activeBrowser).catch(() => {});
      this.activeBrowser = null;
    }
    this.emit('cancelled');
  }

  async run({ skipToday = true, maxOffers = 0, pauseMs = 2500, existingJobId = null } = {}) {
    if (this.isRunning) {
      throw new Error('Offer scraper is already running.');
    }

    const myRunSeq = ++this._runSeq;
    const offerDelayMs = Math.max(500, Math.min(15000, Number(pauseMs) || 2500));
    this.isRunning = true;
    this.shouldAbort = false;
    const startTime = Date.now();
    const today = new Date().toISOString().slice(0, 10);

    try {
      this.log('info', 'Connecting to database and validating schema...');
      await db.ensureSchema();

      const browserPath = browserService.resolveBrowserPath();
      if (!browserPath) {
        throw new Error('Google Chrome or Microsoft Edge not found on this computer.');
      }
      this.log('info', `Using browser at: ${browserPath}`);

      // 1. Register or claim Scrape Job in PostgreSQL
      if (existingJobId) {
        this.currentJobId = Number(existingJobId);
        await db.query(
          `UPDATE scrape_jobs SET status = 'running', started_at = now() WHERE id = $1`,
          [this.currentJobId]
        );
        this.log('info', `Claimed existing Scrape Job #${this.currentJobId} on PostgreSQL.`);
      } else {
        const jobInsert = await db.query(
          `INSERT INTO scrape_jobs (status, started_at, scrape_date, triggered_by, total_offers, processed)
           VALUES ('running', now(), $1, 'desktop-worker', 0, 0)
           RETURNING id`,
          [today]
        );
        this.currentJobId = jobInsert.rows[0].id;
        this.log('info', `Registered Scrape Job #${this.currentJobId} on PostgreSQL.`);
      }

      if (this.shouldAbort) {
        if (this.currentJobId) {
          await db.query(`UPDATE scrape_jobs SET status = 'cancelled', finished_at = now() WHERE id = $1`, [this.currentJobId]);
        }
        return;
      }

      // 2. Prepare Download Directory in durable DATA_DIR
      const downloadDir = path.join(resolveDataDir(), 'downloads');
      fs.mkdirSync(downloadDir, { recursive: true });
      config.downloadDir = downloadDir;
      config.offersListUrl = PROMO_URL;

      // 3. Launch Browser using persistent profile (resilient to open login window / lock collisions)
      const profileDir = browserService.getProfileDir();
      this.log('info', `Launching Chrome/Edge with profile at ${profileDir}...`);

      this.activeBrowser = await browserService.launchResilientBrowser({
        profileDir,
        headless: false, // Visible ensures Seller Hub does not flag bot protection
        browserPath,
        defaultViewport: null,
        args: [
          '--start-maximized',
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-notifications',
          '--disable-blink-features=AutomationControlled',
        ],
        notify: (m) => this.log('info', m),
      });

      if (this.shouldAbort) {
        if (this.activeBrowser) {
          await browserService.closeResilientBrowser(this.activeBrowser).catch(() => {});
          this.activeBrowser = null;
        }
        if (this.currentJobId) {
          await db.query(`UPDATE scrape_jobs SET status = 'cancelled', finished_at = now() WHERE id = $1`, [this.currentJobId]).catch(() => {});
        }
        this.isRunning = false;
        return;
      }

      const pages = await this.activeBrowser.pages();
      const page = pages[0] || (await this.activeBrowser.newPage());

      // Marketplace session (Protocol §9): restore saved cookies → bounded
      // auto login → manual fallback; persists cookies locally + in DB.
      this.log('info', 'Ensuring Flipkart Seller session (restore → auto → manual)...');
      const session = await marketplaceAuth.ensureSession({
        marketplace: 'flipkart',
        browser: this.activeBrowser,
        page,
        headless: false,
        notify: (m) => this.log('info', m),
        onManual: () => this.emit('need_login'),
        shouldAbort: () => this.shouldAbort,
      });
      if (this.shouldAbort || session.aborted) {
        if (this.currentJobId) {
          await db.query(`UPDATE scrape_jobs SET status = 'cancelled', finished_at = now() WHERE id = $1 AND status <> 'cancelled'`, [this.currentJobId]).catch(() => {});
        }
        this.log('warn', 'Offer scrape aborted during login.');
        return;
      }
      if (!session.ok) {
        throw new Error(`Flipkart Seller login failed (state: ${session.state}). Complete sign-in in the opened Chrome window, then retry.`);
      }
      this.log('info', `Seller session active (method: ${session.method}, cookies: ${session.cookieCount}).`);

      // 4. Navigate to Promotions on active tab
      this.log('info', `Navigating to Opted-In Ongoing Promotions: ${PROMO_URL}`);
      const scrapePage = page;
      await scrapePage.bringToFront();

      try {
        const cdp = await scrapePage.target().createCDPSession();
        await cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: downloadDir }).catch(() => {});
        await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloadDir, eventsEnabled: true }).catch(() => {});
      } catch (_) {}

      await scrapePage.goto(PROMO_URL, { waitUntil: 'domcontentloaded', timeout: 90000 });
      await sleep(4000);
      await dismissFlipkartOverlays(scrapePage);

      this.log('info', 'Collecting Opted-In offer cards from Flipkart...');
      const offers = await collectOfferRows(scrapePage);
      const totalOffers = offers.length;
      this.log('info', `Found ${totalOffers} Opted-In ongoing offer(s) on Flipkart Seller Hub!`);

      if (totalOffers === 0) {
        this.log('info', 'No ongoing opted-in offers found today.');
        await marketplaceAuth.persistSession('flipkart', scrapePage, { method: 'cookies' }).catch(() => {});
        await db.query(`UPDATE scrape_jobs SET status = 'success', total_offers = 0, processed = 0, finished_at = now() WHERE id = $1`, [this.currentJobId]);
        this.emit('progress', { processed: 0, total: 0, currentOffer: 'None', listingsSaved: 0, percent: 100 });
        this.emit('complete', { totalOffers: 0, totalListings: 0, jobId: this.currentJobId });
        return;
      }

      // Update offer queue in DB
      await db.query(
        `UPDATE scrape_jobs SET offer_queue = $1::jsonb, total_offers = $2 WHERE id = $3`,
        [JSON.stringify(offers.map((o, i) => ({ i, offerId: o.offerId, title: o.title }))), totalOffers, this.currentJobId]
      );

      // Skip offers already done today if skipToday enabled
      let remainingOffers = offers;
      let alreadyDone = 0;
      if (skipToday) {
        const doneRes = await db.query(`SELECT DISTINCT offer_id FROM offer_listings WHERE scrape_date = $1`, [today]);
        const doneSet = new Set(doneRes.rows.map((r) => r.offer_id));
        remainingOffers = offers.filter((o) => !doneSet.has(o.offerId));
        alreadyDone = totalOffers - remainingOffers.length;
        if (alreadyDone > 0) {
          this.log('info', `Resume check: ${alreadyDone} offer(s) already scraped today — skipping duplicate work.`);
          await db.query(`UPDATE scrape_jobs SET processed = $1 WHERE id = $2`, [alreadyDone, this.currentJobId]);
        }
      }

      if (maxOffers > 0 && remainingOffers.length > maxOffers) {
        remainingOffers = remainingOffers.slice(0, maxOffers);
        this.log('info', `Capping run to ${maxOffers} offer(s) as requested.`);
      }

      let totalListingsScraped = 0;
      const downloadedAt = new Date().toISOString();

      for (let idx = 0; idx < remainingOffers.length; idx++) {
        if (this.shouldAbort) {
          this.log('warn', 'Scrape aborted by user.');
          break;
        }

        const offer = remainingOffers[idx];
        const currentNum = alreadyDone + idx + 1;
        const percent = Math.round((currentNum / totalOffers) * 100);

        this.log('info', `[${currentNum}/${totalOffers}] Scraping: ${offer.offerId} - "${offer.title || 'Untitled'}"`);
        this.emit('progress', {
          processed: currentNum,
          total: totalOffers,
          currentOffer: offer.title || offer.offerId,
          listingsSaved: totalListingsScraped,
          percent
        });

        try {
          const { listings, offerId: resolvedId } = await scrapeOfferDetails(scrapePage, {
            rowIndex: offer.rowIndex,
            offerId: offer.offerId,
            shouldAbort: () => this.shouldAbort,
          });

          const finalOfferId = resolvedId || offer.offerId;
          const count = listings ? listings.length : 0;
          totalListingsScraped += count;

          const offerForDb = { ...offer, offerId: finalOfferId };

          // Stage data on local PC first — kept safe until confirmed pushed to DB
          const staged = stagingManager.stageOfferData(offerForDb.offerId, this.currentJobId, offerForDb, listings);

          // Upsert offer + listings transaction into PostgreSQL
          await db.withTransaction(async (client) => {
            // Upsert offer
            await client.query(
              `INSERT INTO offers (
                 offer_id, title, offer_type, status, discount_text, discount_pct,
                 start_date, end_date, last_scraped_at, last_job_id, raw_meta
               ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now(), $9, $10::jsonb)
               ON CONFLICT (offer_id) DO UPDATE SET
                 title = COALESCE(EXCLUDED.title, offers.title),
                 offer_type = COALESCE(EXCLUDED.offer_type, offers.offer_type),
                 status = COALESCE(EXCLUDED.status, offers.status),
                 discount_text = COALESCE(EXCLUDED.discount_text, offers.discount_text),
                 discount_pct = COALESCE(EXCLUDED.discount_pct, offers.discount_pct),
                 start_date = COALESCE(EXCLUDED.start_date, offers.start_date),
                 end_date = COALESCE(EXCLUDED.end_date, offers.end_date),
                 last_scraped_at = now(),
                 last_job_id = EXCLUDED.last_job_id,
                 raw_meta = EXCLUDED.raw_meta`,
              [
                offerForDb.offerId,
                offerForDb.title,
                offerForDb.offerType,
                offerForDb.status || offerForDb.state || null,
                offerForDb.discountText || null,
                offerForDb.discountPct ?? null,
                offerForDb.startDate || null,
                offerForDb.endDate || null,
                this.currentJobId,
                JSON.stringify(offerForDb.rawMeta || {}),
              ]
            );

            // Deduplicate listings before chunking to prevent ON CONFLICT DO UPDATE batch collisions
            const seenKeys = new Set();
            const uniqueListings = [];
            for (const row of (listings || [])) {
              const sku = row.sku || 'UNKNOWN';
              const lid = row.listing_id || row.fsn || `sku:${sku}`;
              const key = `${lid}|${sku}`;
              if (!seenKeys.has(key)) {
                seenKeys.add(key);
                uniqueListings.push(row);
              }
            }

            // Upsert listings in chunks
            if (uniqueListings.length > 0) {
              const CHUNK = 50;
              for (let c = 0; c < uniqueListings.length; c += CHUNK) {
                const chunk = uniqueListings.slice(c, c + CHUNK);

                // offer_listings
                const vals1 = [];
                const p1 = [];
                let i1 = 1;
                for (const row of chunk) {
                  const sku = row.sku || 'UNKNOWN';
                  const listingId = row.listing_id || row.fsn || `sku:${sku}`;
                  vals1.push(`($${i1++},$${i1++},$${i1++},$${i1++},$${i1++},$${i1++},$${i1++},$${i1++},$${i1++},$${i1++},$${i1++}::jsonb)`);
                  p1.push(offerForDb.offerId, today, downloadedAt, this.currentJobId, listingId, row.fsn, sku, row.mrp, row.selling_price, row.benchmark_price, JSON.stringify(row.raw_row || {}));
                }
                await client.query(
                  `INSERT INTO offer_listings (offer_id, scrape_date, downloaded_at, job_id, listing_id, fsn, sku, mrp, selling_price, benchmark_price, raw_row)
                   VALUES ${vals1.join(',')}
                   ON CONFLICT (offer_id, listing_id, scrape_date) DO UPDATE SET
                     downloaded_at = EXCLUDED.downloaded_at,
                     job_id = EXCLUDED.job_id,
                     fsn = EXCLUDED.fsn,
                     sku = EXCLUDED.sku,
                     mrp = EXCLUDED.mrp,
                     selling_price = EXCLUDED.selling_price,
                     benchmark_price = EXCLUDED.benchmark_price,
                     raw_row = EXCLUDED.raw_row`,
                  p1
                );

                // sku_eligibility_daily
                const vals2 = [];
                const p2 = [];
                let i2 = 1;
                for (const row of chunk) {
                  const sku = row.sku || 'UNKNOWN';
                  const listingId = row.listing_id || row.fsn || `sku:${sku}`;
                  vals2.push(`($${i2++},$${i2++},$${i2++},$${i2++},$${i2++},$${i2++},$${i2++},$${i2++},$${i2++},$${i2++},$${i2++},$${i2++},$${i2++},$${i2++},$${i2++})`);
                  p2.push(today, offerForDb.offerId, listingId, row.fsn, sku, offerForDb.title, offerForDb.status, offerForDb.offerType, offerForDb.discountText, offerForDb.startDate, offerForDb.endDate, row.mrp, row.selling_price, row.benchmark_price, downloadedAt);
                }
                await client.query(
                  `INSERT INTO sku_eligibility_daily (scrape_date, offer_id, listing_id, fsn, sku, offer_title, offer_status, offer_type, discount_text, offer_start, offer_end, mrp, selling_price, benchmark_price, downloaded_at)
                   VALUES ${vals2.join(',')}
                   ON CONFLICT (scrape_date, offer_id, sku, listing_id) DO UPDATE SET
                     fsn = EXCLUDED.fsn,
                     offer_title = EXCLUDED.offer_title,
                     offer_status = EXCLUDED.offer_status,
                     mrp = EXCLUDED.mrp,
                     selling_price = EXCLUDED.selling_price,
                     benchmark_price = EXCLUDED.benchmark_price,
                     downloaded_at = EXCLUDED.downloaded_at`,
                  p2
                );

                // listing_first_seen
                const vals3 = [];
                const p3 = [];
                let i3 = 1;
                for (const row of chunk) {
                  const sku = row.sku || 'UNKNOWN';
                  const listingId = row.listing_id || row.fsn || `sku:${sku}`;
                  vals3.push(`($${i3++},$${i3++},$${i3++},$${i3++},$${i3++},$${i3++})`);
                  p3.push(offerForDb.offerId, listingId, row.fsn, sku, today, this.currentJobId);
                }
                await client.query(
                  `INSERT INTO listing_first_seen (offer_id, listing_id, fsn, sku, first_seen_on, first_job_id)
                   VALUES ${vals3.join(',')}
                   ON CONFLICT (offer_id, listing_id) DO NOTHING`,
                  p3
                );
              }
            }
          });

          // Confirmed committed in PostgreSQL: safely remove staging file from PC
          stagingManager.commitOfferStaging(staged.jsonPath, staged.csvPath);

          await db.query(`UPDATE scrape_jobs SET processed = $1 WHERE id = $2`, [currentNum, this.currentJobId]);
          this.log('info', `Saved ${count} listing(s) for offer ${offer.offerId} to database (local staging removed).`);
        } catch (err) {
          this.log('error', `Failed offer ${offer.offerId}: ${err.message}`);
        }

        try { cleanupDownloadDir(); } catch (_) {}
        await sleep(offerDelayMs);
      }

      // Refresh rolling Flipkart cookies at completion so long-term session stays alive.
      await marketplaceAuth.persistSession('flipkart', scrapePage, { method: 'cookies' }).catch(() => {});

      if (this.shouldAbort) {
        if (this.currentJobId) {
          await db.query(`UPDATE scrape_jobs SET status = 'cancelled', finished_at = now() WHERE id = $1`, [this.currentJobId]).catch(() => {});
        }
        this.log('warn', 'Offer scrape aborted before completion.');
        return;
      }

      // 5. Automatically synchronize catalog into unique_listings for Price Scraper!
      this.log('info', 'Synchronizing unique listings catalog for Price Scraper...');
      const syncRes = await db.query(`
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
      this.log('info', `Catalog synced! ${syncRes.rowCount || 0} listings updated in unique_listings.`);

      if (typeof db.forTarget === 'function') {
        const priceDb = db.forTarget('price');
        const isSplitPriceDb =
          priceDb &&
          priceDb !== db &&
          (typeof db.resolveTargetDatabaseUrl !== 'function' ||
            db.resolveTargetDatabaseUrl('price') !== db.resolveTargetDatabaseUrl('primary') ||
            (typeof db.getTransportState === 'function' && db.getTransportState().transport === 'relay'));
        if (isSplitPriceDb) {
          try {
            const catRes = await db.query(`
              SELECT DISTINCT ON (listing_id)
                listing_id, fsn, sku, scrape_date
              FROM offer_listings
              WHERE listing_id IS NOT NULL AND btrim(listing_id) <> ''
                AND fsn IS NOT NULL AND btrim(fsn) <> ''
              ORDER BY listing_id, scrape_date DESC
            `);
            const rows = catRes.rows || [];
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
            this.log('info', `Catalog replicated to split Price DB (${rows.length} listings).`);
          } catch (repErr) {
            this.log('warn', `Price DB catalog replication skipped: ${formatErrorMessage(repErr)}`);
          }
        }
      }

      // 6. Complete Scrape Job
      await db.query(
        `UPDATE scrape_jobs SET status = 'success', processed = $1, finished_at = now() WHERE id = $2`,
        [totalOffers, this.currentJobId]
      );

      const durationSec = Math.round((Date.now() - startTime) / 1000);
      this.log('info', `Offer scraping completed in ${durationSec}s! Total Offers: ${totalOffers}, Total Listings: ${totalListingsScraped}`);

      this.emit('progress', {
        processed: totalOffers,
        total: totalOffers,
        currentOffer: 'Complete',
        listingsSaved: totalListingsScraped,
        percent: 100
      });
      this.emit('complete', {
        totalOffers,
        totalListings: totalListingsScraped,
        jobId: this.currentJobId,
        durationSec
      });

    } catch (err) {
      const errMsg = formatErrorMessage(err);
      this.log('error', `Offer Scraper Fatal Error: ${errMsg}`);
      if (this.currentJobId) {
        const finalStatus = (this.shouldAbort || /aborted|closed by user/i.test(errMsg)) ? 'cancelled' : 'failed';
        await db.query(`UPDATE scrape_jobs SET status = $1, error_message = $2, finished_at = now() WHERE id = $3`, [finalStatus, errMsg, this.currentJobId]).catch(() => {});
      }
      this.emit('error', err);
    } finally {
      if (this._runSeq === myRunSeq) {
        if (this.activeBrowser) {
          await browserService.closeResilientBrowser(this.activeBrowser).catch(() => {});
          this.activeBrowser = null;
        }
        try { cleanupDownloadDir(); } catch (_) {}
        this.isRunning = false;
        this.currentJobId = null;
      }
    }
  }
}

module.exports = new OfferWorker();
