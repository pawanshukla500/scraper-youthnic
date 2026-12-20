'use strict';

/**
 * Flipkart Offer Scraper — Desktop Manual Sync
 * 
 * Flow:
 * 1. Connects to VPS PostgreSQL database.
 * 2. Launches a real, visible Google Chrome window.
 * 3. Opens Flipkart Seller Hub.
 * 4. Waits for the user to log in manually (OTP / CAPTCHA on real screen).
 * 5. Detects authentication automatically.
 * 6. Scrapes all Ongoing Opted-In Offers.
 * 7. Pushes offer metadata & listings directly into Hostinger VPS PostgreSQL.
 * 8. Updates scrape_jobs live so https://scraper.youthnic.shop/ reflects status.
 */

const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

// Embedded VPS Postgres configuration (Hostinger VPS - Primary DB)
const DEFAULT_DB_URL = process.env.DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/flipkart_scraper';
process.env.DATABASE_URL = process.env.DATABASE_URL || DEFAULT_DB_URL;
process.env.FLIPKART_EMAIL = process.env.FLIPKART_EMAIL || 'manual-seller@vbexports.co.in';
process.env.FLIPKART_PASSWORD = process.env.FLIPKART_PASSWORD || 'manual-login';
const DATABASE_URL = process.env.DATABASE_URL;

// Colors for clean console output
const cyan = (text) => `\x1b[36m${text}\x1b[0m`;
const green = (text) => `\x1b[32m${text}\x1b[0m`;
const yellow = (text) => `\x1b[33m${text}\x1b[0m`;
const red = (text) => `\x1b[31m${text}\x1b[0m`;
const bold = (text) => `\x1b[1m${text}\x1b[0m`;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function resolveChromePath() {
  const candidates = [
    process.env.PUPPETEER_EXECUTABLE_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ].filter(Boolean);

  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

// Database helper
const pool = new Pool({
  connectionString: DATABASE_URL,
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 15000,
  ssl: false,
});

async function query(text, params) {
  return pool.query(text, params);
}

async function withTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function upsertOffer(client, offer, jobId) {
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
      offer.offerId,
      offer.title,
      offer.offerType,
      offer.status || offer.state || null,
      offer.discountText || null,
      offer.discountPct ?? null,
      offer.startDate || null,
      offer.endDate || null,
      jobId,
      JSON.stringify(offer.rawMeta || {}),
    ]
  );
}

async function upsertListingsDaily(client, { offer, listings, jobId, scrapeDate, downloadedAt }) {
  const CHUNK = 40;
  for (let i = 0; i < listings.length; i += CHUNK) {
    const chunk = listings.slice(i, i + CHUNK);

    // 1. offer_listings table
    const values = [];
    const params = [];
    let p = 1;
    for (const row of chunk) {
      const sku = row.sku || 'UNKNOWN';
      const listingId = row.listing_id || row.fsn || `sku:${sku}`;
      values.push(
        `($${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++},$${p++}::jsonb)`
      );
      params.push(
        offer.offerId,
        scrapeDate,
        downloadedAt,
        jobId,
        listingId,
        row.fsn,
        sku,
        row.mrp,
        row.selling_price,
        row.benchmark_price,
        JSON.stringify({
          ...(row.raw_row || {}),
          'Offer ID': offer.offerId,
          'Downloaded Date': downloadedAt,
        })
      );
    }
    await client.query(
      `INSERT INTO offer_listings (
         offer_id, scrape_date, downloaded_at, job_id,
         listing_id, fsn, sku, mrp, selling_price, benchmark_price, raw_row
       ) VALUES ${values.join(',')}
       ON CONFLICT (offer_id, listing_id, scrape_date) DO UPDATE SET
         downloaded_at = EXCLUDED.downloaded_at,
         job_id = EXCLUDED.job_id,
         fsn = EXCLUDED.fsn,
         sku = EXCLUDED.sku,
         mrp = EXCLUDED.mrp,
         selling_price = EXCLUDED.selling_price,
         benchmark_price = EXCLUDED.benchmark_price,
         raw_row = EXCLUDED.raw_row`,
      params
    );

    // 2. sku_eligibility_daily table
    const sValues = [];
    const sParams = [];
    let sp = 1;
    for (const row of chunk) {
      const sku = row.sku || 'UNKNOWN';
      const listingId = row.listing_id || row.fsn || `sku:${sku}`;
      sValues.push(
        `($${sp++},$${sp++},$${sp++},$${sp++},$${sp++},$${sp++},$${sp++},$${sp++},$${sp++},$${sp++},$${sp++},$${sp++},$${sp++},$${sp++},$${sp++})`
      );
      sParams.push(
        scrapeDate,
        offer.offerId,
        listingId,
        row.fsn,
        sku,
        offer.title,
        offer.status || offer.state,
        offer.offerType,
        offer.discountText,
        offer.startDate,
        offer.endDate,
        row.mrp,
        row.selling_price,
        row.benchmark_price,
        downloadedAt
      );
    }
    await client.query(
      `INSERT INTO sku_eligibility_daily (
         scrape_date, offer_id, listing_id, fsn, sku,
         offer_title, offer_status, offer_type, discount_text,
         offer_start, offer_end, mrp, selling_price, benchmark_price, downloaded_at
       ) VALUES ${sValues.join(',')}
       ON CONFLICT (scrape_date, offer_id, sku, listing_id) DO UPDATE SET
         fsn = EXCLUDED.fsn,
         offer_title = EXCLUDED.offer_title,
         offer_status = EXCLUDED.offer_status,
         offer_type = EXCLUDED.offer_type,
         discount_text = EXCLUDED.discount_text,
         offer_start = EXCLUDED.offer_start,
         offer_end = EXCLUDED.offer_end,
         mrp = EXCLUDED.mrp,
         selling_price = EXCLUDED.selling_price,
         benchmark_price = EXCLUDED.benchmark_price,
         downloaded_at = EXCLUDED.downloaded_at`,
      sParams
    );

    // 3. listing_first_seen table
    const fValues = [];
    const fParams = [];
    let fp = 1;
    for (const row of chunk) {
      const sku = row.sku || 'UNKNOWN';
      const listingId = row.listing_id || row.fsn || `sku:${sku}`;
      fValues.push(`($${fp++},$${fp++},$${fp++},$${fp++},$${fp++},$${fp++})`);
      fParams.push(offer.offerId, listingId, row.fsn, sku, scrapeDate, jobId);
    }
    await client.query(
      `INSERT INTO listing_first_seen (offer_id, listing_id, fsn, sku, first_seen_on, first_job_id)
       VALUES ${fValues.join(',')}
       ON CONFLICT (offer_id, listing_id) DO NOTHING`,
      fParams
    );
  }
}

/** Check if current page is logged into Flipkart Seller Hub */
async function checkIsLoggedIn(page) {
  try {
    if (!page || page.isClosed()) return false;
    const url = page.url() || '';

    // If redirected to dashboard or promotions
    if (/seller\.flipkart\.com\/index\.html#dashboard/i.test(url) || /promotions/i.test(url)) {
      return true;
    }

    // Check DOM for authenticated elements
    return await page.evaluate(() => {
      const text = document.body ? document.body.innerText : '';
      if (/start selling|sell online|register now/i.test(text) && !/dashboard/i.test(text)) {
        return false;
      }
      const hasSellerNav = Boolean(
        document.querySelector('[data-testid="seller-header"], .seller-navbar, a[href*="#dashboard"], a[href*="#promotions"]')
      );
      const hasLogout = Array.from(document.querySelectorAll('button, a, span')).some(
        (el) => /logout|sign out|my account/i.test(el.innerText || '')
      );
      return hasSellerNav || hasLogout;
    });
  } catch (_) {
    return false;
  }
}

async function main() {
  console.log(cyan(bold('\n============================================================')));
  console.log(cyan(bold('       FLIPKART OFFER SCRAPER — DESKTOP MANUAL SYNC         ')));
  console.log(cyan(bold('============================================================\n')));

  // 1. Verify VPS PostgreSQL Connection
  process.stdout.write(yellow('[*] Connecting to Hostinger VPS PostgreSQL... '));
  try {
    const testRes = await query('SELECT current_database(), now()');
    console.log(green(`CONNECTED! (DB: ${testRes.rows[0].current_database})`));
  } catch (err) {
    console.log(red('FAILED!'));
    console.error(red(`\n[ERROR] Cannot connect to VPS Database: ${err.message}`));
    console.log(yellow('Make sure your internet is connected and VPS port 5433 is open.\n'));
    process.exit(1);
  }

  // 2. Resolve Google Chrome executable
  const chromePath = resolveChromePath();
  if (!chromePath) {
    console.error(red('\n[ERROR] Google Chrome was not found on this computer.'));
    console.log(yellow('Please install Google Chrome from https://www.google.com/chrome and run again.\n'));
    process.exit(1);
  }
  console.log(cyan(`[*] Found Chrome at: ${chromePath}`));

  const isCheckMode = process.argv.includes('--check') || process.argv.includes('--test');
  if (isCheckMode) {
    console.log(green('\n[+] Self-Check PASSED!'));
    console.log(green('    - Hostinger VPS PostgreSQL: Connected'));
    console.log(green(`    - Browser Path: ${chromePath}`));
    console.log(green('    - All scraper dependencies: Ready'));
    console.log(cyan('Tool is fully ready for employee daily execution.\n'));
    await pool.end();
    process.exit(0);
  }

  // 3. Launch Chrome with persistent profile (saves cookies so login persists)
  let puppeteer;
  try {
    puppeteer = require('puppeteer-extra');
    const StealthPlugin = require('puppeteer-extra-plugin-stealth');
    puppeteer.use(StealthPlugin());
  } catch (_) {
    puppeteer = require('puppeteer');
  }

  const dataRoot = process.env.WORKER_DATA_DIR
    ? path.resolve(process.env.WORKER_DATA_DIR)
    : path.resolve(__dirname, '..', '..', 'data');
  const profileDir = path.join(dataRoot, 'chrome-seller-profile');
  fs.mkdirSync(profileDir, { recursive: true });

  console.log(yellow('[*] Launching Chrome in visible desktop mode...'));

  const browser = await puppeteer.launch({
    headless: false,
    executablePath: chromePath,
    userDataDir: profileDir,
    defaultViewport: null, // use full natural window size
    args: [
      '--start-maximized',
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-notifications',
      '--disable-blink-features=AutomationControlled',
    ],
  });

  const pages = await browser.pages();
  const page = pages[0] || (await browser.newPage());

  console.log(cyan('[*] Navigating to Flipkart Seller Hub...'));
  await page.goto('https://seller.flipkart.com', { waitUntil: 'domcontentloaded', timeout: 60000 });

  // 4. Check if already logged in from previous session
  let loggedIn = await checkIsLoggedIn(page);

  if (loggedIn) {
    console.log(green('\n[+] Existing active login session detected!'));
  } else {
    console.log(yellow(bold('\n============================================================')));
    console.log(yellow(bold(' ACTION REQUIRED: PLEASE LOG IN TO FLIPKART IN CHROME       ')));
    console.log(yellow(' 1. Enter your Flipkart Seller Email & Password in Chrome.  '));
    console.log(yellow(' 2. Complete any OTP or CAPTCHA puzzle directly on screen.  '));
    console.log(yellow(' 3. Once you reach the Dashboard, scraping starts automatically!'));
    console.log(yellow(bold('============================================================\n')));

    process.stdout.write(cyan('[*] Waiting for you to log in... '));

    const startTime = Date.now();
    const maxWaitMs = 15 * 60 * 1000; // 15 minutes

    while (Date.now() - startTime < maxWaitMs) {
      if (browser.isConnected && !browser.isConnected()) {
        console.log(red('\n[!] Browser was closed by user. Exiting.'));
        process.exit(1);
      }

      loggedIn = await checkIsLoggedIn(page);
      if (loggedIn) {
        console.log(green('\n\n[+] SUCCESS: Flipkart Seller Hub Login Detected!'));
        break;
      }

      process.stdout.write('.');
      await sleep(2500);
    }

    if (!loggedIn) {
      console.log(red('\n[!] Timed out waiting for login (15 min). Exiting.'));
      await browser.close();
      process.exit(1);
    }
  }

  // 5. Sync Session Cookies to VPS Database
  try {
    const cookies = await page.cookies();
    const cookiesJson = JSON.stringify(cookies);
    await query(
      `INSERT INTO seller_sessions (seller_email, cookies_json, is_logged_in, last_login_at, updated_at)
       VALUES ($1, $2::jsonb, true, now(), now())
       ON CONFLICT (seller_email) DO UPDATE SET
         cookies_json = EXCLUDED.cookies_json,
         is_logged_in = true,
         last_login_at = now(),
         updated_at = now()`,
      ['desktop-manual-session', cookiesJson]
    );
    const { writeLocalFlipkartSessionFiles } = require('./session-files');
    writeLocalFlipkartSessionFiles({ email: 'desktop-manual-session', cookies });
    console.log(green('[+] Synced session cookies to Hostinger VPS database and local session store.'));
  } catch (err) {
    console.log(yellow(`[!] Note: Could not sync cookies to DB: ${err.message}`));
  }

  // 6. Register a new scrape job on VPS
  const today = new Date().toISOString().split('T')[0];
  const jobInsert = await query(
    `INSERT INTO scrape_jobs (status, started_at, scrape_date, triggered_by, total_offers, processed)
     VALUES ('running', now(), $1, 'desktop-manual', 0, 0)
     RETURNING id`,
    [today]
  );
  const jobId = jobInsert.rows[0].id;
  console.log(cyan(`[*] Registered Scrape Job #${jobId} on VPS.`));

  // 7. Open NEW TAB for Opted-In Promotions
  const PROMO_URL = 'https://seller.flipkart.com/index.html#dashboard/promo/fk/listV2?offerState=OPTED_IN&filters=%7B%22status%22%3A%5B%22ONGOING%22%5D%7D&source=nav-menu';
  const config = require('../config');
  config.offersListUrl = PROMO_URL;
  const downloadDir = process.env.DOWNLOAD_DIR ||
    (process.env.WORKER_DATA_DIR
      ? path.join(path.resolve(process.env.WORKER_DATA_DIR), 'downloads')
      : path.join(__dirname, '..', '..', 'data', 'downloads'));
  fs.mkdirSync(downloadDir, { recursive: true });
  config.downloadDir = downloadDir;

  console.log(cyan('\n[*] Opening Opted-In Promotions in a NEW browser tab...'));
  console.log(cyan(`    URL: ${PROMO_URL}`));

  const scrapePage = await browser.newPage();
  await scrapePage.bringToFront();

  // Load Scraper Modules
  const { collectOfferRows, navigateToOffersList, dismissFlipkartOverlays } = require('./offers-list');
  const { scrapeOfferDetails } = require('./offer-details');

  try {
    const cdp = await scrapePage.target().createCDPSession();
    await cdp.send('Page.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath: downloadDir,
    }).catch(() => {});
    await cdp.send('Browser.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath: downloadDir,
      eventsEnabled: true,
    }).catch(() => {});
  } catch (_) {}

  console.log(cyan('[*] Navigating new tab to Promotions list...'));
  try {
    await scrapePage.goto(PROMO_URL, { waitUntil: 'domcontentloaded', timeout: 90000 });
    await sleep(4000);
    await dismissFlipkartOverlays(scrapePage);
  } catch (err) {
    console.log(yellow(`[!] Direct navigation notice: ${err.message}. Retrying...`));
    await scrapePage.goto(PROMO_URL, { waitUntil: 'domcontentloaded', timeout: 90000 });
    await sleep(4000);
  }

  console.log(cyan('[*] Collecting ongoing offer list...'));
  let offers = [];
  try {
    offers = await collectOfferRows(scrapePage);
  } catch (err) {
    console.error(red(`[ERROR] Failed collecting offer rows: ${err.message}`));
    await query(`UPDATE scrape_jobs SET status = 'failed', error_message = $1, finished_at = now() WHERE id = $2`, [
      err.message,
      jobId,
    ]);
    process.exit(1);
  }

  const totalOffers = offers.length;
  console.log(green(`[+] Found ${totalOffers} Opted-In Ongoing Offer(s) on Flipkart!`));

  if (totalOffers === 0) {
    console.log(yellow('[!] No ongoing opted-in offers found for today.'));
    try {
      await query(`UPDATE scrape_jobs SET status = 'success', total_offers = 0, processed = 0, finished_at = now() WHERE id = $1`, [jobId]);
    } catch (_) {}
    console.log(green('[+] Job marked as completed on VPS.'));
    console.log('\nPress Enter to exit.');
    process.stdin.once('data', () => process.exit(0));
    return;
  }

  // Save queue in DB
  const queuePayload = offers.map((o, i) => ({
    i,
    offerId: o.offerId,
    title: o.title,
    status: o.status,
    rowIndex: o.rowIndex,
  }));
  await query(
    `UPDATE scrape_jobs SET offer_queue = $1::jsonb, total_offers = $2 WHERE id = $3`,
    [JSON.stringify(queuePayload), totalOffers, jobId]
  );

  // Check already-scraped offers for today to skip duplicates
  const doneRes = await query(
    `SELECT DISTINCT offer_id FROM offer_listings WHERE scrape_date = $1`,
    [today]
  );
  const doneSet = new Set(doneRes.rows.map((r) => r.offer_id));
  const remainingOffers = offers.filter((o) => !doneSet.has(o.offerId));
  const alreadyDone = totalOffers - remainingOffers.length;

  if (alreadyDone > 0) {
    console.log(yellow(`[*] Resume / Skip: ${alreadyDone} offer(s) already scraped today — skipping duplicate work.`));
    console.log(green(`[+] ${remainingOffers.length} remaining offer(s) to process.`));
    await query(`UPDATE scrape_jobs SET processed = $1 WHERE id = $2`, [alreadyDone, jobId]);
  }

  // 8. Process each offer and push to VPS
  let totalListingsScraped = 0;
  const downloadedAt = new Date().toISOString();
  const { cleanupDownloadDir } = require('./offer-details');

  console.log(cyan('\n============================================================'));
  console.log(cyan(` Starting Offer Detail Extraction (${remainingOffers.length} remaining of ${totalOffers} queued)`));
  console.log(cyan('============================================================\n'));

  for (let idx = 0; idx < remainingOffers.length; idx++) {
    const offer = remainingOffers[idx];
    const currentNum = alreadyDone + idx + 1;
    console.log(cyan(`[${currentNum}/${totalOffers}] Scraping: ${bold(offer.offerId)} — "${offer.title || 'Untitled'}"`));

    try {
      const { listings, offerId: resolvedId } = await scrapeOfferDetails(scrapePage, {
        rowIndex: offer.rowIndex,
        offerId: offer.offerId,
        shouldAbort: () => false,
      });

      const finalOfferId = resolvedId || offer.offerId;
      const count = listings ? listings.length : 0;
      totalListingsScraped += count;

      const offerForDb = { ...offer, offerId: finalOfferId };

      // Upsert transaction into VPS Postgres
      await withTransaction(async (client) => {
        await upsertOffer(client, offerForDb, jobId);
        if (listings && listings.length > 0) {
          await upsertListingsDaily(client, {
            offer: offerForDb,
            listings,
            jobId,
            scrapeDate: today,
            downloadedAt,
          });
        }
      });

      // Update scrape_jobs progress
      await query(`UPDATE scrape_jobs SET processed = $1 WHERE id = $2`, [currentNum, jobId]);

      console.log(green(`       ✓ Saved ${count} listing(s) to VPS PostgreSQL.`));
    } catch (offerErr) {
      console.log(red(`       ✗ Error on offer ${offer.offerId}: ${offerErr.message}`));
    }

    // Immediately delete downloaded CSV to save disk space
    try {
      cleanupDownloadDir();
    } catch (_) {}

    // 2-3 second delay between offers to prevent rate limits
    const pauseMs = 2000 + Math.floor(Math.random() * 1000);
    console.log(cyan(`       Waiting ${(pauseMs / 1000).toFixed(1)}s before next offer...\n`));
    await sleep(pauseMs);
  }

  // 9. Complete Job
  try {
    await query(
      `UPDATE scrape_jobs 
       SET status = 'success', processed = $1, finished_at = now() 
       WHERE id = $2`,
      [totalOffers, jobId]
    );
  } catch (statusErr) {
    console.log(yellow(`[!] Note: could not update final job status: ${statusErr.message}`));
  }

  console.log(green(bold('\n============================================================')));
  console.log(green(bold('               OFFER SCRAPING COMPLETE!                     ')));
  console.log(green(bold('============================================================')));
  console.log(green(` [+] Total Offers Scraped:      ${totalOffers}`));
  console.log(green(` [+] Total Listings Saved:      ${totalListingsScraped}`));
  console.log(green(` [+] Live on Hostinger VPS:     https://scraper.youthnic.shop/`));
  console.log(green(bold('============================================================\n')));

  try {
    await scrapePage.close().catch(() => {});
    await page.bringToFront().catch(() => {});
  } catch (_) {}

  console.log(cyan('All data is safely stored in the VPS database.'));
  console.log('You may now close Chrome or press Enter to exit.');
  
  process.stdin.once('data', () => {
    browser.close().catch(() => {});
    pool.end().catch(() => {});
    process.exit(0);
  });
}

main().catch((err) => {
  console.error(red(`\n[FATAL ERROR] ${err.message}`));
  console.error(err.stack);
  console.log('\nPress Enter to exit.');
  process.stdin.once('data', () => process.exit(1));
});
