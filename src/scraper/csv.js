'use strict';

const { parse } = require('csv-parse/sync');
const logger = require('../utils/logger');

/**
 * Sample Flipkart CSV headers:
 * "Listing ID","FSN","SKU ID","MRP(Rs)","Selling Price(Rs)","Benchmark Price(Rs)"
 *
 * Offer ID and downloaded date are NOT in the file — we attach those in the worker.
 */
const COLUMN_MAP = {
  listing_id: ['listing id', 'listing_id', 'listingid'],
  fsn: ['fsn', 'flipkart serial number', 'product id', 'product_id'],
  sku: ['sku id', 'sku', 'seller sku', 'seller_sku', 'skuid'],
  mrp: ['mrp(rs)', 'mrp (rs)', 'mrp', 'maximum retail price'],
  selling_price: [
    'selling price(rs)',
    'selling price (rs)',
    'selling price',
    'selling_price',
    'your selling price',
  ],
  benchmark_price: [
    'benchmark price(rs)',
    'benchmark price (rs)',
    'benchmark price',
    'benchmark_price',
  ],
};

function normalizeHeader(h) {
  return String(h || '')
    .trim()
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ');
}

function buildHeaderLookup(headers) {
  const normalized = headers.map(normalizeHeader);
  const lookup = {};

  for (const [canonical, aliases] of Object.entries(COLUMN_MAP)) {
    const idx = normalized.findIndex((h) => aliases.includes(h));
    if (idx >= 0) lookup[canonical] = headers[idx];
  }

  return lookup;
}

function toNumber(val) {
  if (val === null || val === undefined || val === '') return null;
  const cleaned = String(val).replace(/[^0-9.-]/g, '');
  if (!cleaned) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function parseOfferCsv(csvText) {
  let records;
  try {
    records = parse(csvText, {
      columns: true,
      skip_empty_lines: true,
      relax_column_count: true,
      trim: true,
      bom: true,
    });
  } catch (err) {
    logger.warn({ err: err.message }, 'csv-parse failed; returning empty listings');
    return [];
  }

  if (!records.length) return [];

  const headers = Object.keys(records[0]);
  const lookup = buildHeaderLookup(headers);
  const missing = ['listing_id', 'fsn', 'sku'].filter((k) => !lookup[k]);
  if (missing.length) {
    logger.warn({ missing, headers }, 'CSV missing expected columns — raw_row still stored');
  }

  return records.map((row) => {
    const get = (key) => {
      const header = lookup[key];
      return header ? row[header] : null;
    };

    return {
      listing_id: get('listing_id') || null,
      fsn: get('fsn') || null,
      sku: get('sku') || null,
      mrp: toNumber(get('mrp')),
      selling_price: toNumber(get('selling_price')),
      benchmark_price: toNumber(get('benchmark_price')),
      raw_row: row,
    };
  });
}

module.exports = {
  parseOfferCsv,
  COLUMN_MAP,
  normalizeHeader,
};
