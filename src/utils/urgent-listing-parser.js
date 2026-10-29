'use strict';

const xlsx = require('xlsx');
const priceDb = require('../db/priceDb');
const logger = require('./logger');

function cleanToken(s) {
  if (s == null) return '';
  return String(s).replace(/^["']|["']$/g, '').trim();
}

function isListingId(s) {
  return /^LST[A-Z0-9]{15,35}$/i.test(s);
}

function isFsn(s) {
  return /^[A-Z0-9]{15,18}$/i.test(s);
}

/**
 * Extracts { listing_id, fsn, sku } from an arbitrary row of cells/tokens.
 */
function extractFromRow(cells) {
  let listingId = null;
  let fsn = null;
  let sku = null;

  for (const cell of cells) {
    const str = cleanToken(cell);
    if (!str) continue;
    if (isListingId(str) && !listingId) {
      listingId = str.toUpperCase();
    } else if (isFsn(str) && !fsn) {
      fsn = str.toUpperCase();
    } else if (!sku && str.length >= 2 && !str.includes('http') && !str.includes('://')) {
      sku = str;
    }
  }

  // Fallback FSN from listing_id if standard LST format
  if (listingId && !fsn && listingId.startsWith('LST') && listingId.length >= 19) {
    fsn = listingId.slice(3, 19);
  }
  // Fallback listing_id from FSN
  if (fsn && !listingId) {
    listingId = `LST${fsn}`;
  }

  if (listingId && fsn) {
    return { listing_id: listingId, fsn, sku: sku || null };
  }
  return null;
}

/**
 * Parse plain text lines (CSV, TSV, or space-delimited pairs).
 */
function parseTextLines(text) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const out = [];
  for (const line of lines) {
    const parts = line.split(/[\t,;|]|\s{2,}/).map((p) => p.trim()).filter(Boolean);
    const tokens = parts.length > 1 ? parts : line.split(/\s+/).map((p) => p.trim()).filter(Boolean);
    const item = extractFromRow(tokens);
    if (item) out.push(item);
  }
  return out;
}

/**
 * Parse Excel buffer (.xlsx, .xls) using SheetJS.
 */
function parseSpreadsheetBuffer(buffer) {
  const wb = xlsx.read(buffer, { type: 'buffer' });
  const out = [];

  for (const sheetName of wb.SheetNames) {
    const sheet = wb.Sheets[sheetName];
    if (!sheet) continue;
    const rawRows = xlsx.utils.sheet_to_json(sheet, { header: 1, defval: '' });
    if (!rawRows.length) continue;

    // Detect header row in top 10 rows
    let headerRowIdx = -1;
    let lidCol = -1;
    let fsnCol = -1;
    let skuCol = -1;

    for (let r = 0; r < Math.min(rawRows.length, 10); r++) {
      const row = rawRows[r].map((c) => String(c || '').toLowerCase().trim());
      for (let c = 0; c < row.length; c++) {
        const val = row[c];
        if (lidCol === -1 && (val.includes('listing') || val === 'lid' || val === 'listing_id' || val === 'listing id')) {
          lidCol = c;
        }
        if (fsnCol === -1 && (val.includes('fsn') || val === 'product_id' || val === 'pid' || val === 'fsn_id' || val === 'product id')) {
          fsnCol = c;
        }
        if (skuCol === -1 && (val.includes('sku') || val === 'seller_sku' || val === 'seller sku')) {
          skuCol = c;
        }
      }
      if (lidCol !== -1 || fsnCol !== -1) {
        headerRowIdx = r;
        break;
      }
    }

    if (headerRowIdx !== -1) {
      for (let r = headerRowIdx + 1; r < rawRows.length; r++) {
        const row = rawRows[r];
        if (!row || !row.length) continue;
        let lid = lidCol !== -1 ? cleanToken(row[lidCol]).toUpperCase() : null;
        let f = fsnCol !== -1 ? cleanToken(row[fsnCol]).toUpperCase() : null;
        let s = skuCol !== -1 ? cleanToken(row[skuCol]) : null;

        if (lid && !f && lid.startsWith('LST') && lid.length >= 19) {
          f = lid.slice(3, 19);
        }
        if (f && !lid) {
          lid = `LST${f}`;
        }
        if (lid && f && (isListingId(lid) || isFsn(f))) {
          out.push({ listing_id: lid, fsn: f, sku: s || null });
        } else {
          const fallback = extractFromRow(row);
          if (fallback) out.push(fallback);
        }
      }
    } else {
      for (const row of rawRows) {
        if (!row || !row.length) continue;
        const item = extractFromRow(row);
        if (item) out.push(item);
      }
    }
  }

  return out;
}

/**
 * Main parser accepting fileBase64, filename, rawText, or listings array.
 */
async function parseUrgentListingsInput({ fileBase64, filename, rawText, listings } = {}) {
  let parsed = [];

  if (Array.isArray(listings) && listings.length > 0) {
    for (const item of listings) {
      if (typeof item === 'string') {
        const lineItem = extractFromRow(item.split(/\s+/));
        if (lineItem) parsed.push(lineItem);
      } else if (item && typeof item === 'object') {
        let lid = cleanToken(item.listing_id || item.listingId || item.lid).toUpperCase();
        let f = cleanToken(item.fsn || item.pid).toUpperCase();
        let s = cleanToken(item.sku);

        if (lid && !f && lid.startsWith('LST') && lid.length >= 19) {
          f = lid.slice(3, 19);
        }
        if (f && !lid) {
          lid = `LST${f}`;
        }
        if (lid && f) {
          parsed.push({ listing_id: lid, fsn: f, sku: s || null });
        }
      }
    }
  }

  if (fileBase64) {
    try {
      const buf = Buffer.from(fileBase64, 'base64');
      const lowerName = String(filename || '').toLowerCase();
      if (lowerName.endsWith('.xlsx') || lowerName.endsWith('.xls')) {
        const excelItems = parseSpreadsheetBuffer(buf);
        parsed.push(...excelItems);
      } else {
        const textStr = buf.toString('utf-8');
        const textItems = parseTextLines(textStr);
        parsed.push(...textItems);
      }
    } catch (err) {
      logger.warn({ err: err.message }, 'Failed to parse uploaded file buffer');
    }
  }

  if (rawText && typeof rawText === 'string') {
    const textItems = parseTextLines(rawText);
    parsed.push(...textItems);
  }

  // Deduplicate by listing_id
  const seenLids = new Set();
  const deduped = [];
  for (const item of parsed) {
    if (!item.listing_id || seenLids.has(item.listing_id)) continue;
    seenLids.add(item.listing_id);
    deduped.push(item);
  }

  // Enrich with database information from unique_listings if available
  if (deduped.length > 0) {
    try {
      await priceDb.ensureSchema();
      const allFsns = deduped.map((d) => d.fsn).filter(Boolean);
      const allLids = deduped.map((d) => d.listing_id).filter(Boolean);

      const { rows } = await priceDb.query(
        `SELECT listing_id, fsn, sku FROM unique_listings
         WHERE listing_id = ANY($1::text[]) OR fsn = ANY($2::text[])`,
        [allLids, allFsns]
      );

      const dbByLid = new Map(rows.map((r) => [r.listing_id, r]));
      const dbByFsn = new Map(rows.map((r) => [r.fsn, r]));

      for (const item of deduped) {
        const byLid = dbByLid.get(item.listing_id);
        if (byLid) {
          if (!item.sku && byLid.sku) item.sku = byLid.sku;
          if (!item.fsn && byLid.fsn) item.fsn = byLid.fsn;
        } else {
          const byFsn = dbByFsn.get(item.fsn);
          if (byFsn) {
            // Replace synthetic listing_id with real listing_id from DB
            if (item.listing_id.startsWith(`LST${item.fsn}`) && byFsn.listing_id) {
              item.listing_id = byFsn.listing_id;
            }
            if (!item.sku && byFsn.sku) item.sku = byFsn.sku;
          }
        }
      }
    } catch (err) {
      logger.warn({ err: err.message }, 'Catalog enrichment query skipped');
    }
  }

  return deduped;
}

/**
 * Upsert target listings into unique_listings and reset today's attempt_count
 * so they are immediately scrapeable.
 */
async function upsertTargetListings(listings) {
  if (!listings || !listings.length) return [];
  await priceDb.ensureSchema();

  const valid = listings.filter((l) => l.listing_id && l.fsn);
  if (!valid.length) return [];

  // Batch insert into unique_listings
  const BATCH = 200;
  for (let i = 0; i < valid.length; i += BATCH) {
    const chunk = valid.slice(i, i + BATCH);
    const values = [];
    const params = [];
    let p = 1;
    for (const item of chunk) {
      values.push(`($${p++},$${p++},$${p++},CURRENT_DATE,CURRENT_DATE,now())`);
      params.push(item.listing_id, item.fsn, item.sku || null);
    }
    await priceDb.query(
      `INSERT INTO unique_listings (listing_id, fsn, sku, first_seen_on, last_seen_on, updated_at)
       VALUES ${values.join(',')}
       ON CONFLICT (listing_id) DO UPDATE SET
         fsn = COALESCE(EXCLUDED.fsn, unique_listings.fsn),
         sku = COALESCE(EXCLUDED.sku, unique_listings.sku),
         last_seen_on = CURRENT_DATE,
         updated_at = now()`,
      params
    );
  }

  // Reset today's attempt_count for these listings
  const lids = valid.map((v) => v.listing_id);
  await priceDb.query(
    `UPDATE listing_selling_prices
     SET attempt_count = 0
     WHERE price_date = CURRENT_DATE
       AND listing_id = ANY($1::text[])`,
    [lids]
  );

  return valid;
}

module.exports = {
  parseUrgentListingsInput,
  upsertTargetListings,
  extractFromRow,
  parseTextLines,
  parseSpreadsheetBuffer,
};
