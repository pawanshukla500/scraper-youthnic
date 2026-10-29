'use strict';

const priceDb = require('../db/priceDb');
const logger = require('../utils/logger');
const googleSheets = require('../utils/googleSheets');
const {
  PriceBrowserSession,
  fetchSellingPrice,
  sleep,
} = require('./selling-price');

const DEFAULT_SHEET_ID = '1DM25wA9pp4AcxwjuHWkn2LPLzTdToW3DImWb-rBxu7g';
const DEFAULT_SHEET_NAME = 'BBD -26 Day Wise Pricing';
const DEFAULT_WORKERS = 3;
const PAUSE_MS = 2000;
const FLUSH_EVERY = 10;

function clean(v) {
  if (v == null) return '';
  return String(v).trim();
}

async function appendLog(jobId, level, message) {
  try {
    await priceDb.query(
      `INSERT INTO bbd_sheet_price_job_logs (job_id, level, message) VALUES ($1,$2,$3)`,
      [jobId, level, message]
    );
  } catch (err) {
    logger.warn({ err: err.message, jobId }, 'Could not append bbd job log');
  }
}

/**
 * Find or create today's date column in Row 1 starting from Column M (index 12).
 */
async function resolveDateColumn(spreadsheetId, sheetName, dateStr) {
  const range = `${googleSheets.quoteSheetName(sheetName)}!1:1`;
  const encoded = `${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}`;
  const data = await googleSheets.sheetsRequest(encoded);
  const row1 = data.values?.[0] || [];

  // Match formats: '26-Sep-2026', '26-Sep', '2026-09-26', '26-09-2026'
  const todayDate = new Date();
  const candidates = [
    dateStr,
    googleSheets.formatSheetDate(todayDate), // '26-Sep-2026'
    googleSheets.formatSheetDate(todayDate).slice(0, 6), // '26-Sep'
    todayDate.toISOString().slice(0, 10), // '2026-09-26'
    `${String(todayDate.getDate()).padStart(2, '0')}-${String(todayDate.getMonth() + 1).padStart(2, '0')}-${todayDate.getFullYear()}`, // '26-09-2026'
  ].map((c) => String(c || '').toLowerCase().trim()).filter(Boolean);

  let targetColIndex = -1; // 0-based
  for (let c = 12; c < row1.length; c++) {
    const val = String(row1[c] || '').toLowerCase().trim();
    if (!val) continue;
    for (const cand of candidates) {
      if (val === cand || val.startsWith(cand) || cand.startsWith(val)) {
        targetColIndex = c;
        break;
      }
    }
    if (targetColIndex !== -1) break;
  }

  const primaryHeader = googleSheets.formatSheetDate(todayDate);

  if (targetColIndex === -1) {
    // Determine next empty column starting from index 12 (Col M)
    let nextCol = 12;
    while (nextCol < row1.length && String(row1[nextCol] || '').trim() !== '') {
      nextCol++;
    }
    targetColIndex = nextCol;
    const colLetter = googleSheets.colIndexToLetter(targetColIndex + 1);

    // Write header to sheet
    const cellRange = `${googleSheets.quoteSheetName(sheetName)}!${colLetter}1`;
    const putEncoded = `${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(cellRange)}?valueInputOption=USER_ENTERED`;
    await googleSheets.sheetsRequest(putEncoded, {
      method: 'PUT',
      body: {
        range: cellRange,
        majorDimension: 'ROWS',
        values: [[primaryHeader]],
      },
    });
  }

  const colLetter = googleSheets.colIndexToLetter(targetColIndex + 1);
  return {
    targetColIndex, // 0-based index
    colLetter,      // e.g. 'M'
    headerLabel: row1[targetColIndex] || primaryHeader,
  };
}

/**
 * Read all rows from the Google Sheet and return items with status.
 */
async function loadSheetRows(spreadsheetId, sheetName, targetColIndex) {
  const range = `${googleSheets.quoteSheetName(sheetName)}!A2:ZZ`;
  const encoded = `${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}`;
  const data = await googleSheets.sheetsRequest(encoded);
  const rows = data.values || [];

  const items = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const rowNumber = i + 2; // Row in sheet (1-based)
    const sku = clean(row[0]);
    const fsn = clean(row[5]).toUpperCase();
    const listingId = clean(row[6]).toUpperCase();
    const currentVal = clean(row[targetColIndex]);

    if (!fsn && !listingId) continue;

    // Check if current value is already a numeric price or 'Unavailable'
    const numPrice = Number(currentVal.replace(/[^0-9.]/g, ''));
    const isPriced = Number.isFinite(numPrice) && numPrice > 0;
    const isMarkedUnavailable = /^unavailable|oos|out of stock$/i.test(currentVal);

    items.push({
      rowNumber,
      sku,
      fsn: fsn || (listingId.startsWith('LST') && listingId.length >= 19 ? listingId.slice(3, 19) : ''),
      listing_id: listingId || (fsn ? `LST${fsn}` : ''),
      currentPrice: currentVal,
      isDone: isPriced || isMarkedUnavailable,
      numPrice: isPriced ? numPrice : null,
    });
  }

  return items;
}

/**
 * Main BBD Sheet price scraping execution function.
 */
async function runBbdSheetPriceScrape(jobId, { force = false, spreadsheetId = DEFAULT_SHEET_ID, sheetName = DEFAULT_SHEET_NAME, workers = DEFAULT_WORKERS } = {}) {
  const scrapeDate = new Date().toISOString().slice(0, 10);
  const concurrency = Math.max(1, Math.min(4, Number(workers || DEFAULT_WORKERS)));
  const session = new PriceBrowserSession();

  let aborted = false;
  const getAbort = async () => {
    const { rows } = await priceDb.query(
      `SELECT status FROM bbd_sheet_price_jobs WHERE id = $1`,
      [jobId]
    );
    return rows[0]?.status === 'cancelled';
  };

  try {
    await priceDb.query(
      `UPDATE bbd_sheet_price_jobs
       SET status = 'running', scrape_date = $1, sheet_id = $2, sheet_name = $3
       WHERE id = $4`,
      [scrapeDate, spreadsheetId, sheetName, jobId]
    );

    await appendLog(
      jobId,
      'info',
      `Connecting to Google Sheet: "${sheetName}" (${spreadsheetId.slice(0, 12)}…)`
    );

    // Step 1: Resolve date column
    const { targetColIndex, colLetter, headerLabel } = await resolveDateColumn(spreadsheetId, sheetName, scrapeDate);
    await priceDb.query(
      `UPDATE bbd_sheet_price_jobs SET target_column = $1 WHERE id = $2`,
      [colLetter, jobId]
    );
    await appendLog(
      jobId,
      'info',
      `Target column resolved: Column ${colLetter} (Header: "${headerLabel}")`
    );

    // Step 2: Load sheet rows
    const allItems = await loadSheetRows(spreadsheetId, sheetName, targetColIndex);
    const pendingItems = force ? allItems : allItems.filter((it) => !it.isDone);
    const total = pendingItems.length;

    await priceDb.query(
      `UPDATE bbd_sheet_price_jobs
       SET total = $1, processed = 0, ok_count = 0, fail_count = 0
       WHERE id = $2`,
      [total, jobId]
    );

    await appendLog(
      jobId,
      'info',
      `Sheet contains ${allItems.length} total products · ${total} pending today · ${allItems.length - total} already priced`
    );

    if (total === 0) {
      await priceDb.query(
        `UPDATE bbd_sheet_price_jobs SET status = 'success', finished_at = now() WHERE id = $1`,
        [jobId]
      );
      await appendLog(jobId, 'info', 'All products in Google Sheet already have prices for today. Complete!');
      return { total: 0, ok: 0, fail: 0 };
    }

    // Step 3: Launch Chromium session in guest mode (without login)
    await appendLog(
      jobId,
      'info',
      `Launching headless Chromium (guest mode / without login) with ${concurrency} parallel workers · 2s pause`
    );

    const bbdJobManager = require('../jobs/bbdSheetJobManager');
    session.setPreviewHandler((img) => bbdJobManager.setPreview(jobId, img));

    await session.start(concurrency, null);
    await appendLog(
      jobId,
      'info',
      `Chromium active: ${concurrency} scraping workers ready (no login required)`
    );

    // Step 4: Worker execution queue with continuous processing
    let cursor = 0;
    let okCount = 0;
    let failCount = 0;
    const completedBatch = [];

    // Helper: flush batch to Google Sheets and DB
    async function flushBatch() {
      if (!completedBatch.length) return;
      const batchToFlush = completedBatch.splice(0, completedBatch.length);

      const updateData = [];
      for (const item of batchToFlush) {
        if (item.writeVal != null) {
          updateData.push({
            range: `${googleSheets.quoteSheetName(sheetName)}!${colLetter}${item.rowNumber}`,
            majorDimension: 'ROWS',
            values: [[String(item.writeVal)]],
          });
        }
      }

      if (updateData.length) {
        try {
          await googleSheets.batchUpdateValues({ spreadsheetId, data: updateData });
          await appendLog(
            jobId,
            'info',
            `✓ Updated ${updateData.length} row(s) directly in Google Sheet (Col ${colLetter})`
          );
        } catch (sheetErr) {
          await appendLog(
            jobId,
            'warn',
            `Google Sheets update warning: ${sheetErr.message}`
          );
        }
      }

      // Update progress in database
      await priceDb.query(
        `UPDATE bbd_sheet_price_jobs
         SET processed = processed + $1, ok_count = $2, fail_count = $3
         WHERE id = $4`,
        [batchToFlush.length, okCount, failCount, jobId]
      );
    }

    async function worker(workerId) {
      const pageIndex = workerId - 1;
      while (true) {
        if (aborted || (await getAbort())) {
          aborted = true;
          break;
        }

        const idx = cursor++;
        if (idx >= pendingItems.length) break;

        const item = pendingItems[idx];
        let result = null;

        try {
          result = await fetchSellingPrice(item.fsn, item.listing_id, session, pageIndex);
        } catch (err) {
          result = { ok: false, status: 'error', error: err.message };
        }

        if (result.ok && result.price) {
          okCount++;
          item.writeVal = result.price;
          await appendLog(
            jobId,
            'info',
            `[${idx + 1}/${total}] Row ${item.rowNumber} (${item.fsn}): ₹${result.price}`
          );
        } else if (result.status === 'unavailable') {
          okCount++;
          item.writeVal = 'Unavailable';
          await appendLog(
            jobId,
            'info',
            `[${idx + 1}/${total}] Row ${item.rowNumber} (${item.fsn}): Unavailable / OOS`
          );
        } else {
          failCount++;
          item.writeVal = null; // Don't overwrite sheet on transient error so it can retry
          await appendLog(
            jobId,
            'warn',
            `[${idx + 1}/${total}] Row ${item.rowNumber} (${item.fsn}) failed: ${result.error || 'ERR'}`
          );
        }

        completedBatch.push(item);
        if (completedBatch.length >= FLUSH_EVERY) {
          await flushBatch();
        }

        // 2-second pause per item as explicitly requested by user
        await sleep(PAUSE_MS);
      }
    }

    // Run parallel workers
    await Promise.all(
      Array.from({ length: concurrency }, (_, i) => worker(i + 1))
    );

    // Final flush of any remaining items
    await flushBatch();

    // Check final status
    const isCancelled = aborted || (await getAbort());
    const finalStatus = isCancelled ? 'cancelled' : failCount > 0 ? (okCount > 0 ? 'partial' : 'failed') : 'success';

    await priceDb.query(
      `UPDATE bbd_sheet_price_jobs
       SET status = $1, finished_at = now()
       WHERE id = $2`,
      [finalStatus, jobId]
    );

    await appendLog(
      jobId,
      'info',
      `BBD Sheet price scrape finished with status=${finalStatus} (ok=${okCount} fail=${failCount} total=${total})`
    );

    return { total, ok: okCount, fail: failCount, status: finalStatus };
  } catch (err) {
    logger.error({ err: err.message, jobId }, 'BBD Sheet price scrape crashed');
    await priceDb.query(
      `UPDATE bbd_sheet_price_jobs
       SET status = 'failed', error_message = $1, finished_at = now()
       WHERE id = $2`,
      [err.message, jobId]
    );
    await appendLog(jobId, 'error', `Fatal error: ${err.message}`);
    throw err;
  } finally {
    try {
      await session.close();
    } catch (_) {}
  }
}

module.exports = {
  runBbdSheetPriceScrape,
  loadSheetRows,
  resolveDateColumn,
  DEFAULT_SHEET_ID,
  DEFAULT_SHEET_NAME,
};
