'use strict';

const XLSX = require('xlsx');
const offerDb = require('../db/offerDb');
const logger = require('../utils/logger');

/**
 * Parse Flipkart Active Listings .xls file and upsert into:
 * 1. active_listing_catalog (first-seen permanent metadata: Listing ID, FSN, SKU, Title, Category, MRP)
 * 2. unique_listings (keeps global system catalog aligned)
 * 3. active_listing_daily_metrics (daily dynamic fields: system_stock, your_stock, selling_price, bank_settlement, status)
 *
 * @param {string|Buffer} filePathOrBuffer
 * @param {object} options
 * @param {number} [options.jobId]
 * @param {string} [options.metricDate] - Defaults to CURRENT_DATE (YYYY-MM-DD)
 * @param {Function} [options.onProgress]
 */
async function parseActiveListingsFile(filePathOrBuffer, { jobId = null, metricDate = null, onProgress = null } = {}) {
  await offerDb.ensureSchema();

  logger.info({ jobId }, 'Reading active listings workbook...');
  const wb = typeof filePathOrBuffer === 'string'
    ? XLSX.readFile(filePathOrBuffer, { cellDates: false })
    : XLSX.read(filePathOrBuffer, { type: 'buffer', cellDates: false });

  if (!wb.SheetNames || !wb.SheetNames.length) {
    throw new Error('Workbook contains no sheets');
  }

  // First sheet contains listing records
  const sheetName = wb.SheetNames[0];
  const sheet = wb.Sheets[sheetName];
  const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' });

  if (rows.length < 2) {
    throw new Error(`Active listings sheet "${sheetName}" has insufficient rows (${rows.length})`);
  }

  // Row 0 is header row
  const headers = rows[0].map((h) => String(h || '').trim());
  const headerMap = {};
  headers.forEach((h, idx) => {
    const norm = h.toLowerCase().replace(/[^a-z0-9]/g, '');
    headerMap[norm] = idx;
  });

  function findColIndex(patterns) {
    for (const pat of patterns) {
      const normPat = pat.toLowerCase().replace(/[^a-z0-9]/g, '');
      for (const [k, idx] of Object.entries(headerMap)) {
        if (k.includes(normPat)) return idx;
      }
    }
    return -1;
  }

  const colListingId = findColIndex(['listing id', 'listingid']);
  const colFsn = findColIndex(['flipkart serial number', 'fsn']);
  const colSku = findColIndex(['seller sku id', 'sellersku', 'sku']);
  const colTitle = findColIndex(['product title', 'title']);
  const colCategory = findColIndex(['sub-category', 'subcategory', 'category']);
  const colStatus = findColIndex(['listing status', 'status']);
  const colMrp = findColIndex(['mrp']);
  const colSettlement = findColIndex(['bank settlement', 'settlement']);
  const colSellingPrice = findColIndex(['your selling price', 'selling price']);
  const colBenchmarkPrice = findColIndex(['benchmark price']);
  const colSystemStock = findColIndex(['system stock count', 'system stock']);
  const colYourStock = findColIndex(['your stock count', 'your stock']);

  if (colListingId === -1 || colFsn === -1) {
    throw new Error(`Could not find required columns (Listing ID or FSN). Found headers: ${headers.join(', ')}`);
  }

  function parseNum(val) {
    if (val === '' || val == null || val === 'NA' || val === '—') return null;
    const n = Number(String(val).replace(/[^0-9.-]/g, ''));
    return Number.isFinite(n) ? n : null;
  }

  function cleanStr(val) {
    if (val == null) return null;
    const s = String(val).trim();
    return s.length > 0 ? s : null;
  }

  // Row 1 is descriptive note ("Title of your product as on Flipkart.com..."), start at row 2
  const items = [];
  const startRow = headers.some((h) => /flipkart/i.test(h)) && rows[1] && rows[1].some((c) => /identifier|title/i.test(String(c))) ? 2 : 1;

  for (let i = startRow; i < rows.length; i++) {
    const r = rows[i];
    if (!r || !r.length) continue;

    const listingId = cleanStr(r[colListingId]);
    const fsn = cleanStr(r[colFsn]);
    if (!listingId || !fsn) continue;

    const sku = colSku !== -1 ? cleanStr(r[colSku]) : null;
    const title = colTitle !== -1 ? cleanStr(r[colTitle]) : null;
    const subCategory = colCategory !== -1 ? cleanStr(r[colCategory]) : null;
    const status = colStatus !== -1 ? cleanStr(r[colStatus]) : 'ACTIVE';
    const mrp = colMrp !== -1 ? parseNum(r[colMrp]) : null;
    const settlement = colSettlement !== -1 ? parseNum(r[colSettlement]) : null;
    const sellingPrice = colSellingPrice !== -1 ? parseNum(r[colSellingPrice]) : null;
    const benchmark = colBenchmarkPrice !== -1 ? parseNum(r[colBenchmarkPrice]) : null;
    const systemStock = colSystemStock !== -1 ? parseNum(r[colSystemStock]) : null;
    const yourStock = colYourStock !== -1 ? parseNum(r[colYourStock]) : null;

    items.push({
      listingId,
      fsn,
      sku,
      title,
      subCategory,
      status,
      mrp,
      settlement,
      sellingPrice,
      benchmark,
      systemStock,
      yourStock,
    });
  }

  const total = items.length;
  logger.info({ total, jobId }, 'Parsed listing rows from file');

  const today = metricDate || new Date().toISOString().slice(0, 10);
  const BATCH_SIZE = 250;
  let processed = 0;

  for (let b = 0; b < total; b += BATCH_SIZE) {
    const chunk = items.slice(b, b + BATCH_SIZE);

    // 1. Upsert into active_listing_catalog
    const catPlaceholders = [];
    const catValues = [];
    let pIdx = 1;

    for (const item of chunk) {
      catPlaceholders.push(`($${pIdx}, $${pIdx + 1}, $${pIdx + 2}, $${pIdx + 3}, $${pIdx + 4}, $${pIdx + 5}, $${pIdx + 6}::date, $${pIdx + 6}::date, now(), now())`);
      catValues.push(
        item.listingId,
        item.fsn,
        item.sku,
        item.title,
        item.subCategory,
        item.mrp,
        today
      );
      pIdx += 7;
    }

    await offerDb.query(`
      INSERT INTO active_listing_catalog (
        listing_id, fsn, sku, product_title, sub_category, mrp, first_seen_on, last_seen_on, created_at, updated_at
      )
      VALUES ${catPlaceholders.join(',\n')}
      ON CONFLICT (listing_id) DO UPDATE SET
        fsn = EXCLUDED.fsn,
        sku = COALESCE(EXCLUDED.sku, active_listing_catalog.sku),
        product_title = COALESCE(EXCLUDED.product_title, active_listing_catalog.product_title),
        sub_category = COALESCE(EXCLUDED.sub_category, active_listing_catalog.sub_category),
        mrp = COALESCE(EXCLUDED.mrp, active_listing_catalog.mrp),
        last_seen_on = EXCLUDED.last_seen_on,
        updated_at = now()
    `, catValues);

    // 2. Also keep unique_listings in sync for cross-app compatibility
    const uPlaceholders = [];
    const uValues = [];
    let uIdx = 1;
    for (const item of chunk) {
      uPlaceholders.push(`($${uIdx}, $${uIdx + 1}, $${uIdx + 2}, $${uIdx + 3}::date, $${uIdx + 3}::date, now())`);
      uValues.push(item.listingId, item.fsn, item.sku, today);
      uIdx += 4;
    }

    try {
      await offerDb.query(`
        INSERT INTO unique_listings (listing_id, fsn, sku, first_seen_on, last_seen_on, updated_at)
        VALUES ${uPlaceholders.join(',\n')}
        ON CONFLICT (listing_id) DO UPDATE SET
          fsn = EXCLUDED.fsn,
          sku = COALESCE(EXCLUDED.sku, unique_listings.sku),
          last_seen_on = GREATEST(unique_listings.last_seen_on, EXCLUDED.last_seen_on),
          updated_at = now()
      `, uValues);
    } catch (_) {
      /* ignore if unique_listings doesn't exist on this connection */
    }

    // 3. Upsert into active_listing_daily_metrics
    const mPlaceholders = [];
    const mValues = [];
    let mIdx = 1;

    for (const item of chunk) {
      mPlaceholders.push(
        `($${mIdx}, $${mIdx + 1}::date, $${mIdx + 2}, $${mIdx + 3}, $${mIdx + 4}, $${mIdx + 5}, $${mIdx + 6}, $${mIdx + 7}, $${mIdx + 8}, $${mIdx + 9}, now(), now())`
      );
      mValues.push(
        item.listingId,
        today,
        item.systemStock,
        item.yourStock,
        item.sellingPrice,
        item.settlement,
        item.status,
        item.mrp,
        item.benchmark,
        jobId
      );
      mIdx += 10;
    }

    await offerDb.query(`
      INSERT INTO active_listing_daily_metrics (
        listing_id, metric_date, system_stock, your_stock, selling_price, bank_settlement, listing_status, mrp, benchmark_price, job_id, created_at, updated_at
      )
      VALUES ${mPlaceholders.join(',\n')}
      ON CONFLICT (listing_id, metric_date) DO UPDATE SET
        system_stock = EXCLUDED.system_stock,
        your_stock = EXCLUDED.your_stock,
        selling_price = EXCLUDED.selling_price,
        bank_settlement = EXCLUDED.bank_settlement,
        listing_status = EXCLUDED.listing_status,
        mrp = EXCLUDED.mrp,
        benchmark_price = EXCLUDED.benchmark_price,
        job_id = COALESCE(EXCLUDED.job_id, active_listing_daily_metrics.job_id),
        updated_at = now()
    `, mValues);

    processed += chunk.length;
    if (typeof onProgress === 'function') {
      onProgress(processed, total);
    }
  }

  // Count newly discovered listings today
  const { rows: countRows } = await offerDb.query(
    'SELECT COUNT(*)::int AS n FROM active_listing_catalog WHERE first_seen_on = $1::date',
    [today]
  );
  const newCount = countRows[0]?.n || 0;

  logger.info({ total, newCount, metricDate: today, jobId }, 'Finished active listings database upsert');
  return { total, newCount, processed, metricDate: today };
}

module.exports = {
  parseActiveListingsFile,
};
