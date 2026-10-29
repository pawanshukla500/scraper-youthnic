'use strict';

const ExcelJS = require('exceljs');

/**
 * Build a styled workbook buffer for listings / analysis exports.
 */
async function buildListingsWorkbook(rows, { sheetName = 'Listings', title = 'Flipkart Offer Listings' } = {}) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Scraper';
  wb.created = new Date();

  const ws = wb.addWorksheet(sheetName, {
    views: [{ state: 'frozen', ySplit: 1 }],
  });

  ws.columns = [
    { header: 'Listing ID', key: 'listing_id', width: 32 },
    { header: 'FSN', key: 'fsn', width: 20 },
    { header: 'SKU ID', key: 'sku', width: 28 },
    { header: 'MRP(Rs)', key: 'mrp', width: 12 },
    { header: 'Selling Price(Rs)', key: 'selling_price', width: 16 },
    { header: 'Benchmark Price(Rs)', key: 'benchmark_price', width: 18 },
    { header: 'Offer ID', key: 'offer_id', width: 24 },
    { header: 'Offer Title', key: 'offer_title', width: 28 },
    { header: 'Offer Status', key: 'offer_status', width: 12 },
    { header: 'Discount', key: 'discount_text', width: 12 },
    { header: 'Offer Starts', key: 'offer_start', width: 20 },
    { header: 'Offer Ends', key: 'offer_end', width: 20 },
    { header: 'Scrape Date', key: 'scrape_date', width: 14 },
    { header: 'Downloaded Date', key: 'downloaded_at', width: 22 },
    { header: 'Is New Listing', key: 'is_new', width: 14 },
    { header: 'Scraper Selling Price(Rs)', key: 'fk_selling_price', width: 22 },
  ];

  const header = ws.getRow(1);
  header.font = { bold: true, color: { argb: 'FF212121' } };
  header.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FFFFE500' },
  };
  header.alignment = { vertical: 'middle' };

  for (const r of rows) {
    ws.addRow({
      listing_id: r.listing_id || '',
      fsn: r.fsn || '',
      sku: r.sku || '',
      mrp: r.mrp != null ? Number(r.mrp) : null,
      selling_price: r.selling_price != null ? Number(r.selling_price) : null,
      benchmark_price: r.benchmark_price != null ? Number(r.benchmark_price) : null,
      offer_id: r.offer_id || '',
      offer_title: r.offer_title || '',
      offer_status: r.offer_status || '',
      discount_text: r.discount_text || '',
      offer_start: r.offer_start || r.start_date || '',
      offer_end: r.offer_end || r.end_date || '',
      scrape_date: r.scrape_date || '',
      downloaded_at: r.downloaded_at || '',
      is_new: r.is_new ? 'YES' : 'NO',
      fk_selling_price: r.fk_selling_price != null ? Number(r.fk_selling_price) : null,
    });
  }

  // Meta sheet
  const meta = wb.addWorksheet('Export Info');
  meta.addRow(['Report', title]);
  meta.addRow(['Generated at', new Date().toISOString()]);
  meta.addRow(['Row count', rows.length]);
  meta.addRow([
    'Scraper Selling Price',
    'Day-wise Flipkart.com price for the same scrape date (past dates supported)',
  ]);
  meta.getColumn(1).width = 22;
  meta.getColumn(2).width = 56;

  return wb.xlsx.writeBuffer();
}

async function buildNewListingsWorkbook(rows) {
  return buildListingsWorkbook(rows, {
    sheetName: 'New Listings',
    title: 'New Listing ID / FSN / SKU since previous scrape',
  });
}

async function buildSellingPriceWorkbook({ fromDate, toDate, rows, dates, title }) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Scraper';
  wb.created = new Date();

  const ws = wb.addWorksheet('Selling Prices', {
    views: [{ state: 'frozen', ySplit: 1, xSplit: 3 }],
  });

  const dateCols = dates.map((d) => {
    const label =
      d instanceof Date
        ? d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }).replace(/ /g, '-')
        : formatPriceDateHeader(d);
    return { key: String(d), header: label, width: 14 };
  });

  ws.columns = [
    { header: 'Listing ID', key: 'listing_id', width: 32 },
    { header: 'FSN', key: 'fsn', width: 20 },
    { header: 'SKU ID', key: 'sku', width: 28 },
    ...dateCols.map((c) => ({ header: c.header, key: c.key, width: c.width })),
  ];

  const header = ws.getRow(1);
  header.font = { bold: true, color: { argb: 'FF212121' } };
  header.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FFFFE500' },
  };

  for (const r of rows) {
    const row = { listing_id: r.listing_id, fsn: r.fsn, sku: r.sku || '' };
    for (const d of dates) {
      const key = String(d);
      const val = r.prices?.[key];
      row[key] = val != null ? Number(val) : '';
    }
    ws.addRow(row);
  }

  const meta = wb.addWorksheet('Export Info');
  meta.addRow(['Report', title || 'Flipkart Selling Prices']);
  meta.addRow(['From', fromDate || '']);
  meta.addRow(['To', toDate || '']);
  meta.addRow(['Generated at', new Date().toISOString()]);
  meta.addRow(['Listings', rows.length]);
  meta.addRow(['Date columns', dates.length]);
  meta.getColumn(1).width = 16;
  meta.getColumn(2).width = 40;

  return wb.xlsx.writeBuffer();
}

function formatPriceDateHeader(isoDate) {
  const d = new Date(`${isoDate}T12:00:00`);
  if (Number.isNaN(d.getTime())) return String(isoDate);
  return d
    .toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })
    .replace(/ /g, '-');
}

/**
 * Excel report for Flipkart selling-price day-over-day changes.
 * @param {{ scrapeDate: string, minRs: number, drops: object[], increases: object[] }} opts
 */
async function buildPriceChangeWorkbook({ scrapeDate, minRs, drops = [], increases = [] }) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Scraper';
  wb.created = new Date();

  const styleHeader = (row) => {
    row.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    row.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FF0F766E' },
    };
    row.alignment = { vertical: 'middle' };
  };

  const addChangeSheet = (name, rows, kind) => {
    const ws = wb.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] });
    ws.columns = [
      { header: 'Listing ID', key: 'listing_id', width: 32 },
      { header: 'FSN', key: 'fsn', width: 20 },
      { header: 'SKU', key: 'sku', width: 28 },
      { header: 'Yesterday (₹)', key: 'yesterday', width: 14 },
      { header: 'Today (₹)', key: 'today', width: 14 },
      { header: 'Change (₹)', key: 'change', width: 12 },
      { header: 'Change %', key: 'pct', width: 11 },
      { header: 'Direction', key: 'direction', width: 12 },
    ];
    styleHeader(ws.getRow(1));

    for (const r of rows) {
      const yesterday = r.yesterday != null ? Number(r.yesterday) : null;
      const today = r.today != null ? Number(r.today) : null;
      const signed =
        r.signed_delta != null
          ? Number(r.signed_delta)
          : yesterday != null && today != null
            ? today - yesterday
            : null;
      const abs = signed != null ? Math.abs(signed) : Number(r.delta) || 0;
      const pct =
        yesterday && yesterday !== 0 && signed != null
          ? (signed / yesterday) * 100
          : null;
      const row = ws.addRow({
        listing_id: r.listing_id || '',
        fsn: r.fsn || '',
        sku: r.sku || '',
        yesterday,
        today,
        change: kind === 'drop' ? -abs : abs,
        pct: pct != null ? Number(pct.toFixed(2)) : null,
        direction: kind === 'drop' ? 'DOWN' : 'UP',
      });
      const changeCell = row.getCell('change');
      changeCell.font = {
        bold: true,
        color: { argb: kind === 'drop' ? 'FFB91C1C' : 'FF15803D' },
      };
    }
  };

  addChangeSheet('Price Drops', drops, 'drop');
  addChangeSheet('Price Increases', increases, 'increase');

  const summary = wb.addWorksheet('Summary');
  summary.columns = [
    { header: 'Field', key: 'k', width: 22 },
    { header: 'Value', key: 'v', width: 48 },
  ];
  styleHeader(summary.getRow(1));
  summary.addRow({ k: 'Report', v: 'Flipkart selling price day-over-day changes' });
  summary.addRow({ k: 'Scrape date', v: scrapeDate || '' });
  summary.addRow({ k: 'Threshold (₹)', v: minRs != null ? `> ${minRs}` : '' });
  summary.addRow({ k: 'Drops', v: drops.length });
  summary.addRow({ k: 'Increases', v: increases.length });
  summary.addRow({ k: 'Total changes', v: drops.length + increases.length });
  summary.addRow({ k: 'Generated at', v: new Date().toISOString() });
  summary.addRow({ k: 'Platform', v: 'Scraper · Flipkart module' });

  const all = wb.addWorksheet('All Changes', { views: [{ state: 'frozen', ySplit: 1 }] });
  all.columns = [
    { header: 'Direction', key: 'direction', width: 12 },
    { header: 'Listing ID', key: 'listing_id', width: 32 },
    { header: 'FSN', key: 'fsn', width: 20 },
    { header: 'SKU', key: 'sku', width: 28 },
    { header: 'Yesterday (₹)', key: 'yesterday', width: 14 },
    { header: 'Today (₹)', key: 'today', width: 14 },
    { header: 'Change (₹)', key: 'change', width: 12 },
  ];
  styleHeader(all.getRow(1));
  for (const r of drops) {
    const abs = Number(r.delta) || Math.abs(Number(r.signed_delta) || 0);
    all.addRow({
      direction: 'DOWN',
      listing_id: r.listing_id || '',
      fsn: r.fsn || '',
      sku: r.sku || '',
      yesterday: r.yesterday != null ? Number(r.yesterday) : null,
      today: r.today != null ? Number(r.today) : null,
      change: -abs,
    });
  }
  for (const r of increases) {
    const abs = Number(r.delta) || Math.abs(Number(r.signed_delta) || 0);
    all.addRow({
      direction: 'UP',
      listing_id: r.listing_id || '',
      fsn: r.fsn || '',
      sku: r.sku || '',
      yesterday: r.yesterday != null ? Number(r.yesterday) : null,
      today: r.today != null ? Number(r.today) : null,
      change: abs,
    });
  }

  return wb.xlsx.writeBuffer();
}

/**
 * RankReady-aligned Amazon Top-50 daily export.
 * Sheets: one per category (e.g. Amazon Kurta / Amazon Saree) + Ranking summary.
 */
async function buildAmazonTop50Workbook({
  scrapeDate,
  rows,
  title = 'Amazon Top-50 RankReady Export',
} = {}) {
  const {
    AMAZON_MATRIX_FIELDS,
    RANK_META_COLUMNS,
    flattenAmazonRow,
    cellValue,
  } = require('../config/amazonFields');

  const wb = new ExcelJS.Workbook();
  wb.creator = 'Scraper';
  wb.created = new Date();

  const flat = (rows || []).map(flattenAmazonRow);

  // Ranking overview sheet
  const rankWs = wb.addWorksheet('Top50 Ranking', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });
  rankWs.columns = [
    { header: 'Scrape Date', key: 'scrape_date', width: 14 },
    { header: 'Category', key: 'category_label', width: 28 },
    { header: 'Rank', key: 'rank', width: 8 },
    { header: 'ASIN', key: 'asin', width: 14 },
    { header: 'Brand', key: 'brand_name', width: 18 },
    { header: 'Title', key: 'item_name', width: 48 },
    { header: 'Selling Price', key: 'standard_price', width: 14 },
    { header: 'MRP', key: 'maximum_retail_price', width: 12 },
    { header: 'Color', key: 'color_name', width: 14 },
    { header: 'Fabric', key: 'fabric_type', width: 14 },
    { header: 'Rating', key: '_rating', width: 12 },
    { header: 'Reviews', key: '_review_count', width: 12 },
    { header: 'BSR', key: '_bsr', width: 36 },
    { header: 'Product URL', key: 'product_url', width: 42 },
    { header: 'Firebase Image', key: 'firebase_main_image', width: 42 },
    { header: 'Status', key: 'scrape_status', width: 12 },
  ];
  styleHeader(rankWs.getRow(1));
  for (const r of flat.sort((a, b) => {
    const c = String(a.category_label || '').localeCompare(String(b.category_label || ''));
    if (c) return c;
    return (Number(a.rank) || 999) - (Number(b.rank) || 999);
  })) {
    rankWs.addRow({
      scrape_date: r.scrape_date,
      category_label: r.category_label,
      rank: r.rank,
      asin: r.asin,
      brand_name: r.brand_name,
      item_name: r.item_name,
      standard_price: r.standard_price != null ? Number(r.standard_price) : null,
      maximum_retail_price: r.maximum_retail_price != null ? Number(r.maximum_retail_price) : null,
      color_name: r.color_name,
      fabric_type: r.fabric_type || r.material_type,
      _rating: cellValue(r._rating),
      _review_count: cellValue(r._review_count),
      _bsr: cellValue(r._bsr),
      product_url: r.product_url,
      firebase_main_image: r.firebase_main_image,
      scrape_status: r.scrape_status,
    });
  }

  // Category sheets with full RankReady columns
  const byCat = new Map();
  for (const r of flat) {
    const label =
      r.category_id === 'womens-sarees'
        ? 'Amazon Saree'
        : r.category_id === 'womens-kurtas-kurtis'
          ? 'Amazon Kurta'
          : String(r.category_label || r.category_id || 'Amazon').slice(0, 28);
    if (!byCat.has(label)) byCat.set(label, []);
    byCat.get(label).push(r);
  }

  const matrixCols = [
    ...RANK_META_COLUMNS.map((c) => ({
      header: c.header,
      key: c.key,
      width: c.width,
    })),
    ...AMAZON_MATRIX_FIELDS.map((f) => ({
      header: f.key,
      key: f.key,
      width: Math.min(28, Math.max(14, f.key.length + 2)),
    })),
  ];

  for (const [sheetName, catRows] of byCat) {
    const ws = wb.addWorksheet(sheetName, {
      views: [{ state: 'frozen', ySplit: 1 }],
    });
    ws.columns = matrixCols;
    styleHeader(ws.getRow(1));
    // Row 2 = human labels for matrix fields (RankReady style)
    const labelRow = {};
    for (const c of RANK_META_COLUMNS) labelRow[c.key] = c.header;
    for (const f of AMAZON_MATRIX_FIELDS) labelRow[f.key] = f.label;
    const lr = ws.addRow(labelRow);
    lr.font = { italic: true, color: { argb: 'FF555555' } };
    lr.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FFF5F5F5' },
    };

    catRows
      .sort((a, b) => (Number(a.rank) || 999) - (Number(b.rank) || 999))
      .forEach((r) => {
        const rowObj = {};
        for (const c of matrixCols) {
          let v = r[c.key];
          if (c.key === 'standard_price' || c.key === 'maximum_retail_price' || c.key === 'list_price_with_tax') {
            rowObj[c.key] = v != null && v !== '' ? Number(v) : '';
          } else {
            rowObj[c.key] = cellValue(v);
          }
        }
        ws.addRow(rowObj);
      });
  }

  const meta = wb.addWorksheet('Export Info');
  meta.addRow(['Report', title]);
  meta.addRow(['Scrape date', scrapeDate || '']);
  meta.addRow(['Generated at', new Date().toISOString()]);
  meta.addRow(['Row count', flat.length]);
  meta.addRow(['Matrix', 'RankReady Amazon Saree / Kurta field keys']);
  meta.getColumn(1).width = 16;
  meta.getColumn(2).width = 56;

  return wb.xlsx.writeBuffer();
}

async function buildAmazonBsrMomentumWorkbook({ scrapeDate, prevDate, rows, title } = {}) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Scraper';
  wb.created = new Date();
  const ws = wb.addWorksheet('BSR Momentum', { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = [
    { header: 'Vertical', key: 'category_label', width: 26 },
    { header: 'ASIN', key: 'asin', width: 14 },
    { header: 'Brand', key: 'brand_name', width: 18 },
    { header: 'Rank Today', key: 'rank_today', width: 12 },
    { header: 'Rank Yesterday', key: 'rank_yesterday', width: 14 },
    { header: 'Delta (+ = better)', key: 'rank_delta', width: 16 },
    { header: 'Momentum', key: 'momentum', width: 14 },
    { header: 'Likely why', key: 'why', width: 55 },
    { header: 'Signals', key: 'signals', width: 36 },
    { header: 'Price Today', key: 'price_today', width: 12 },
    { header: 'Price Yesterday', key: 'price_yesterday', width: 14 },
    { header: 'Rating Today', key: 'rating_today', width: 12 },
    { header: 'Reviews Today', key: 'reviews_today', width: 12 },
    { header: 'Title', key: 'item_name', width: 48 },
    { header: 'URL', key: 'product_url', width: 42 },
  ];
  styleHeader(ws.getRow(1));
  for (const r of rows || []) {
    ws.addRow({
      ...r,
      signals: Array.isArray(r.signals) ? r.signals.join(' | ') : r.signals || '',
    });
  }
  const meta = wb.addWorksheet('Export Info');
  meta.addRow(['Report', title || 'Amazon BSR Momentum']);
  meta.addRow(['Scrape date', scrapeDate || '']);
  meta.addRow(['Compared to', prevDate || '']);
  meta.addRow(['Generated at', new Date().toISOString()]);
  meta.addRow(['Row count', (rows || []).length]);
  meta.addRow([
    'Logic',
    'Lower Top-50 rank # = better. Inspired by Helium10/Jungle Scout: BSR tracks sales velocity.',
  ]);
  meta.getColumn(1).width = 16;
  meta.getColumn(2).width = 70;
  return wb.xlsx.writeBuffer();
}

function firstJsonImage(value, fallback) {
  const arr = Array.isArray(value) ? value : [];
  return arr[0] || fallback || '';
}

function compactJson(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch (_) {
    return String(value);
  }
}

function specsSummary(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return '';
  const keys = [
    'Top Fabric',
    'Fabric',
    'Bottom Fabric',
    'Top Type',
    'Bottom Type',
    'Neck',
    'Top Pattern',
    'Pattern',
    'Sleeve Length',
    'Occasion',
    'Print or Pattern Type',
  ];
  return keys
    .map((key) => (value[key] ? `${key}: ${value[key]}` : null))
    .filter(Boolean)
    .slice(0, 8)
    .join(' | ');
}

function addMyntraRowsSheet(wb, name, rows, { movement = false } = {}) {
  const ws = wb.addWorksheet(name.slice(0, 31), {
    views: [{ state: 'frozen', ySplit: 1 }],
  });
  ws.columns = [
    { header: 'Category', key: 'category_label', width: 22 },
    { header: 'Product Code', key: 'product_code', width: 16 },
    { header: 'Brand', key: 'brand', width: 20 },
    { header: 'Product Name', key: 'product_name', width: 48 },
    { header: 'Rank Today', key: 'rank_today', width: 12 },
    { header: 'Rank Previous', key: 'rank_previous', width: 14 },
    { header: 'Rank Delta (+ better)', key: 'rank_delta', width: 18 },
    { header: 'Price Today', key: 'price_today', width: 12 },
    { header: 'Price Previous', key: 'price_previous', width: 14 },
    { header: 'Price Delta', key: 'price_delta', width: 12 },
    { header: 'Rating Today', key: 'rating_today', width: 12 },
    { header: 'Rating Previous', key: 'rating_previous', width: 14 },
    { header: 'Rating Delta', key: 'rating_delta', width: 12 },
    { header: 'Ratings Today', key: 'rating_count_today', width: 14 },
    { header: 'Ratings Previous', key: 'rating_count_previous', width: 16 },
    { header: 'Seller', key: 'seller_name', width: 20 },
    { header: 'Main Image URL', key: 'image_url', width: 42 },
    { header: 'Product URL', key: 'product_url', width: 48 },
    { header: 'Movement', key: 'movement', width: 16 },
  ];
  styleHeader(ws.getRow(1));
  for (const r of rows || []) {
    if (movement) {
      ws.addRow({
        category_label: r.category_label || r.category_id || '',
        product_code: r.product_code || r.product_id || '',
        brand: r.brand || '',
        product_name: r.product_name || '',
        rank_today: r.rank_today != null ? Number(r.rank_today) : null,
        rank_previous: r.rank_previous != null ? Number(r.rank_previous) : null,
        rank_delta: r.rank_delta != null ? Number(r.rank_delta) : null,
        price_today: r.price_today != null ? Number(r.price_today) : null,
        price_previous: r.price_previous != null ? Number(r.price_previous) : null,
        price_delta: r.price_delta != null ? Number(r.price_delta) : null,
        rating_today: r.rating_today != null ? Number(r.rating_today) : null,
        rating_previous: r.rating_previous != null ? Number(r.rating_previous) : null,
        rating_delta: r.rating_delta != null ? Number(r.rating_delta) : null,
        rating_count_today: r.rating_count_today != null ? Number(r.rating_count_today) : null,
        rating_count_previous: r.rating_count_previous != null ? Number(r.rating_count_previous) : null,
        seller_name: r.seller_name || '',
        image_url: r.image_url || '',
        product_url: r.product_url || '',
        movement: r.movement || '',
      });
    } else {
      ws.addRow({
        category_label: r.category_label || r.category_id || '',
        product_code: r.product_code || r.product_id || '',
        brand: r.brand || '',
        product_name: r.product_name || '',
        rank_today: r.rank != null ? Number(r.rank) : null,
        price_today: r.price != null ? Number(r.price) : null,
        rating_today: r.rating != null ? Number(r.rating) : null,
        rating_count_today: r.rating_count != null ? Number(r.rating_count) : null,
        seller_name: r.seller_name || '',
        image_url: firstJsonImage(r.images, r.search_image || r.image_url),
        product_url: r.product_url || '',
        movement: r.scrape_status || '',
      });
    }
  }
  ws.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: 1, column: ws.columns.length },
  };
  return ws;
}

async function buildMyntraReportWorkbook(analysis = {}) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Scraper';
  wb.created = new Date();

  const summary = analysis.summary || {};
  const summaryWs = wb.addWorksheet('Summary');
  summaryWs.columns = [
    { header: 'Metric', key: 'metric', width: 26 },
    { header: 'Value', key: 'value', width: 36 },
  ];
  styleHeader(summaryWs.getRow(1));
  [
    ['Report date', analysis.reportDate || summary.reportDate || ''],
    ['Compared with', analysis.previousDate || summary.previousDate || ''],
    ['Week start', analysis.periodStart || summary.periodStart || ''],
    ['Week end', analysis.periodEnd || summary.periodEnd || ''],
    ['Categories', summary.categories || 0],
    ['Products today', summary.currentProducts || 0],
    ['Products previous', summary.previousProducts || 0],
    ['Rank improved', summary.rankImproved || 0],
    ['Rank reduced', summary.rankReduced || 0],
    ['Price reduced', summary.priceReduced || 0],
    ['Price increased', summary.priceIncreased || 0],
    ['Rating improved', summary.ratingImproved || 0],
    ['Rating reduced', summary.ratingReduced || 0],
    ['New products', summary.newProducts || 0],
    ['Missing today', summary.missingProducts || 0],
    ['Generated at', new Date().toISOString()],
  ].forEach(([metric, value]) => summaryWs.addRow({ metric, value }));

  const categoryWs = wb.addWorksheet('Category Snapshot');
  categoryWs.columns = [
    { header: 'Category', key: 'category_label', width: 24 },
    { header: 'Products', key: 'products', width: 12 },
    { header: 'Avg Price', key: 'avg_price', width: 12 },
    { header: 'Avg Rating', key: 'avg_rating', width: 12 },
  ];
  styleHeader(categoryWs.getRow(1));
  for (const row of analysis.categorySummary || []) {
    categoryWs.addRow({
      category_label: row.category_label || row.category_id,
      products: row.products || 0,
      avg_price: row.avg_price != null ? Number(row.avg_price) : null,
      avg_rating: row.avg_rating != null ? Number(row.avg_rating) : null,
    });
  }

  const currentWs = wb.addWorksheet('Current Products', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });
  currentWs.columns = [
    { header: 'Date', key: 'scrape_date', width: 12 },
    { header: 'Category', key: 'category_label', width: 22 },
    { header: 'Page', key: 'page_no', width: 8 },
    { header: 'Rank', key: 'rank', width: 8 },
    { header: 'Product Code', key: 'product_code', width: 16 },
    { header: 'Brand', key: 'brand', width: 20 },
    { header: 'Product Name', key: 'product_name', width: 50 },
    { header: 'Description', key: 'description', width: 60 },
    { header: 'Material/Care', key: 'material_care', width: 36 },
    { header: 'Size/Fit', key: 'size_fit', width: 36 },
    { header: 'Price', key: 'price', width: 12 },
    { header: 'MRP', key: 'mrp', width: 12 },
    { header: 'Discount %', key: 'discount_percent', width: 12 },
    { header: 'Discount Label', key: 'discount_label', width: 18 },
    { header: 'Rating', key: 'rating', width: 10 },
    { header: 'Rating Count', key: 'rating_count', width: 14 },
    { header: 'Reviews', key: 'reviews_count', width: 12 },
    { header: 'Seller', key: 'seller_name', width: 20 },
    { header: 'Country', key: 'country_of_origin', width: 16 },
    { header: 'Article Type', key: 'article_type', width: 18 },
    { header: 'Colour', key: 'primary_colour', width: 14 },
    { header: 'Useful Specs', key: 'spec_summary', width: 70 },
    { header: 'All Specs JSON', key: 'specifications', width: 70 },
    { header: 'Main Image URL', key: 'image_url', width: 48 },
    { header: 'All Image URLs', key: 'image_urls', width: 80 },
    { header: 'Product URL', key: 'product_url', width: 52 },
    { header: 'Status', key: 'scrape_status', width: 12 },
  ];
  styleHeader(currentWs.getRow(1));
  for (const r of analysis.currentRows || []) {
    const images = Array.isArray(r.images) ? r.images : [];
    currentWs.addRow({
      scrape_date: r.scrape_date || analysis.reportDate || '',
      category_label: r.category_label || r.category_id || '',
      page_no: r.page_no != null ? Number(r.page_no) : null,
      rank: r.rank != null ? Number(r.rank) : null,
      product_code: r.product_code || r.product_id || '',
      brand: r.brand || '',
      product_name: r.product_name || '',
      description: r.description || '',
      material_care: r.material_care || '',
      size_fit: r.size_fit || '',
      price: r.price != null ? Number(r.price) : null,
      mrp: r.mrp != null ? Number(r.mrp) : null,
      discount_percent: r.discount_percent != null ? Number(r.discount_percent) : null,
      discount_label: r.discount_label || '',
      rating: r.rating != null ? Number(r.rating) : null,
      rating_count: r.rating_count != null ? Number(r.rating_count) : null,
      reviews_count: r.reviews_count != null ? Number(r.reviews_count) : null,
      seller_name: r.seller_name || '',
      country_of_origin: r.country_of_origin || '',
      article_type: r.article_type || '',
      primary_colour: r.primary_colour || r.base_colour || '',
      spec_summary: specsSummary(r.specifications),
      specifications: compactJson(r.specifications),
      image_url: firstJsonImage(images, r.search_image || r.image_url),
      image_urls: images.join('\n'),
      product_url: r.product_url || '',
      scrape_status: r.scrape_status || '',
    });
  }
  currentWs.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: 1, column: currentWs.columns.length },
  };

  addMyntraRowsSheet(wb, 'Rank Improved', analysis.rankImproved || [], { movement: true });
  addMyntraRowsSheet(wb, 'Rank Reduced', analysis.rankReduced || [], { movement: true });
  addMyntraRowsSheet(wb, 'Price Reduced', analysis.priceReduced || [], { movement: true });
  addMyntraRowsSheet(wb, 'Price Increased', analysis.priceIncreased || [], { movement: true });
  addMyntraRowsSheet(wb, 'Rating Improved', analysis.ratingImproved || [], { movement: true });
  addMyntraRowsSheet(wb, 'Rating Reduced', analysis.ratingReduced || [], { movement: true });
  addMyntraRowsSheet(wb, 'New Products', analysis.newProducts || [], { movement: true });
  addMyntraRowsSheet(wb, 'Missing Today', analysis.missingProducts || [], { movement: true });

  const trendWs = wb.addWorksheet('7 Day Trend');
  trendWs.columns = [
    { header: 'Date', key: 'scrape_date', width: 12 },
    { header: 'Category', key: 'category_label', width: 24 },
    { header: 'Products', key: 'products', width: 12 },
    { header: 'Avg Price', key: 'avg_price', width: 12 },
    { header: 'Avg Rating', key: 'avg_rating', width: 12 },
    { header: 'Avg Rating Count', key: 'avg_rating_count', width: 18 },
    { header: 'Best Rank', key: 'best_rank', width: 12 },
    { header: 'Last Scraped', key: 'last_scraped_at', width: 24 },
  ];
  styleHeader(trendWs.getRow(1));
  for (const r of analysis.trendRows || []) {
    trendWs.addRow({
      scrape_date: r.scrape_date || '',
      category_label: r.category_label || r.category_id || '',
      products: r.products != null ? Number(r.products) : null,
      avg_price: r.avg_price != null ? Number(r.avg_price) : null,
      avg_rating: r.avg_rating != null ? Number(r.avg_rating) : null,
      avg_rating_count: r.avg_rating_count != null ? Number(r.avg_rating_count) : null,
      best_rank: r.best_rank != null ? Number(r.best_rank) : null,
      last_scraped_at: r.last_scraped_at || '',
    });
  }

  const meta = wb.addWorksheet('Export Info');
  meta.addRow(['Report', 'Myntra product movement report']);
  meta.addRow(['Report date', analysis.reportDate || '']);
  meta.addRow(['Compared with', analysis.previousDate || '']);
  meta.addRow(['Generated at', new Date().toISOString()]);
  meta.addRow(['Retention', 'Reports/raw rows are kept for 90 days by default']);
  meta.getColumn(1).width = 18;
  meta.getColumn(2).width = 70;

  return wb.xlsx.writeBuffer();
}

function formatActiveListingDateLabel(isoDate) {
  if (!isoDate) return '';
  const d = new Date(`${isoDate}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return String(isoDate);
  const day = String(d.getUTCDate()).padStart(2, '0');
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const mon = months[d.getUTCMonth()];
  const yr = String(d.getUTCFullYear()).slice(-2);
  return `${day}-${mon}-${yr}`;
}

async function buildActiveListingsWorkbook(rowsOrPivoted, {
  date,
  fromDate,
  toDate,
  dates = [],
  title = 'Flipkart Active Listings Report',
  rawMetricsRows = [],
  newRows = [],
  summaryRows = [],
} = {}) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Flipkart Scraper';
  wb.created = new Date();

  const fmtD = (val) => {
    if (!val) return '';
    return val.toISOString ? val.toISOString().slice(0, 10) : String(val).slice(0, 10);
  };

  const rangeLabel = fromDate && toDate
    ? (fromDate === toDate ? fromDate : `${fromDate} to ${toDate}`)
    : (date || new Date().toISOString().slice(0, 10));

  // Determine if rows are already pivoted or flat
  let pivotedListings = [];
  let distinctDates = [...dates];
  let flatRows = [];

  if (Array.isArray(rowsOrPivoted) && rowsOrPivoted.length > 0 && rowsOrPivoted[0].dates) {
    pivotedListings = rowsOrPivoted;
    flatRows = rawMetricsRows;
    if (!distinctDates.length) {
      distinctDates = Array.from(new Set(pivotedListings.flatMap(l => Object.keys(l.dates || {})))).sort();
    }
  } else if (Array.isArray(rowsOrPivoted)) {
    flatRows = rowsOrPivoted;
    if (!distinctDates.length) {
      distinctDates = Array.from(new Set(flatRows.map(r => fmtD(r.metric_date)).filter(Boolean))).sort();
    }
    const map = new Map();
    for (const r of flatRows) {
      const lid = r.listing_id || r.sku || '';
      let item = map.get(lid);
      if (!item) {
        item = {
          sku: r.sku || '',
          fsn: r.fsn || '',
          listing_id: r.listing_id || '',
          product_title: r.product_title || '',
          sub_category: r.sub_category || '',
          mrp: r.mrp != null ? Number(r.mrp) : null,
          first_seen_on: r.first_seen_on,
          dates: {},
        };
        map.set(lid, item);
      }
      const dKey = fmtD(r.metric_date);
      if (dKey) {
        item.dates[dKey] = {
          selling_price: r.selling_price != null ? Number(r.selling_price) : null,
          bank_settlement: r.bank_settlement != null ? Number(r.bank_settlement) : null,
          system_stock: r.system_stock != null ? Number(r.system_stock) : null,
          listing_status: r.listing_status || 'ACTIVE',
        };
      }
    }
    pivotedListings = Array.from(map.values());
  }

  // Fallback if no distinct dates detected
  if (!distinctDates.length) {
    distinctDates = [fromDate || toDate || date || new Date().toISOString().slice(0, 10)];
  }

  // ==========================================
  // SHEET 1: Flipkart Settelment Check (User's Exact Requested Matrix Layout)
  // ==========================================
  const wsMatrix = wb.addWorksheet('Flipkart Settelment Check', {
    views: [{ state: 'frozen', ySplit: 2, xSplit: 3, showGridLines: true }]
  });

  // Base columns
  wsMatrix.getColumn(1).width = 30; // Seller SKU Id
  wsMatrix.getColumn(2).width = 22; // Flipkart Serial Number
  wsMatrix.getColumn(3).width = 32; // Listing ID

  // Date columns
  distinctDates.forEach((d, idx) => {
    const col1 = 4 + idx * 2;
    const col2 = col1 + 1;
    wsMatrix.getColumn(col1).width = 14; // Selling price
    wsMatrix.getColumn(col2).width = 16; // Settelment Price
  });

  const thinBorder = {
    top: { style: 'thin', color: { argb: 'FFD1D5DB' } },
    left: { style: 'thin', color: { argb: 'FFD1D5DB' } },
    bottom: { style: 'thin', color: { argb: 'FFD1D5DB' } },
    right: { style: 'thin', color: { argb: 'FFD1D5DB' } }
  };

  const cellBorder = {
    top: { style: 'thin', color: { argb: 'FFE5E7EB' } },
    left: { style: 'thin', color: { argb: 'FFE5E7EB' } },
    bottom: { style: 'thin', color: { argb: 'FFE5E7EB' } },
    right: { style: 'thin', color: { argb: 'FFE5E7EB' } }
  };

  // Row 1: Merged headers
  const r1 = wsMatrix.getRow(1);
  r1.height = 24;
  wsMatrix.mergeCells('A1:C1');
  const a1 = wsMatrix.getCell('A1');
  a1.value = '';

  distinctDates.forEach((d, idx) => {
    const startCol = 4 + idx * 2;
    const endCol = startCol + 1;
    wsMatrix.mergeCells(1, startCol, 1, endCol);
    const dateCell = wsMatrix.getCell(1, startCol);
    dateCell.value = formatActiveListingDateLabel(d);
    dateCell.font = { name: 'Aptos Narrow', size: 11, bold: true };
    dateCell.alignment = { horizontal: 'center', vertical: 'middle' };
  });

  // Row 2: Sub-headers
  const r2 = wsMatrix.getRow(2);
  r2.height = 24;
  wsMatrix.getCell('A2').value = 'Seller SKU Id';
  wsMatrix.getCell('B2').value = 'Flipkart Serial Number';
  wsMatrix.getCell('C2').value = 'Listing ID';

  ['A2', 'B2', 'C2'].forEach(ref => {
    const c = wsMatrix.getCell(ref);
    c.font = { name: 'Aptos Narrow', size: 11, bold: true };
    c.alignment = { horizontal: 'center', vertical: 'middle' };
  });

  distinctDates.forEach((d, idx) => {
    const startCol = 4 + idx * 2;
    const c1 = wsMatrix.getCell(2, startCol);
    const c2 = wsMatrix.getCell(2, startCol + 1);
    c1.value = 'Selling price';
    c2.value = 'Settelment Price';
    c1.font = { name: 'Aptos Narrow', size: 11, bold: true };
    c2.font = { name: 'Aptos Narrow', size: 11, bold: true };
    c1.alignment = { horizontal: 'center', vertical: 'middle' };
    c2.alignment = { horizontal: 'center', vertical: 'middle' };
  });

  // Borders for header rows
  const totalCols = 3 + distinctDates.length * 2;
  for (let r = 1; r <= 2; r++) {
    const row = wsMatrix.getRow(r);
    for (let c = 1; c <= totalCols; c++) {
      row.getCell(c).border = thinBorder;
    }
  }

  // Data rows
  pivotedListings.forEach((item, index) => {
    const rowNum = 3 + index;
    const row = wsMatrix.getRow(rowNum);
    row.height = 20;

    row.getCell(1).value = item.sku || '';
    row.getCell(2).value = item.fsn || '';
    row.getCell(3).value = item.listing_id || '';

    row.getCell(1).font = { name: 'Aptos Narrow', size: 11 };
    row.getCell(2).font = { name: 'Aptos Narrow', size: 11 };
    row.getCell(3).font = { name: 'Aptos Narrow', size: 11 };

    row.getCell(1).alignment = { horizontal: 'left', vertical: 'middle' };
    row.getCell(2).alignment = { horizontal: 'left', vertical: 'middle' };
    row.getCell(3).alignment = { horizontal: 'left', vertical: 'middle' };

    distinctDates.forEach((d, dIdx) => {
      const col1 = 4 + dIdx * 2;
      const col2 = col1 + 1;
      const val = item.dates ? (item.dates[d] || {}) : {};

      const cell1 = row.getCell(col1);
      const cell2 = row.getCell(col2);

      cell1.value = val.selling_price != null ? Number(val.selling_price) : '';
      cell2.value = val.bank_settlement != null ? Number(val.bank_settlement) : '';

      cell1.font = { name: 'Aptos Narrow', size: 11 };
      cell2.font = { name: 'Aptos Narrow', size: 11 };

      cell1.alignment = { horizontal: 'right', vertical: 'middle' };
      cell2.alignment = { horizontal: 'right', vertical: 'middle' };

      if (val.selling_price != null) cell1.numFmt = '#,##0.00';
      if (val.bank_settlement != null) cell2.numFmt = '#,##0.00';
    });

    for (let c = 1; c <= totalCols; c++) {
      row.getCell(c).border = cellBorder;
    }
  });

  // ==========================================
  // SHEET 2: Daily Metrics (Flat Log)
  // ==========================================
  if (flatRows && flatRows.length > 0) {
    const ws = wb.addWorksheet('Daily Metrics Log', {
      views: [{ state: 'frozen', ySplit: 1, xSplit: 4 }],
    });

    ws.columns = [
      { header: 'Metric Date', key: 'metric_date', width: 14 },
      { header: 'Listing ID', key: 'listing_id', width: 30 },
      { header: 'FSN', key: 'fsn', width: 20 },
      { header: 'Seller SKU', key: 'sku', width: 28 },
      { header: 'Product Title', key: 'product_title', width: 40 },
      { header: 'Sub-category', key: 'sub_category', width: 20 },
      { header: 'Listing Status', key: 'listing_status', width: 14 },
      { header: 'System Stock', key: 'system_stock', width: 14 },
      { header: 'Your Stock', key: 'your_stock', width: 14 },
      { header: 'Selling Price (₹)', key: 'selling_price', width: 16 },
      { header: 'Bank Settlement (₹)', key: 'bank_settlement', width: 18 },
      { header: 'MRP (₹)', key: 'mrp', width: 14 },
      { header: 'Benchmark Price (₹)', key: 'benchmark_price', width: 18 },
      { header: 'First Seen Date', key: 'first_seen_on', width: 16 },
      { header: 'New Listing?', key: 'is_new', width: 14 },
    ];

    const header = ws.getRow(1);
    header.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    header.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FF0F766E' },
    };
    header.alignment = { vertical: 'middle' };

    for (const r of flatRows) {
      const metricD = fmtD(r.metric_date);
      const firstSeenD = fmtD(r.first_seen_on);
      const isNew = r.is_new === true || r.is_new === 'YES' || (metricD && firstSeenD && metricD === firstSeenD);

      const addedRow = ws.addRow({
        metric_date: metricD,
        listing_id: r.listing_id || '',
        fsn: r.fsn || '',
        sku: r.sku || '',
        product_title: r.product_title || '',
        sub_category: r.sub_category || '',
        listing_status: r.listing_status || 'ACTIVE',
        system_stock: r.system_stock != null ? Number(r.system_stock) : null,
        your_stock: r.your_stock != null ? Number(r.your_stock) : null,
        selling_price: r.selling_price != null ? Number(r.selling_price) : null,
        bank_settlement: r.bank_settlement != null ? Number(r.bank_settlement) : null,
        mrp: r.mrp != null ? Number(r.mrp) : null,
        benchmark_price: r.benchmark_price != null ? Number(r.benchmark_price) : null,
        first_seen_on: firstSeenD,
        is_new: isNew ? 'YES' : 'NO',
      });

      if (isNew) {
        const cell = addedRow.getCell('is_new');
        cell.font = { bold: true, color: { argb: 'FF065F46' } };
        cell.fill = {
          type: 'pattern',
          pattern: 'solid',
          fgColor: { argb: 'FFD1FAE5' },
        };
      }
    }
  }

  // 2. Sheet 2: New SKUs Discovered
  const newItems = (newRows && newRows.length)
    ? newRows
    : flatRows.filter((r) => {
        const metricD = fmtD(r.metric_date);
        const firstSeenD = fmtD(r.first_seen_on);
        return r.is_new === true || r.is_new === 'YES' || (metricD && firstSeenD && metricD === firstSeenD);
      });

  if (newItems.length > 0) {
    const wsNew = wb.addWorksheet('New SKUs Discovered', {
      views: [{ state: 'frozen', ySplit: 1, xSplit: 3 }],
    });

    wsNew.columns = [
      { header: 'Discovered Date', key: 'first_seen_on', width: 16 },
      { header: 'Listing ID', key: 'listing_id', width: 30 },
      { header: 'FSN', key: 'fsn', width: 20 },
      { header: 'Seller SKU', key: 'sku', width: 28 },
      { header: 'Product Title', key: 'product_title', width: 40 },
      { header: 'Sub-category', key: 'sub_category', width: 20 },
      { header: 'Status', key: 'listing_status', width: 14 },
      { header: 'System Stock', key: 'system_stock', width: 14 },
      { header: 'Selling Price (₹)', key: 'selling_price', width: 16 },
      { header: 'Bank Settlement (₹)', key: 'bank_settlement', width: 18 },
      { header: 'MRP (₹)', key: 'mrp', width: 14 },
    ];

    const hNew = wsNew.getRow(1);
    hNew.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    hNew.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FF059669' },
    };
    hNew.alignment = { vertical: 'middle' };

    for (const r of newItems) {
      wsNew.addRow({
        first_seen_on: fmtD(r.first_seen_on || r.metric_date),
        listing_id: r.listing_id || '',
        fsn: r.fsn || '',
        sku: r.sku || '',
        product_title: r.product_title || '',
        sub_category: r.sub_category || '',
        listing_status: r.listing_status || 'ACTIVE',
        system_stock: r.system_stock != null ? Number(r.system_stock) : null,
        selling_price: r.selling_price != null ? Number(r.selling_price) : null,
        bank_settlement: r.bank_settlement != null ? Number(r.bank_settlement) : null,
        mrp: r.mrp != null ? Number(r.mrp) : null,
      });
    }
  }

  // 3. Sheet 3: Daily Summary Report
  if (summaryRows && summaryRows.length > 0) {
    const wsSummary = wb.addWorksheet('Daily Summary', {
      views: [{ state: 'frozen', ySplit: 1 }],
    });

    wsSummary.columns = [
      { header: 'Date', key: 'metric_date', width: 16 },
      { header: 'Total Listings Tracked', key: 'total_listings', width: 22 },
      { header: 'New SKUs Discovered', key: 'new_discovered', width: 22 },
      { header: 'In Stock Count', key: 'in_stock', width: 16 },
      { header: 'Out of Stock Count', key: 'out_of_stock', width: 18 },
      { header: 'Avg Selling Price (₹)', key: 'avg_selling_price', width: 20 },
      { header: 'Avg Bank Settlement (₹)', key: 'avg_bank_settlement', width: 22 },
    ];

    const hSummary = wsSummary.getRow(1);
    hSummary.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    hSummary.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FF1E293B' },
    };
    hSummary.alignment = { vertical: 'middle' };

    for (const s of summaryRows) {
      wsSummary.addRow({
        metric_date: fmtD(s.metric_date),
        total_listings: Number(s.total_listings || s.total || 0),
        new_discovered: Number(s.new_discovered || s.new_count || 0),
        in_stock: Number(s.in_stock || 0),
        out_of_stock: Number(s.out_of_stock || 0),
        avg_selling_price: s.avg_selling_price != null ? Number(Number(s.avg_selling_price).toFixed(2)) : null,
        avg_bank_settlement: s.avg_bank_settlement != null ? Number(Number(s.avg_bank_settlement).toFixed(2)) : null,
      });
    }
  }

  // 4. Sheet 4: Export Info
  const meta = wb.addWorksheet('Export Info');
  meta.addRow(['Report', title]);
  meta.addRow(['Date Range', rangeLabel]);
  meta.addRow(['Total Listings Exported', pivotedListings.length]);
  meta.addRow(['Distinct Dates Compared', distinctDates.length]);
  meta.addRow(['Dates', distinctDates.map(d => formatActiveListingDateLabel(d)).join(', ')]);
  meta.addRow(['New SKUs in Export', newItems.length]);
  meta.addRow(['Generated At', new Date().toISOString()]);
  meta.getColumn(1).width = 24;
  meta.getColumn(2).width = 44;

  return wb.xlsx.writeBuffer();
}

/**
 * Build styled multi-sheet workbook for Monthly Median Settlement Analysis.
 */
async function buildMonthlySettlementWorkbook(rows, {
  monthLabel = '',
  compareMonthLabel = '',
  compareRows = [],
  summaryRows = [],
  title = 'Flipkart Active Listings - Monthly Median Settlement Report',
} = {}) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Flipkart Scraper';
  wb.created = new Date();

  const fmtD = (val) => {
    if (!val) return '';
    return val.toISOString ? val.toISOString().slice(0, 10) : String(val).slice(0, 10);
  };

  // 1. Sheet 1: Monthly SKU Settlement
  const ws = wb.addWorksheet('SKU Monthly Median', {
    views: [{ state: 'frozen', ySplit: 1, xSplit: 2 }],
  });

  ws.columns = [
    { header: 'Month', key: 'month_label', width: 14 },
    { header: 'Seller SKU', key: 'sku', width: 28 },
    { header: 'FSN', key: 'fsn', width: 20 },
    { header: 'Listing ID', key: 'listing_id', width: 30 },
    { header: 'Product Title', key: 'product_title', width: 40 },
    { header: 'Sub-category', key: 'sub_category', width: 20 },
    { header: 'Days Active', key: 'days_tracked', width: 14 },
    { header: 'Median Settlement (₹)', key: 'median_settlement', width: 22 },
    { header: 'Min Settlement (₹)', key: 'min_settlement', width: 18 },
    { header: 'Max Settlement (₹)', key: 'max_settlement', width: 18 },
    { header: 'Median Selling Price (₹)', key: 'median_selling_price', width: 24 },
    { header: 'Min Selling Price (₹)', key: 'min_selling_price', width: 20 },
    { header: 'Max Selling Price (₹)', key: 'max_selling_price', width: 20 },
    { header: 'Catalog MRP (₹)', key: 'mrp', width: 16 },
    { header: 'First Discovered Date', key: 'first_seen_on', width: 20 },
  ];

  const header = ws.getRow(1);
  header.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  header.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FF0F766E' }, // Emerald / Teal
  };
  header.alignment = { vertical: 'middle', horizontal: 'center' };

  for (const r of rows) {
    const medSettlement = r.median_settlement != null ? Number(Number(r.median_settlement).toFixed(2)) : null;
    const medPrice = r.median_selling_price != null ? Number(Number(r.median_selling_price).toFixed(2)) : null;
    const addedRow = ws.addRow({
      month_label: r.month_label || monthLabel || '',
      sku: r.sku || '',
      fsn: r.fsn || '',
      listing_id: r.listing_id || '',
      product_title: r.product_title || '',
      sub_category: r.sub_category || '',
      days_tracked: Number(r.days_tracked || 0),
      median_settlement: medSettlement,
      min_settlement: r.min_settlement != null ? Number(Number(r.min_settlement).toFixed(2)) : null,
      max_settlement: r.max_settlement != null ? Number(Number(r.max_settlement).toFixed(2)) : null,
      median_selling_price: medPrice,
      min_selling_price: r.min_selling_price != null ? Number(Number(r.min_selling_price).toFixed(2)) : null,
      max_selling_price: r.max_selling_price != null ? Number(Number(r.max_selling_price).toFixed(2)) : null,
      mrp: r.mrp != null ? Number(Number(r.mrp).toFixed(2)) : null,
      first_seen_on: fmtD(r.first_seen_on),
    });

    const settCell = addedRow.getCell('median_settlement');
    settCell.font = { bold: true, color: { argb: 'FF0F766E' } };
  }

  // 2. Sheet 2: Month-over-Month Comparison (if compareRows provided)
  if (compareRows && compareRows.length > 0) {
    const wsComp = wb.addWorksheet('Month-over-Month Compare', {
      views: [{ state: 'frozen', ySplit: 1, xSplit: 2 }],
    });

    wsComp.columns = [
      { header: 'Seller SKU', key: 'sku', width: 28 },
      { header: 'FSN', key: 'fsn', width: 20 },
      { header: 'Product Title', key: 'product_title', width: 36 },
      { header: `${compareMonthLabel || 'Prior Month'} Med Settlement (₹)`, key: 'med_settlement_1', width: 26 },
      { header: `${monthLabel || 'Current Month'} Med Settlement (₹)`, key: 'med_settlement_2', width: 26 },
      { header: 'Settlement Diff (₹)', key: 'settlement_diff', width: 20 },
      { header: 'Settlement Diff (%)', key: 'settlement_diff_pct', width: 20 },
      { header: `${compareMonthLabel || 'Prior Month'} Med Price (₹)`, key: 'med_price_1', width: 24 },
      { header: `${monthLabel || 'Current Month'} Med Price (₹)`, key: 'med_price_2', width: 24 },
      { header: 'Price Diff (₹)', key: 'price_diff', width: 18 },
    ];

    const hComp = wsComp.getRow(1);
    hComp.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    hComp.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FF312E81' }, // Indigo
    };
    hComp.alignment = { vertical: 'middle', horizontal: 'center' };

    for (const c of compareRows) {
      const s1 = c.med_settlement_1 != null ? Number(c.med_settlement_1) : null;
      const s2 = c.med_settlement_2 != null ? Number(c.med_settlement_2) : null;
      const sDiff = (s1 != null && s2 != null) ? Number((s2 - s1).toFixed(2)) : (c.settlement_diff != null ? Number(c.settlement_diff) : null);
      const sPct = (s1 && s2 != null) ? Number((((s2 - s1) / s1) * 100).toFixed(2)) : null;

      const p1 = c.med_price_1 != null ? Number(c.med_price_1) : null;
      const p2 = c.med_price_2 != null ? Number(c.med_price_2) : null;
      const pDiff = (p1 != null && p2 != null) ? Number((p2 - p1).toFixed(2)) : (c.price_diff != null ? Number(c.price_diff) : null);

      const added = wsComp.addRow({
        sku: c.sku || '',
        fsn: c.fsn || '',
        product_title: c.product_title || '',
        med_settlement_1: s1,
        med_settlement_2: s2,
        settlement_diff: sDiff,
        settlement_diff_pct: sPct != null ? `${sPct > 0 ? '+' : ''}${sPct}%` : '—',
        med_price_1: p1,
        med_price_2: p2,
        price_diff: pDiff,
      });

      if (sDiff != null) {
        const diffCell = added.getCell('settlement_diff');
        if (sDiff > 0) {
          diffCell.font = { bold: true, color: { argb: 'FF059669' } };
        } else if (sDiff < 0) {
          diffCell.font = { bold: true, color: { argb: 'FFDC2626' } };
        }
      }
    }
  }

  // 3. Sheet 3: Monthly Overview
  if (summaryRows && summaryRows.length > 0) {
    const wsSummary = wb.addWorksheet('Monthly Overview', {
      views: [{ state: 'frozen', ySplit: 1 }],
    });

    wsSummary.columns = [
      { header: 'Month', key: 'month_label', width: 16 },
      { header: 'Active SKUs Tracked', key: 'total_skus', width: 22 },
      { header: 'New SKUs Discovered', key: 'new_skus', width: 22 },
      { header: 'Catalog Median Settlement (₹)', key: 'catalog_median_settlement', width: 28 },
      { header: 'Catalog Median Selling Price (₹)', key: 'catalog_median_price', width: 30 },
      { header: 'Days Active in Month', key: 'days_tracked', width: 22 },
    ];

    const hSum = wsSummary.getRow(1);
    hSum.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    hSum.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FF0F172A' },
    };
    hSum.alignment = { vertical: 'middle', horizontal: 'center' };

    for (const s of summaryRows) {
      wsSummary.addRow({
        month_label: s.month_label || '',
        total_skus: Number(s.total_skus || s.unique_skus || 0),
        new_skus: Number(s.new_skus || s.new_discovered || 0),
        catalog_median_settlement: s.catalog_median_settlement != null ? Number(Number(s.catalog_median_settlement).toFixed(2)) : null,
        catalog_median_price: s.catalog_median_price != null ? Number(Number(s.catalog_median_price).toFixed(2)) : null,
        days_tracked: Number(s.days_tracked || s.days_active || 0),
      });
    }
  }

  // 4. Sheet 4: Export Info
  const meta = wb.addWorksheet('Export Info');
  meta.addRow(['Report', title]);
  meta.addRow(['Month Filter', monthLabel || 'All Months']);
  if (compareMonthLabel) {
    meta.addRow(['Comparison Month', compareMonthLabel]);
  }
  meta.addRow(['SKU Records Count', rows.length]);
  meta.addRow(['Calculation Method', 'PERCENTILE_CONT(0.5) - Exact Mathematical Median']);
  meta.addRow(['Generated At', new Date().toISOString()]);
  meta.getColumn(1).width = 26;
  meta.getColumn(2).width = 54;

  return wb.xlsx.writeBuffer();
}

/**
 * Build multi-sheet workbook for Reviews & Ratings export.
 * Sheets:
 *  1. Product Summary (ASIN/FSN, Title, Brand, Avg Rating, Total Ratings, Breakdown 5★-1★)
 *  2. Day-Wise Velocity (Daily new reviews and ratings velocity)
 *  3. Customer Reviews (Detailed customer reviews, sentiment, verified, images)
 *  4. Export Info (Meta metadata)
 */
async function buildReviewsExportWorkbook({ products = [], daily = [], reviews = [], marketplace = 'all', title = 'Reviews & Rating Intelligence Report' } = {}) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Scraper Review Intelligence';
  wb.created = new Date();

  // 1. Product Summary
  const wsProd = wb.addWorksheet('Products Summary', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });
  wsProd.columns = [
    { header: 'Marketplace', key: 'marketplace', width: 14 },
    { header: 'Identifier (ASIN/FSN)', key: 'identifier', width: 20 },
    { header: 'Product Title', key: 'title', width: 44 },
    { header: 'Brand', key: 'brand', width: 18 },
    { header: 'Avg Rating (★)', key: 'average_rating', width: 15 },
    { header: 'Total Ratings', key: 'total_ratings', width: 15 },
    { header: 'Total Reviews', key: 'total_reviews', width: 15 },
    { header: '5★ Count', key: 'star_5_count', width: 12 },
    { header: '4★ Count', key: 'star_4_count', width: 12 },
    { header: '3★ Count', key: 'star_3_count', width: 12 },
    { header: '2★ Count', key: 'star_2_count', width: 12 },
    { header: '1★ Count', key: 'star_1_count', width: 12 },
    { header: 'Status', key: 'scrape_status', width: 12 },
    { header: 'Last Scraped At', key: 'last_scraped_at', width: 22 },
  ];
  const hProd = wsProd.getRow(1);
  hProd.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  hProd.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
  hProd.alignment = { vertical: 'middle', horizontal: 'center' };

  for (const p of products) {
    wsProd.addRow({
      marketplace: (p.marketplace || '').toUpperCase(),
      identifier: p.identifier || '',
      title: p.title || '',
      brand: p.brand || '',
      average_rating: p.average_rating != null ? Number(p.average_rating) : null,
      total_ratings: p.total_ratings != null ? Number(p.total_ratings) : null,
      total_reviews: p.total_reviews != null ? Number(p.total_reviews) : null,
      star_5_count: p.star_5_count != null ? Number(p.star_5_count) : 0,
      star_4_count: p.star_4_count != null ? Number(p.star_4_count) : 0,
      star_3_count: p.star_3_count != null ? Number(p.star_3_count) : 0,
      star_2_count: p.star_2_count != null ? Number(p.star_2_count) : 0,
      star_1_count: p.star_1_count != null ? Number(p.star_1_count) : 0,
      scrape_status: p.scrape_status || 'ok',
      last_scraped_at: p.last_scraped_at ? new Date(p.last_scraped_at).toISOString().replace('T', ' ').slice(0, 19) : '',
    });
  }

  // 2. Day-Wise Velocity
  const wsDaily = wb.addWorksheet('Day-Wise Velocity', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });
  wsDaily.columns = [
    { header: 'Marketplace', key: 'marketplace', width: 14 },
    { header: 'Identifier', key: 'identifier', width: 18 },
    { header: 'Review Date', key: 'review_date', width: 15 },
    { header: 'New Reviews', key: 'review_count', width: 14 },
    { header: 'Avg Rating on Day', key: 'avg_rating', width: 18 },
    { header: '5★ Reviews', key: 'star_5', width: 12 },
    { header: '4★ Reviews', key: 'star_4', width: 12 },
    { header: '3★ Reviews', key: 'star_3', width: 12 },
    { header: '2★ Reviews', key: 'star_2', width: 12 },
    { header: '1★ Reviews', key: 'star_1', width: 12 },
  ];
  const hDaily = wsDaily.getRow(1);
  hDaily.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  hDaily.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F766E' } }; // Teal
  hDaily.alignment = { vertical: 'middle', horizontal: 'center' };

  for (const d of daily) {
    const rawDate = d.day || d.review_date;
    const dateStr = rawDate instanceof Date ? rawDate.toISOString().slice(0, 10) : (rawDate ? String(rawDate).slice(0, 10) : '');
    const count = d.new_reviews != null ? Number(d.new_reviews) : (d.review_count != null ? Number(d.review_count) : 0);
    wsDaily.addRow({
      marketplace: (d.marketplace || '').toUpperCase(),
      identifier: d.identifier || '',
      review_date: dateStr,
      review_count: count,
      avg_rating: d.avg_rating != null ? Number(Number(d.avg_rating).toFixed(2)) : null,
      star_5: d.star_5 != null ? Number(d.star_5) : 0,
      star_4: d.star_4 != null ? Number(d.star_4) : 0,
      star_3: d.star_3 != null ? Number(d.star_3) : 0,
      star_2: d.star_2 != null ? Number(d.star_2) : 0,
      star_1: d.star_1 != null ? Number(d.star_1) : 0,
    });
  }

  // 3. Customer Reviews
  const wsReviews = wb.addWorksheet('Customer Reviews', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });
  wsReviews.columns = [
    { header: 'Marketplace', key: 'marketplace', width: 14 },
    { header: 'Identifier', key: 'identifier', width: 18 },
    { header: 'Review Date', key: 'review_date', width: 15 },
    { header: 'Rating (★)', key: 'rating', width: 12 },
    { header: 'Sentiment', key: 'sentiment', width: 14 },
    { header: 'Size', key: 'size', width: 14 },
    { header: 'Colour / Color', key: 'color', width: 18 },
    { header: 'Purchased Variant', key: 'variant', width: 28 },
    { header: 'Review Title', key: 'review_title', width: 30 },
    { header: 'Review Body', key: 'review_body', width: 60 },
    { header: 'Author', key: 'author', width: 22 },
    { header: 'Location', key: 'author_location', width: 22 },
    { header: 'Verified Purchase', key: 'verified_purchase', width: 18 },
    { header: 'Helpful Votes', key: 'helpful_count', width: 14 },
    { header: 'Photos Attached', key: 'photos_count', width: 15 },
    { header: 'Photo URLs', key: 'photo_urls', width: 45 },
    { header: 'Review URL', key: 'review_url', width: 40 },
  ];
  const hReviews = wsReviews.getRow(1);
  hReviews.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  hReviews.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF4338CA' } }; // Indigo
  hReviews.alignment = { vertical: 'middle', horizontal: 'center' };

  wsReviews.getColumn('size').alignment = { horizontal: 'center', vertical: 'top' };
  wsReviews.getColumn('color').alignment = { horizontal: 'center', vertical: 'top' };
  wsReviews.getColumn('variant').alignment = { wrapText: true, vertical: 'top' };

  // Track size-wise aggregation
  const sizeMap = new Map();

  for (const r of reviews) {
    const rRating = Number(r.rating || 0);
    const sentiment = rRating >= 4 ? 'Positive' : (rRating === 3 ? 'Neutral' : (rRating > 0 ? 'Negative' : 'Unknown'));
    let imagesArr = [];
    if (Array.isArray(r.images)) {
      imagesArr = r.images;
    } else if (typeof r.images === 'string') {
      try { imagesArr = JSON.parse(r.images); } catch (_) { imagesArr = [r.images]; }
    }

    const prodMap = new Map();
    for (const p of products) {
      prodMap.set(`${(p.marketplace || '').toLowerCase()}:${(p.identifier || '').toUpperCase()}`, p);
    }

    const key = `${(r.marketplace || '').toLowerCase()}:${(r.identifier || '').toUpperCase()}`;
    const matched = prodMap.get(key) || {};

    const sizeKey = (r.size || '').trim() || 'Unspecified';
    if (!sizeMap.has(sizeKey)) {
      sizeMap.set(sizeKey, { size: sizeKey, total: 0, ratingSum: 0, s5: 0, s4: 0, s3: 0, s2: 0, s1: 0, photos: 0 });
    }
    const sm = sizeMap.get(sizeKey);
    sm.total += 1;
    if (rRating) {
      sm.ratingSum += rRating;
      if (rRating === 5) sm.s5 += 1;
      else if (rRating === 4) sm.s4 += 1;
      else if (rRating === 3) sm.s3 += 1;
      else if (rRating === 2) sm.s2 += 1;
      else if (rRating === 1) sm.s1 += 1;
    }
    if (imagesArr.length > 0) sm.photos += imagesArr.length;

    wsReviews.addRow({
      marketplace: (r.marketplace || '').toUpperCase(),
      identifier: r.identifier || '',
      product_title: r.product_title || matched.title || '',
      product_brand: r.product_brand || matched.brand || '',
      review_date: r.review_date instanceof Date ? r.review_date.toISOString().slice(0, 10) : (r.review_date || r.review_date_raw || ''),
      rating: rRating || null,
      sentiment,
      size: r.size || '—',
      color: r.color || '—',
      variant: r.variant || '—',
      review_title: r.review_title || '',
      review_body: r.review_body || '',
      author: r.author || 'Anonymous',
      author_location: r.author_location || '',
      verified_purchase: r.verified_purchase ? 'YES' : 'NO',
      helpful_count: r.helpful_count != null ? Number(r.helpful_count) : 0,
      photos_count: imagesArr.length,
      photo_urls: imagesArr.join(', '),
      review_url: r.review_url || '',
    });
  }

  // 4. Size-Wise Breakdown Sheet
  if (sizeMap.size > 0) {
    const wsSize = wb.addWorksheet('Size-Wise Breakdown', {
      views: [{ state: 'frozen', ySplit: 1 }],
    });
    wsSize.columns = [
      { header: 'Size', key: 'size', width: 16 },
      { header: 'Total Reviews', key: 'total', width: 14 },
      { header: 'Avg Rating (★)', key: 'avg', width: 15 },
      { header: '5★ Count', key: 's5', width: 12 },
      { header: '4★ Count', key: 's4', width: 12 },
      { header: '3★ Count', key: 's3', width: 12 },
      { header: '2★ Count', key: 's2', width: 12 },
      { header: '1★ Count', key: 's1', width: 12 },
      { header: 'Positive %', key: 'pos_pct', width: 14 },
      { header: 'Negative %', key: 'neg_pct', width: 14 },
      { header: 'Customer Photos', key: 'photos', width: 16 },
    ];
    const hSize = wsSize.getRow(1);
    hSize.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    hSize.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF7C3AED' } }; // Violet
    hSize.alignment = { vertical: 'middle', horizontal: 'center' };

    for (const sm of Array.from(sizeMap.values()).sort((a, b) => b.total - a.total)) {
      const avg = sm.total > 0 && sm.ratingSum > 0 ? Number((sm.ratingSum / sm.total).toFixed(2)) : null;
      const posPct = sm.total > 0 ? `${Math.round(((sm.s5 + sm.s4) / sm.total) * 100)}%` : '0%';
      const negPct = sm.total > 0 ? `${Math.round(((sm.s2 + sm.s1) / sm.total) * 100)}%` : '0%';
      wsSize.addRow({
        size: sm.size,
        total: sm.total,
        avg,
        s5: sm.s5,
        s4: sm.s4,
        s3: sm.s3,
        s2: sm.s2,
        s1: sm.s1,
        pos_pct: posPct,
        neg_pct: negPct,
        photos: sm.photos,
      });
    }
  }

  // 4. Export Info Meta
  const meta = wb.addWorksheet('Export Info');
  meta.addRow(['Report', title]);
  meta.addRow(['Marketplace Filter', marketplace.toUpperCase()]);
  meta.addRow(['Total Products Tracked', products.length]);
  meta.addRow(['Day-Wise Records', daily.length]);
  meta.addRow(['Customer Reviews Exported', reviews.length]);
  meta.addRow(['Generated At', new Date().toISOString()]);
  meta.addRow(['Engine', 'Scraper Reviews Intelligence v2.0']);
  meta.getColumn(1).width = 26;
  meta.getColumn(2).width = 60;

  return wb.xlsx.writeBuffer();
}

/**
 * Dedicated Written Reviews Workbook where Sheet 1 is specifically the written customer reviews.
 * Optimized for users analyzing customer feedback, review text, ratings, and attached photos.
 */
async function buildWrittenReviewsWorkbook({
  reviews = [],
  product = null,
  products = [],
  marketplace = 'all',
  title = 'Written Customer Reviews Export',
} = {}) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Scraper Review Intelligence';
  wb.created = new Date();

  // 1. Written Reviews - Primary First Sheet
  const wsReviews = wb.addWorksheet('Written Reviews', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });
  wsReviews.columns = [
    { header: 'Marketplace', key: 'marketplace', width: 14 },
    { header: 'Identifier (ASIN/FSN)', key: 'identifier', width: 20 },
    { header: 'Product Title', key: 'product_title', width: 38 },
    { header: 'Brand', key: 'product_brand', width: 18 },
    { header: 'Review Date', key: 'review_date', width: 15 },
    { header: 'Rating (★)', key: 'rating', width: 13 },
    { header: 'Sentiment', key: 'sentiment', width: 14 },
    { header: 'Size', key: 'size', width: 14 },
    { header: 'Colour / Color', key: 'color', width: 18 },
    { header: 'Purchased Variant', key: 'variant', width: 28 },
    { header: 'Review Title / Headline', key: 'review_title', width: 32 },
    { header: 'Written Review Text', key: 'review_body', width: 65 },
    { header: 'Customer Name', key: 'author', width: 22 },
    { header: 'Location', key: 'author_location', width: 18 },
    { header: 'Verified Purchase', key: 'verified_purchase', width: 18 },
    { header: 'Helpful Votes', key: 'helpful_count', width: 14 },
    { header: 'Photos Attached', key: 'photos_count', width: 16 },
    { header: 'Photo URLs', key: 'photo_urls', width: 45 },
    { header: 'Review Source Link', key: 'review_url', width: 40 },
  ];

  const hReviews = wsReviews.getRow(1);
  hReviews.height = 28;
  hReviews.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 11 };
  hReviews.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF312E81' } }; // Indigo-900
  hReviews.alignment = { vertical: 'middle', horizontal: 'center' };

  wsReviews.getColumn('review_body').alignment = { wrapText: true, vertical: 'top' };
  wsReviews.getColumn('review_title').alignment = { wrapText: true, vertical: 'top' };
  wsReviews.getColumn('product_title').alignment = { wrapText: true, vertical: 'top' };
  wsReviews.getColumn('review_date').alignment = { horizontal: 'center', vertical: 'top' };
  wsReviews.getColumn('rating').alignment = { horizontal: 'center', vertical: 'top' };
  wsReviews.getColumn('sentiment').alignment = { horizontal: 'center', vertical: 'top' };
  wsReviews.getColumn('size').alignment = { horizontal: 'center', vertical: 'top' };
  wsReviews.getColumn('color').alignment = { horizontal: 'center', vertical: 'top' };
  wsReviews.getColumn('variant').alignment = { wrapText: true, vertical: 'top' };
  wsReviews.getColumn('verified_purchase').alignment = { horizontal: 'center', vertical: 'top' };
  wsReviews.getColumn('helpful_count').alignment = { horizontal: 'center', vertical: 'top' };
  wsReviews.getColumn('photos_count').alignment = { horizontal: 'center', vertical: 'top' };
  wsReviews.getColumn('marketplace').alignment = { horizontal: 'center', vertical: 'top' };
  wsReviews.getColumn('identifier').alignment = { horizontal: 'center', vertical: 'top' };

  const prodMap = new Map();
  if (product) prodMap.set(`${(product.marketplace || '').toLowerCase()}:${(product.identifier || '').toUpperCase()}`, product);
  for (const p of products) {
    prodMap.set(`${(p.marketplace || '').toLowerCase()}:${(p.identifier || '').toUpperCase()}`, p);
  }

  // Track size-wise aggregation for written reviews
  const sizeMap = new Map();

  for (const r of reviews) {
    const rRating = Number(r.rating || 0);
    const sentiment = rRating >= 4 ? 'Positive' : (rRating === 3 ? 'Neutral' : (rRating > 0 ? 'Negative' : 'Unknown'));
    let imagesArr = [];
    if (Array.isArray(r.images)) {
      imagesArr = r.images;
    } else if (typeof r.images === 'string') {
      try { imagesArr = JSON.parse(r.images); } catch (_) { imagesArr = [r.images]; }
    }

    const mkt = (r.marketplace || (product && product.marketplace) || marketplace || '').toUpperCase();
    const ident = r.identifier || (product && product.identifier) || '';
    const key = `${mkt.toLowerCase()}:${ident.toUpperCase()}`;
    const matched = prodMap.get(key) || product || {};
    const prodTitle = r.product_title || matched.title || '';
    const prodBrand = r.product_brand || matched.brand || '';

    const sizeKey = (r.size || '').trim() || 'Unspecified';
    if (!sizeMap.has(sizeKey)) {
      sizeMap.set(sizeKey, { size: sizeKey, total: 0, ratingSum: 0, s5: 0, s4: 0, s3: 0, s2: 0, s1: 0, photos: 0 });
    }
    const sm = sizeMap.get(sizeKey);
    sm.total += 1;
    if (rRating) {
      sm.ratingSum += rRating;
      if (rRating === 5) sm.s5 += 1;
      else if (rRating === 4) sm.s4 += 1;
      else if (rRating === 3) sm.s3 += 1;
      else if (rRating === 2) sm.s2 += 1;
      else if (rRating === 1) sm.s1 += 1;
    }
    if (imagesArr.length > 0) sm.photos += imagesArr.length;

    const row = wsReviews.addRow({
      marketplace: mkt,
      identifier: ident,
      product_title: prodTitle,
      product_brand: prodBrand,
      review_date: r.review_date instanceof Date ? r.review_date.toISOString().slice(0, 10) : (r.review_date || r.review_date_raw || ''),
      rating: rRating ? `${rRating} ★` : '',
      sentiment,
      size: r.size || '—',
      color: r.color || '—',
      variant: r.variant || '—',
      review_title: r.review_title || '',
      review_body: r.review_body || '',
      author: r.author || 'Anonymous',
      author_location: r.author_location || '',
      verified_purchase: r.verified_purchase ? 'YES' : 'NO',
      helpful_count: r.helpful_count != null ? Number(r.helpful_count) : 0,
      photos_count: imagesArr.length,
      photo_urls: imagesArr.join(', '),
      review_url: r.review_url || '',
    });

    const cellSentiment = row.getCell('sentiment');
    if (sentiment === 'Positive') {
      cellSentiment.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDCFCE7' } };
      cellSentiment.font = { color: { argb: 'FF15803D' }, bold: true };
    } else if (sentiment === 'Neutral') {
      cellSentiment.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEF9C3' } };
      cellSentiment.font = { color: { argb: 'FFCA8A04' }, bold: true };
    } else if (sentiment === 'Negative') {
      cellSentiment.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEE2E2' } };
      cellSentiment.font = { color: { argb: 'FFB91C1C' }, bold: true };
    }
  }

  wsReviews.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: 1, column: 19 },
  };

  // 2. Size-Wise Breakdown Tab
  if (sizeMap.size > 0) {
    const wsSize = wb.addWorksheet('Size-Wise Breakdown', {
      views: [{ state: 'frozen', ySplit: 1 }],
    });
    wsSize.columns = [
      { header: 'Size', key: 'size', width: 16 },
      { header: 'Total Reviews', key: 'total', width: 14 },
      { header: 'Avg Rating (★)', key: 'avg', width: 15 },
      { header: '5★ Count', key: 's5', width: 12 },
      { header: '4★ Count', key: 's4', width: 12 },
      { header: '3★ Count', key: 's3', width: 12 },
      { header: '2★ Count', key: 's2', width: 12 },
      { header: '1★ Count', key: 's1', width: 12 },
      { header: 'Positive %', key: 'pos_pct', width: 14 },
      { header: 'Negative %', key: 'neg_pct', width: 14 },
      { header: 'Customer Photos', key: 'photos', width: 16 },
    ];
    const hSize = wsSize.getRow(1);
    hSize.height = 26;
    hSize.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    hSize.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF7C3AED' } }; // Violet
    hSize.alignment = { vertical: 'middle', horizontal: 'center' };

    for (const sm of Array.from(sizeMap.values()).sort((a, b) => b.total - a.total)) {
      const avg = sm.total > 0 && sm.ratingSum > 0 ? Number((sm.ratingSum / sm.total).toFixed(2)) : null;
      const posPct = sm.total > 0 ? `${Math.round(((sm.s5 + sm.s4) / sm.total) * 100)}%` : '0%';
      const negPct = sm.total > 0 ? `${Math.round(((sm.s2 + sm.s1) / sm.total) * 100)}%` : '0%';
      wsSize.addRow({
        size: sm.size,
        total: sm.total,
        avg,
        s5: sm.s5,
        s4: sm.s4,
        s3: sm.s3,
        s2: sm.s2,
        s1: sm.s1,
        pos_pct: posPct,
        neg_pct: negPct,
        photos: sm.photos,
      });
    }
  }

  // 2. Product Summary Tab
  const allProds = product ? [product] : products;
  if (allProds.length > 0) {
    const wsProd = wb.addWorksheet('Product Ratings Summary', {
      views: [{ state: 'frozen', ySplit: 1 }],
    });
    wsProd.columns = [
      { header: 'Marketplace', key: 'marketplace', width: 14 },
      { header: 'Identifier', key: 'identifier', width: 20 },
      { header: 'Product Title', key: 'title', width: 44 },
      { header: 'Brand', key: 'brand', width: 18 },
      { header: 'Avg Rating (★)', key: 'average_rating', width: 15 },
      { header: 'Total Ratings', key: 'total_ratings', width: 15 },
      { header: 'Total Reviews', key: 'total_reviews', width: 15 },
      { header: '5★ Count', key: 'star_5_count', width: 12 },
      { header: '4★ Count', key: 'star_4_count', width: 12 },
      { header: '3★ Count', key: 'star_3_count', width: 12 },
      { header: '2★ Count', key: 'star_2_count', width: 12 },
      { header: '1★ Count', key: 'star_1_count', width: 12 },
      { header: 'Status', key: 'scrape_status', width: 12 },
      { header: 'Last Scraped At', key: 'last_scraped_at', width: 22 },
    ];
    const hProd = wsProd.getRow(1);
    hProd.height = 26;
    hProd.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    hProd.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
    hProd.alignment = { vertical: 'middle', horizontal: 'center' };

    for (const p of allProds) {
      wsProd.addRow({
        marketplace: (p.marketplace || '').toUpperCase(),
        identifier: p.identifier || '',
        title: p.title || '',
        brand: p.brand || '',
        average_rating: p.average_rating != null ? Number(p.average_rating) : null,
        total_ratings: p.total_ratings != null ? Number(p.total_ratings) : null,
        total_reviews: p.total_reviews != null ? Number(p.total_reviews) : null,
        star_5_count: p.star_5_count != null ? Number(p.star_5_count) : 0,
        star_4_count: p.star_4_count != null ? Number(p.star_4_count) : 0,
        star_3_count: p.star_3_count != null ? Number(p.star_3_count) : 0,
        star_2_count: p.star_2_count != null ? Number(p.star_2_count) : 0,
        star_1_count: p.star_1_count != null ? Number(p.star_1_count) : 0,
        scrape_status: p.scrape_status || 'ok',
        last_scraped_at: p.last_scraped_at ? new Date(p.last_scraped_at).toISOString().replace('T', ' ').slice(0, 19) : '',
      });
    }
  }

  // 3. Meta Tab
  const meta = wb.addWorksheet('Export Info');
  meta.addRow(['Report', title]);
  meta.addRow(['Export Type', 'Written Customer Reviews (Text & Photos)']);
  meta.addRow(['Marketplace Filter', marketplace.toUpperCase()]);
  meta.addRow(['Customer Reviews Exported', reviews.length]);
  meta.addRow(['Generated At', new Date().toISOString()]);
  meta.addRow(['Engine', 'Scraper Review Intelligence']);
  meta.getColumn(1).width = 26;
  meta.getColumn(2).width = 60;

  return wb.xlsx.writeBuffer();
}

/**
 * Professional Excel Export for Amazon ASIN Scraper
 */
async function buildAmazonAsinScrapeWorkbook({ job, items = [], title = 'Amazon ASIN Product Scraping Report' } = {}) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Scraper';
  wb.created = new Date();

  // 1. ASIN Products Sheet
  const ws = wb.addWorksheet('ASIN Products', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });

  ws.columns = [
    { header: '#', key: 'idx', width: 6 },
    { header: 'ASIN', key: 'asin', width: 14 },
    { header: 'Product Title', key: 'title', width: 45 },
    { header: 'Brand', key: 'brand', width: 20 },
    { header: 'Selling Price (Rs)', key: 'standard_price', width: 18 },
    { header: 'MRP (Rs)', key: 'maximum_retail_price', width: 16 },
    { header: 'Discount (Rs)', key: 'discount_amount', width: 16 },
    { header: 'Discount %', key: 'discount_percent', width: 14 },
    { header: 'Rating', key: 'rating', width: 12 },
    { header: 'Reviews', key: 'review_count', width: 14 },
    { header: 'Stock Status', key: 'availability', width: 24 },
    { header: 'In Stock', key: 'in_stock', width: 12 },
    { header: 'BSR Rank', key: 'bsr_rank', width: 14 },
    { header: 'BSR Category', key: 'bsr_category', width: 26 },
    { header: 'Badges', key: 'badges', width: 20 },
    { header: 'Color', key: 'color', width: 16 },
    { header: 'Material / Fabric', key: 'material', width: 20 },
    { header: 'Manufacturer', key: 'manufacturer', width: 22 },
    { header: 'Key Features / Bullets', key: 'bullet_points', width: 50 },
    { header: 'Product URL', key: 'product_url', width: 35 },
    { header: 'Image URL', key: 'image_url', width: 35 },
    { header: 'Scrape Status', key: 'status', width: 14 },
    { header: 'Error Details', key: 'error_message', width: 28 },
    { header: 'Scraped At', key: 'scraped_at', width: 22 },
  ];

  // Header styling: Amazon Navy #232F3E with white bold text
  const header = ws.getRow(1);
  header.height = 28;
  header.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 11 };
  header.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FF232F3E' },
  };
  header.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };

  items.forEach((item, i) => {
    const isOk = item.status === 'ok';
    const row = ws.addRow({
      idx: i + 1,
      asin: item.asin,
      title: item.title || '',
      brand: item.brand || '',
      standard_price: item.standard_price != null ? Number(item.standard_price) : null,
      maximum_retail_price: item.maximum_retail_price != null ? Number(item.maximum_retail_price) : null,
      discount_amount: item.discount_amount != null ? Number(item.discount_amount) : null,
      discount_percent: item.discount_percent != null ? Number(item.discount_percent) / 100 : null,
      rating: item.rating != null ? Number(item.rating) : null,
      review_count: item.review_count != null ? Number(item.review_count) : null,
      availability: item.availability || '',
      in_stock: item.in_stock ? 'YES' : 'NO',
      bsr_rank: item.bsr_rank != null ? Number(item.bsr_rank) : null,
      bsr_category: item.bsr_category || '',
      badges: Array.isArray(item.badges) ? item.badges.join(', ') : (item.badges || ''),
      color: item.color || '',
      material: item.material || '',
      manufacturer: item.manufacturer || '',
      bullet_points: Array.isArray(item.bullet_points) ? item.bullet_points.join('\n• ') : (item.bullet_points || ''),
      product_url: item.product_url ? { text: item.product_url, hyperlink: item.product_url } : '',
      image_url: item.image_url ? { text: item.image_url, hyperlink: item.image_url } : '',
      status: String(item.status || 'ok').toUpperCase(),
      error_message: item.error_message || '',
      scraped_at: item.scraped_at ? new Date(item.scraped_at).toLocaleString('en-IN') : '',
    });

    const priceCell = row.getCell('standard_price');
    if (priceCell.value != null) priceCell.numFmt = '₹#,##0.00';

    const mrpCell = row.getCell('maximum_retail_price');
    if (mrpCell.value != null) mrpCell.numFmt = '₹#,##0.00';

    const discCell = row.getCell('discount_amount');
    if (discCell.value != null) discCell.numFmt = '₹#,##0.00';

    const discPctCell = row.getCell('discount_percent');
    if (discPctCell.value != null) discPctCell.numFmt = '0%';

    const revCell = row.getCell('review_count');
    if (revCell.value != null) revCell.numFmt = '#,##0';

    const bsrCell = row.getCell('bsr_rank');
    if (bsrCell.value != null) bsrCell.numFmt = '#,##0';

    const asinCell = row.getCell('asin');
    if (item.asin) {
      asinCell.value = {
        text: item.asin,
        hyperlink: item.product_url || `https://www.amazon.in/dp/${item.asin}`,
      };
      asinCell.font = { color: { argb: 'FF0066C0' }, underline: true };
    }

    const inStockCell = row.getCell('in_stock');
    inStockCell.alignment = { horizontal: 'center' };
    if (item.in_stock) {
      inStockCell.font = { bold: true, color: { argb: 'FF15803D' } };
    } else {
      inStockCell.font = { bold: true, color: { argb: 'FFB91C1C' } };
    }

    const statusCell = row.getCell('status');
    statusCell.alignment = { horizontal: 'center' };
    if (!isOk) {
      statusCell.font = { bold: true, color: { argb: 'FFB91C1C' } };
    }

    if (i % 2 === 1) {
      row.eachCell({ includeEmpty: true }, (cell) => {
        if (!cell.fill || cell.fill.type !== 'pattern') {
          cell.fill = {
            type: 'pattern',
            pattern: 'solid',
            fgColor: { argb: 'FFF8FAFC' },
          };
        }
      });
    }
  });

  ws.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: 1, column: 24 },
  };

  // 2. Summary & Statistics Sheet
  const meta = wb.addWorksheet('Summary & Statistics');
  meta.columns = [
    { header: 'Metric', key: 'key', width: 28 },
    { header: 'Value', key: 'value', width: 50 },
  ];

  const metaHeader = meta.getRow(1);
  metaHeader.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  metaHeader.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FFFF9900' },
  };
  metaHeader.alignment = { vertical: 'middle' };

  const okItems = items.filter((it) => it.status === 'ok');
  const inStockItems = items.filter((it) => it.in_stock);
  const outOfStockItems = items.filter((it) => !it.in_stock);
  const prices = okItems.map((it) => Number(it.standard_price)).filter((p) => Number.isFinite(p) && p > 0);
  const avgPrice = prices.length ? (prices.reduce((a, b) => a + b, 0) / prices.length).toFixed(2) : 'N/A';
  const minPrice = prices.length ? Math.min(...prices) : 'N/A';
  const maxPrice = prices.length ? Math.max(...prices) : 'N/A';
  const ratings = okItems.map((it) => Number(it.rating)).filter((r) => Number.isFinite(r) && r > 0);
  const avgRating = ratings.length ? (ratings.reduce((a, b) => a + b, 0) / ratings.length).toFixed(1) : 'N/A';

  meta.addRow(['Report Name', title]);
  meta.addRow(['Generated At', new Date().toISOString()]);
  meta.addRow(['Job ID', job?.id || 'Direct Export']);
  meta.addRow(['Job Status', (job?.status || 'completed').toUpperCase()]);
  meta.addRow(['Total ASINs Submitted', items.length]);
  meta.addRow(['Successfully Scraped', okItems.length]);
  meta.addRow(['Failed / Error Count', items.length - okItems.length]);
  meta.addRow(['Success Rate', items.length ? `${Math.round((okItems.length / items.length) * 100)}%` : '0%']);
  meta.addRow(['In Stock Products', inStockItems.length]);
  meta.addRow(['Out of Stock Products', outOfStockItems.length]);
  meta.addRow(['Average Selling Price (Rs)', avgPrice]);
  meta.addRow(['Lowest Price (Rs)', minPrice]);
  meta.addRow(['Highest Price (Rs)', maxPrice]);
  meta.addRow(['Average Rating', avgRating !== 'N/A' ? `${avgRating} ★` : 'N/A']);
  meta.addRow(['Triggered By', job?.triggered_by || 'User']);

  return wb.xlsx.writeBuffer();
}

function styleHeader(header) {
  header.font = { bold: true, color: { argb: 'FF212121' } };
  header.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FFFFE500' },
  };
  header.alignment = { vertical: 'middle', wrapText: true };
}

module.exports = {
  buildListingsWorkbook,
  buildNewListingsWorkbook,
  buildSellingPriceWorkbook,
  buildActiveListingsWorkbook,
  buildMonthlySettlementWorkbook,
  buildPriceChangeWorkbook,
  buildAmazonTop50Workbook,
  buildAmazonBsrMomentumWorkbook,
  buildAmazonAsinScrapeWorkbook,
  buildMyntraReportWorkbook,
  buildReviewsExportWorkbook,
  buildWrittenReviewsWorkbook,
  formatPriceDateHeader,
};

