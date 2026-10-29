'use strict';

/**
 * Selling-price scrape via Chromium → price DB (local Hostinger Postgres or PRICE_DATABASE_URL).
 * Processes listings in batches: scrape → flush → optional office sync → next batch.
 */

const config = require('../config');
const priceDb = require('../db/priceDb');
const logger = require('../utils/logger');
const otpBus = require('../utils/otp-bus');
const { syncUniqueListingsFromOffers } = require('./sync-unique-listings');
const {
  syncCatalogLocalToNeon,
  syncPricesNeonToLocal,
} = require('./sync-price-db');
const {
  PriceBrowserSession,
  fetchSellingPrice,
  workerPauseMs,
  sleep,
} = require('./selling-price');
const { pricePhone, ensurePriceSessionSchema } = require('./flipkart-login');

const PRICE_BATCH_SIZE = Math.max(
  10,
  Math.min(200, Number(process.env.PRICE_BATCH_SIZE || config.priceBatchSize || 80))
);

function dbLabel() {
  return priceDb.isRemote ? 'remote price DB' : 'local Hostinger Postgres';
}

function isTransientPriceError(result) {
  const err = String(result?.error || '');
  return (
    !result?.ok &&
    /SHORT_BODY|HTTP529|HTTP50[23]|TIMEOUT|Connection closed|Target closed|Session closed|detached|no_price_in_html|reading 'goto'|page unavailable/i.test(
      err
    )
  );
}

async function scrapeOneListing(row, session, pageIndex, { maxAttempts = 2 } = {}) {
  let last = { ok: false, status: 'error', error: 'ERR:unknown' };
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    last = await fetchSellingPrice(row.fsn, row.listing_id, session, pageIndex);
    if (last.ok) return last;
    if (last.status === 'unavailable') return last;
    if (!isTransientPriceError(last) || attempt === maxAttempts) return last;

    logger.warn(
      { listing_id: row.listing_id, attempt, error: last.error },
      'Price transient fail — retrying'
    );
    // Only restart the whole browser if the CDP connection is actually broken
    if (!session.browser || (typeof session.browser.isConnected === 'function' && !session.browser.isConnected())) {
      try {
        await session.restart(`retry_${attempt}:${last.error}`);
      } catch (_) {
        /* ignore */
      }
    }
    await sleep(600 + attempt * 500);
  }
  return last;
}

function priceWorkers() {
  // Read env at runtime so systemd/.env changes apply without stale config cache
  const n = Number(process.env.PRICE_WORKERS || config.priceWorkers || 4);
  return Math.max(1, Math.min(5, Number.isFinite(n) ? n : 4));
}

async function appendLog(jobId, level, message) {
  await priceDb.query(
    `INSERT INTO price_scrape_job_logs (job_id, level, message) VALUES ($1,$2,$3)`,
    [jobId, level, message]
  );
}

/** Multi-row upsert of scraped prices for one batch */
async function flushPriceBatch(jobId, scrapeDate, items) {
  if (!items.length) return { ok: 0, fail: 0 };

  const values = [];
  const params = [];
  let p = 1;
  let ok = 0;
  let fail = 0;

  for (const { row, result } of items) {
    if (result.ok) {
      ok += 1;
      // attempt_count reset to 0 on success
      values.push(`($${p++},$${p++},$${p++},'ok',NULL,$${p++},now(),0)`);
      params.push(row.listing_id, scrapeDate, result.price, jobId);
    } else {
      fail += 1;
      // attempt_count starts at 1 on insert; conflict path increments below
      values.push(`($${p++},$${p++},NULL,$${p++},$${p++},$${p++},now(),1)`);
      params.push(
        row.listing_id,
        scrapeDate,
        result.status || 'error',
        result.error || 'ERR',
        jobId
      );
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
    [items.length, ok, fail, jobId]
  );

  return { ok, fail };
}

async function scrapeBatch(batch, session, concurrency, getAbort) {
  const results = new Array(batch.length);
  let cursor = 0;
  let aborted = false;

  async function worker(workerId) {
    const pageIndex = workerId - 1;
    while (true) {
      if (aborted || (await getAbort())) {
        aborted = true;
        break;
      }
      const idx = cursor++;
      if (idx >= batch.length) break;
      const row = batch[idx];
      try {
        const result = await scrapeOneListing(row, session, pageIndex, { maxAttempts: 2 });
        results[idx] = { row, result };
      } catch (err) {
        results[idx] = {
          row,
          result: { ok: false, status: 'error', error: `ERR:${err.message}` },
        };
      }
      await sleep(workerPauseMs());
    }
  }

  await Promise.all(Array.from({ length: concurrency }, (_, i) => worker(i + 1)));
  return {
    aborted,
    items: results.filter(Boolean),
  };
}

async function runPriceScrape(jobId, { force = false, targetListings = null } = {}) {
  await priceDb.ensureSchema();
  const scrapeDate = new Date().toISOString().slice(0, 10);
  const concurrency = priceWorkers();
  const session = new PriceBrowserSession();
  const isUrgent = Array.isArray(targetListings) && targetListings.length > 0;

  await priceDb.query(
    `UPDATE price_scrape_jobs SET status = 'running', scrape_date = $1 WHERE id = $2`,
    [scrapeDate, jobId]
  );

  await appendLog(
    jobId,
    'info',
    `Price DB: ${dbLabel()} · batch=${PRICE_BATCH_SIZE}${isUrgent ? ' · ⚡ URGENT mode' : ''}`
  );

  if (isUrgent) {
    await appendLog(
      jobId,
      'info',
      `⚡ Urgent price scrape: targeting ${targetListings.length} listing(s) (catalog sync skipped)`
    );
  } else {
    try {
      await appendLog(jobId, 'info', 'Syncing unique listings from offer scrapes (office DB)…');
      const uniqueTotal = await syncUniqueListingsFromOffers();
      await appendLog(jobId, 'info', `Office catalog has ${uniqueTotal} unique Listing IDs`);
    } catch (err) {
      await appendLog(
        jobId,
        'warn',
        `Office catalog sync skipped (${err.message}) — using local catalog`
      );
    }

    try {
      const cat = await syncCatalogLocalToNeon();
      if (cat.skipped) {
        await appendLog(jobId, 'info', `Catalog sync to remote: skipped (${cat.reason})`);
      } else {
        await appendLog(jobId, 'info', `Catalog sync to remote: ${cat.total} listings`);
      }
    } catch (err) {
      await appendLog(jobId, 'warn', `Catalog sync failed: ${err.message}`);
    }
  }

  let aborted = false;
  const getAbort = async () => {
    const { rows } = await priceDb.query(`SELECT status FROM price_scrape_jobs WHERE id = $1`, [
      jobId,
    ]);
    return rows[0]?.status === 'cancelled';
  };

  async function loadPending(forceAll) {
    if (isUrgent) {
      const targetListingIds = targetListings.map((t) => t.listing_id).filter(Boolean);
      if (forceAll || !targetListingIds.length) {
        return targetListings;
      }
      const maxAttempts = priceDb.maxListingAttempts();
      const q = await priceDb.query(
        `SELECT u.listing_id, u.fsn, u.sku
         FROM unique_listings u
         LEFT JOIN listing_selling_prices p
           ON p.listing_id = u.listing_id AND p.price_date = $1
         WHERE u.listing_id = ANY($2::text[])
           AND (
             p.id IS NULL
             OR (
               p.selling_price IS NULL
               AND p.status IN ('error','unavailable')
               AND COALESCE(p.attempt_count, 0) < $3
             )
           )
         ORDER BY u.listing_id`,
        [scrapeDate, targetListingIds, maxAttempts]
      );
      return q.rows;
    }
    if (forceAll) {
      const q = await priceDb.query(
        `SELECT listing_id, fsn, sku FROM unique_listings ORDER BY listing_id`
      );
      return q.rows;
    }
    const maxAttempts = priceDb.maxListingAttempts();
    const q = await priceDb.query(
      `SELECT u.listing_id, u.fsn, u.sku
       FROM unique_listings u
       LEFT JOIN listing_selling_prices p
         ON p.listing_id = u.listing_id AND p.price_date = $1
       WHERE p.id IS NULL
          OR (
            p.selling_price IS NULL
            AND p.status IN ('error','unavailable')
            AND COALESCE(p.attempt_count, 0) < $2
          )
       ORDER BY u.listing_id`,
      [scrapeDate, maxAttempts]
    );
    return q.rows;
  }

  async function runPendingBatches(pendingRows, label) {
    const batchCount = Math.ceil(pendingRows.length / PRICE_BATCH_SIZE);
    const recycleEveryBatches = Math.max(
      5,
      Number(process.env.PRICE_RECYCLE_EVERY_BATCHES || 20)
    );

    for (let b = 0; b < batchCount; b++) {
      if (aborted || (await getAbort())) {
        aborted = true;
        break;
      }

      const start = b * PRICE_BATCH_SIZE;
      const batch = pendingRows.slice(start, start + PRICE_BATCH_SIZE);
      await appendLog(
        jobId,
        'info',
        `${label} batch ${b + 1}/${batchCount}: scraping ${batch.length} listings…`
      );

      let items = [];
      let batchAborted = false;
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          const result = await scrapeBatch(batch, session, concurrency, getAbort);
          items = result.items || [];
          batchAborted = Boolean(result.aborted);
          break;
        } catch (err) {
          const msg = String(err?.message || err);
          await appendLog(
            jobId,
            'warn',
            `${label} batch ${b + 1} crashed (try ${attempt}/2): ${msg.slice(0, 160)} — recycling browser`
          );
          try {
            await session.restart(`batch_crash_${b + 1}_${attempt}`);
          } catch (_) {
            /* ignore */
          }
          if (attempt === 2) {
            // Mark whole batch as transient errors so resume can retry later
            items = batch.map((row) => ({
              row,
              result: { ok: false, status: 'error', error: `ERR:BATCH_CRASH:${msg}`.slice(0, 180) },
            }));
          }
        }
      }
      if (batchAborted) aborted = true;

      const flushed = await flushPriceBatch(jobId, scrapeDate, items);
      await appendLog(
        jobId,
        'info',
        `${label} batch ${b + 1}/${batchCount} flushed → ${dbLabel()} (ok=${flushed.ok} fail=${flushed.fail})`
      );

      try {
        const sync = await syncPricesNeonToLocal();
        if (!sync.skipped) {
          await appendLog(
            jobId,
            'info',
            `${label} batch ${b + 1}: synced ${sync.priceUpserted || 0} row(s) → office DB`
          );
        }
      } catch (err) {
        await appendLog(jobId, 'warn', `Batch sync to office failed: ${err.message}`);
      }

      const { rows: prog } = await priceDb.query(
        `SELECT processed, total, ok_count, fail_count FROM price_scrape_jobs WHERE id = $1`,
        [jobId]
      );
      const p = prog[0];
      if (p) {
        await appendLog(
          jobId,
          'info',
          `Progress ${p.processed}/${p.total} (ok=${p.ok_count} fail=${p.fail_count})`
        );
      }

      if (!aborted && b + 1 < batchCount && (b + 1) % recycleEveryBatches === 0) {
        try {
          await session.restart(`after_batch_${b + 1}`);
        } catch (_) {
          /* ignore */
        }
      }
    }
  }

  let total = 0;
  try {
    let pending = await loadPending(force);
    total = pending.length;
    await priceDb.query(
      `UPDATE price_scrape_jobs SET total = $1, processed = 0, ok_count = 0, fail_count = 0 WHERE id = $2`,
      [total, jobId]
    );
    await appendLog(
      jobId,
      'info',
      `Scraping ${total} listing(s) · Chromium pages=${concurrency} · batches of ${PRICE_BATCH_SIZE} · mode=${isUrgent ? 'URGENT target list' : force ? 'FORCE all' : 'resume missing/error'}`
    );

    if (!total) {
      await priceDb.query(
        `UPDATE price_scrape_jobs
         SET status = 'success', processed = 0, finished_at = now()
         WHERE id = $1`,
        [jobId]
      );
      await appendLog(jobId, 'info', 'Nothing to scrape — all prices for today already filled');
      try {
        await syncPricesNeonToLocal();
      } catch (_) {
        /* ignore */
      }
      return { total: 0, ok: 0, fail: 0 };
    }

    try {
      await ensurePriceSessionSchema();
      const otpTimeoutMs = Number(process.env.PRICE_OTP_TIMEOUT_MS || 90 * 1000);
      const priceJobManager = require('../jobs/priceJobManager');
      session.setPreviewHandler((image) => {
        priceJobManager.setPreview(jobId, image);
      });
      await appendLog(
        jobId,
        'info',
        `Flipkart.com login check (phone ${await pricePhone()}) — if not found or skipped, scrape will proceed without login`
      );
      await session.start(concurrency, {
        onPreview: async (image) => priceJobManager.setPreview(jobId, image),
        onAwaitingOtp: async () => {
          await priceDb.query(
            `UPDATE price_scrape_jobs SET status = 'awaiting_otp' WHERE id = $1 AND status IN ('queued','running','awaiting_otp')`,
            [jobId]
          );
          await appendLog(
            jobId,
            'info',
            'OTP screen confirmed — enter SMS code or click "Proceed without login"'
          );
        },
        onLoginSkipped: async (reason) => {
          await priceDb.query(
            `UPDATE price_scrape_jobs SET status = 'running' WHERE id = $1 AND status = 'awaiting_otp'`,
            [jobId]
          );
          await appendLog(
            jobId,
            'warn',
            `Flipkart.com login not found / skipped (${reason}) — proceeding with price scraping without login`
          );
        },
        waitForOtp: async () => {
          try {
            const code = await otpBus.waitForOtp(jobId, otpTimeoutMs);
            await priceDb.query(
              `UPDATE price_scrape_jobs SET status = 'running' WHERE id = $1 AND status = 'awaiting_otp'`,
              [jobId]
            );
            if (code && String(code).trim().toUpperCase() === 'SKIP') {
              await appendLog(jobId, 'info', 'Login skipped by request — proceeding without login…');
              return 'SKIP';
            }
            await appendLog(jobId, 'info', 'OTP received — verifying Flipkart.com login…');
            return code;
          } catch (waitErr) {
            await priceDb.query(
              `UPDATE price_scrape_jobs SET status = 'running' WHERE id = $1 AND status = 'awaiting_otp'`,
              [jobId]
            );
            await appendLog(
              jobId,
              'warn',
              `OTP wait ended (${waitErr.message}) — proceeding without login`
            );
            return 'SKIP';
          }
        },
      });

      if (session.loggedIn) {
        await appendLog(
          jobId,
          'info',
          `Flipkart.com logged in · login tab kept open · scrape tabs=${concurrency}`
        );
      } else {
        await appendLog(
          jobId,
          'info',
          `Flipkart.com running without login (guest public scraping) · scrape tabs=${concurrency}`
        );
      }
    } catch (err) {
      await appendLog(
        jobId,
        'warn',
        `Browser / login setup encountered issue (${err.message}) — attempting fallback without login`
      );
      try {
        await priceDb.query(
          `UPDATE price_scrape_jobs SET status = 'running' WHERE id = $1 AND status = 'awaiting_otp'`,
          [jobId]
        );
        await session.start(concurrency, null);
        await appendLog(
          jobId,
          'info',
          `Fallback active: Flipkart.com running without login (guest public scraping) · scrape tabs=${concurrency}`
        );
      } catch (fatalErr) {
        await appendLog(jobId, 'error', `Chromium launch failed: ${fatalErr.message}`);
        await priceDb.query(
          `UPDATE price_scrape_jobs SET status = 'failed', error_message = $1, finished_at = now() WHERE id = $2`,
          [fatalErr.message, jobId]
        );
        throw fatalErr;
      }
    }

    // Round 1: initial pending (force or resume or urgent)
    await runPendingBatches(pending, isUrgent ? 'Urgent' : 'Main');
    pending = null;

    // End-of-job retry for transient fails from this run (counts toward attempt_count)
    if (!aborted && !(await getAbort())) {
      const maxAttempts = priceDb.maxListingAttempts();
      const { rows: failedRows } = await priceDb.query(
        `SELECT u.listing_id, u.fsn, u.sku, p.error_message
         FROM listing_selling_prices p
         JOIN unique_listings u ON u.listing_id = p.listing_id
         WHERE p.price_date = $1
           AND p.job_id = $2
           AND p.selling_price IS NULL
           AND p.status = 'error'
           AND COALESCE(p.attempt_count, 0) < $3
         ORDER BY p.listing_id`,
        [scrapeDate, jobId, maxAttempts]
      );
      if (failedRows.length) {
        await appendLog(jobId, 'info', `Retrying ${failedRows.length} failed listing(s)…`);
        try {
          await session.restart('end_retry_pass');
        } catch (_) {
          /* ignore */
        }

        for (let i = 0; i < failedRows.length; i += PRICE_BATCH_SIZE) {
          if (aborted || (await getAbort())) {
            aborted = true;
            break;
          }
          const chunk = failedRows.slice(i, i + PRICE_BATCH_SIZE);
          const retryItems = [];
          for (const row of chunk) {
            if (aborted || (await getAbort())) {
              aborted = true;
              break;
            }
            const result = await scrapeOneListing(row, session, 0, { maxAttempts: 1 });
            retryItems.push({ row, result });
            await sleep(workerPauseMs());
          }

          let recovered = 0;
          for (const { row, result } of retryItems) {
            if (result.ok) {
              recovered += 1;
              await priceDb.query(
                `INSERT INTO listing_selling_prices
                   (listing_id, price_date, selling_price, status, error_message, job_id, scraped_at, attempt_count)
                 VALUES ($1,$2,$3,'ok',NULL,$4,now(),0)
                 ON CONFLICT (listing_id, price_date) DO UPDATE SET
                   selling_price = EXCLUDED.selling_price,
                   status = 'ok',
                   error_message = NULL,
                   job_id = EXCLUDED.job_id,
                   scraped_at = now(),
                   attempt_count = 0`,
                [row.listing_id, scrapeDate, result.price, jobId]
              );
            } else {
              await priceDb.query(
                `UPDATE listing_selling_prices
                 SET status = $1,
                     error_message = $2,
                     scraped_at = now(),
                     job_id = $3,
                     attempt_count = COALESCE(attempt_count, 0) + 1
                 WHERE listing_id = $4 AND price_date = $5`,
                [result.status || 'error', result.error || 'ERR', jobId, row.listing_id, scrapeDate]
              );
            }
          }
          if (recovered) {
            await priceDb.query(
              `UPDATE price_scrape_jobs
               SET ok_count = ok_count + $1,
                   fail_count = GREATEST(fail_count - $1, 0)
               WHERE id = $2`,
              [recovered, jobId]
            );
          }
          await appendLog(
            jobId,
            'info',
            `Retry batch recovered ${recovered}/${retryItems.length}`
          );
          try {
            await syncPricesNeonToLocal();
          } catch (_) {
            /* ignore */
          }
        }
      }
    }

    // Keep going until no missing/error rows left (max 2 complete rounds — failed only twice)
    const maxCompleteRounds = Math.max(1, Math.min(2, Number(process.env.PRICE_COMPLETE_ROUNDS || 2)));
    for (let round = 2; round <= maxCompleteRounds && !aborted && !(await getAbort()); round++) {
      const stillPending = await loadPending(false);
      // Only hard-errors + missing (still include unavailable for a few rounds)
      if (!stillPending.length) {
        await appendLog(jobId, 'info', 'All listings have prices — complete');
        break;
      }
      await appendLog(
        jobId,
        'info',
        `Complete-until-done round ${round}/${maxCompleteRounds}: ${stillPending.length} still pending`
      );
      try {
        await session.restart(`complete_round_${round}`);
      } catch (_) {
        /* ignore */
      }
      await priceDb.query(
        `UPDATE price_scrape_jobs SET total = GREATEST(total, processed + $1) WHERE id = $2`,
        [stillPending.length, jobId]
      );
      await runPendingBatches(stillPending, `Round${round}`);
    }

    // Log how many were left exhausted (hit attempt cap)
    try {
      const maxAttempts = priceDb.maxListingAttempts();
      const { rows: exh } = await priceDb.query(
        `SELECT COUNT(*)::int AS n
         FROM listing_selling_prices
         WHERE price_date = $1
           AND selling_price IS NULL
           AND status IN ('error','unavailable')
           AND COALESCE(attempt_count, 0) >= $2`,
        [scrapeDate, maxAttempts]
      );
      if (exh[0]?.n) {
        await appendLog(
          jobId,
          'warn',
          `${exh[0].n} listing(s) hit max ${maxAttempts} attempt(s) — auto-resume will skip them (use Retry failed to try again)`
        );
      }
    } catch (_) {
      /* ignore */
    }
  } finally {
    await session.close();
  }

  const { rows: finalRows } = await priceDb.query(
    `SELECT processed, ok_count, fail_count FROM price_scrape_jobs WHERE id = $1`,
    [jobId]
  );
  const processed = finalRows[0]?.processed || 0;
  const okCount = finalRows[0]?.ok_count || 0;
  const failCount = finalRows[0]?.fail_count || 0;

  const status = aborted
    ? 'cancelled'
    : failCount === 0
      ? 'success'
      : okCount > 0
        ? 'partial'
        : 'failed';

  await priceDb.query(
    `UPDATE price_scrape_jobs
     SET status = $1, finished_at = now()
     WHERE id = $2`,
    [status, jobId]
  );
  await appendLog(jobId, 'info', `Finished status=${status} ok=${okCount} fail=${failCount}`);

  try {
    const sync = await syncPricesNeonToLocal();
    if (sync.skipped) {
      await appendLog(jobId, 'info', `Final sync → office skipped (${sync.reason})`);
    } else {
      await appendLog(
        jobId,
        'info',
        `Final sync → office: ${sync.priceUpserted || 0} price row(s)`
      );
    }
  } catch (err) {
    await appendLog(jobId, 'warn', `Office sync failed: ${err.message}`);
  }

  try {
    await reportPriceChanges(jobId, scrapeDate);
  } catch (err) {
    logger.warn({ err: err.message }, 'Price-change report failed');
  }

  return { total, ok: okCount, fail: failCount, status, processed };
}

async function reportPriceChanges(jobId, scrapeDate) {
  const settings = require('../utils/settings');
  const {
    notify,
    buildPriceChangeReportHtml,
    getPriceChangeRecipients,
  } = require('../utils/notify');
  const { buildPriceChangeWorkbook } = require('../utils/xlsx');
  const enabled =
    String((await settings.getSetting('price_change_alerts')) || 'true').toLowerCase() !== 'false';
  if (!enabled) return;

  const minRs = Math.max(0.01, Number((await settings.getSetting('price_change_min_rs')) || 2));

  const { rows } = await priceDb.query(
    `SELECT t.listing_id, u.fsn, u.sku,
            y.selling_price::float AS yesterday,
            t.selling_price::float AS today,
            ABS(t.selling_price - y.selling_price)::float AS delta,
            (t.selling_price - y.selling_price)::float AS signed_delta
     FROM listing_selling_prices t
     JOIN listing_selling_prices y
       ON y.listing_id = t.listing_id
      AND y.price_date = ($1::date - 1)
     JOIN unique_listings u ON u.listing_id = t.listing_id
     WHERE t.price_date = $1::date
       AND t.selling_price IS NOT NULL
       AND y.selling_price IS NOT NULL
       AND ABS(t.selling_price - y.selling_price) > $2
     ORDER BY ABS(t.selling_price - y.selling_price) DESC
     LIMIT 5000`,
    [scrapeDate, minRs]
  );

  const drops = rows
    .filter((r) => r.signed_delta < 0)
    .map((r) => ({ ...r, delta: Math.abs(r.signed_delta) }));
  const increases = rows
    .filter((r) => r.signed_delta > 0)
    .map((r) => ({ ...r, delta: Math.abs(r.signed_delta) }));

  if (!drops.length && !increases.length) {
    await appendLog(jobId, 'info', `No price changes > ₹${minRs} vs yesterday`);
    return;
  }

  const displayDate = (() => {
    const d = new Date(`${scrapeDate}T12:00:00`);
    if (Number.isNaN(d.getTime())) return scrapeDate;
    return d
      .toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })
      .replace(/ /g, '-');
  })();

  const filename = `Flipkart_Price_Changes_${scrapeDate}.xlsx`;
  let xlsxBuffer = null;
  try {
    xlsxBuffer = await buildPriceChangeWorkbook({
      scrapeDate,
      minRs,
      drops,
      increases,
    });
  } catch (err) {
    logger.warn({ err: err.message }, 'Price-change Excel build failed');
  }

  const textLines = [
    `Flipkart Daily Price Change Report — ${displayDate}`,
    `Threshold: more than ₹${minRs} vs yesterday`,
    `Dropped: ${drops.length} | Increased: ${increases.length} | Total: ${drops.length + increases.length}`,
    xlsxBuffer ? `Excel attached: ${filename}` : '',
    '',
    '--- DROPS (top 40) ---',
    ...drops.slice(0, 40).map(
      (r) => `${r.listing_id} | ${r.fsn} | ₹${r.yesterday} → ₹${r.today} (−₹${r.delta.toFixed(2)})`
    ),
    '',
    '--- INCREASES (top 40) ---',
    ...increases.slice(0, 40).map(
      (r) => `${r.listing_id} | ${r.fsn} | ₹${r.yesterday} → ₹${r.today} (+₹${r.delta.toFixed(2)})`
    ),
  ].filter((line, i, arr) => line !== '' || (arr[i - 1] !== '' && i > 0));

  const html = buildPriceChangeReportHtml({
    scrapeDate,
    minRs,
    drops: drops.slice(0, 80),
    increases: increases.slice(0, 80),
    attachedFile: xlsxBuffer ? filename : null,
  });

  const recipients = await getPriceChangeRecipients();
  const subject = `Flipkart Price Changes · ${displayDate} · ${drops.length}↓ / ${increases.length}↑ (>₹${minRs})`;

  const result = await notify(
    'PRICE_CHANGE',
    textLines.join('\n'),
    {
      scrapeDate,
      drops: drops.length,
      increases: increases.length,
      minRs,
      excel: Boolean(xlsxBuffer),
      to: recipients.to,
    },
    {
      subject,
      text: textLines.join('\n'),
      html,
      to: recipients.to,
      attachments: xlsxBuffer
        ? [
            {
              filename,
              content: Buffer.from(xlsxBuffer),
              contentType:
                'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            },
          ]
        : [],
    }
  );
  await appendLog(
    jobId,
    'info',
    `Price change email ${result.sent ? 'sent' : 'NOT sent'}: ${drops.length} drops, ${increases.length} increases (>₹${minRs}) → ${(recipients.to || []).join(', ')}${xlsxBuffer ? ` + ${filename}` : ''}`
  );
}

module.exports = { runPriceScrape, priceWorkers, PRICE_BATCH_SIZE };
