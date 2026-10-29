'use strict';

const fs = require('fs');
const crypto = require('crypto');
const zlib = require('zlib');
const ExcelJS = require('exceljs');
const { parse } = require('csv-parse/sync');
const config = require('../config');

const DETAIL_HEADERS = [
  { key: 'product_name', header: 'Product Name' },
  { key: 'fsn', header: 'FSN' },
  { key: 'listing_id', header: 'Listing ID' },
  { key: 'sku_id', header: 'SKU Id' },
  { key: 'model_id', header: 'Model Id' },
  { key: 'style_code', header: 'Style Code' },
  { key: 'size', header: 'Size' },
  { key: 'color', header: 'Color' },
  { key: 'isbn', header: 'Isbn' },
  { key: 'brand', header: 'Brand' },
  { key: 'requested_quantity', header: 'Requested Quantity' },
  { key: 'dispatched_quantity', header: 'Dispatched Quantity' },
  { key: 'delivered_quantity', header: 'Delivered Quantity' },
  { key: 'wsn', header: 'WSN' },
  { key: 'order_id', header: 'Order ID' },
  { key: 'return_id', header: 'Return ID' },
  { key: 'investigation_reason', header: 'Investigation Reason' },
  { key: 'return_reason', header: 'Return Reason' },
  { key: 'spf', header: 'SPF' },
];

const BULK_ALIASES = {
  recall_id: ['recall id', 'recall_id', 'recallid'],
  current_status: ['current status', 'status'],
  warehouse_id: ['warehouse id', 'warehouse_id', 'warehouse'],
  action_date: ['last action taken on', 'last action taken', 'completed at', 'pl dispatched at'],
};

function normalizeHeader(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ');
}

function normalizeStatus(value) {
  return String(value || '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '_');
}

function cellText(value) {
  if (value == null) return '';
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') {
    if (value.text != null) return String(value.text);
    if (value.result != null) return cellText(value.result);
    if (Array.isArray(value.richText)) return value.richText.map((x) => x.text || '').join('');
    if (value.hyperlink && value.text) return String(value.text);
    return String(value);
  }
  return String(value).trim();
}

function toNumberOrNull(value) {
  const text = cellText(value);
  if (!text) return null;
  const cleaned = text.replace(/[^0-9.-]/g, '');
  if (!cleaned) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function parseFlipkartDate(raw) {
  const value = String(raw || '').trim();
  if (!value || /^n\/a$/i.test(value)) return null;

  const isoLike = value.match(
    /^(\d{4})-(\d{2})-(\d{2})[T\s](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(?:Z)?$/i
  );
  if (isoLike) {
    const [, y, m, d, hh, mm, ss = '00'] = isoLike;
    if (/z$/i.test(value)) return new Date(value);
    return dateFromKolkataParts(y, m, d, hh, mm, ss);
  }

  const ddmmyy = value.match(/^(\d{1,2})-(\d{1,2})-(\d{2,4})(?:\s+(\d{1,2}):(\d{2}))?/);
  if (ddmmyy) {
    const [, d, m, rawY, hh = '00', mm = '00'] = ddmmyy;
    const y = rawY.length === 2 ? 2000 + Number(rawY) : Number(rawY);
    return dateFromKolkataParts(y, m, d, hh, mm, 0);
  }

  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function dateFromKolkataParts(year, month, day, hour = 0, minute = 0, second = 0) {
  return new Date(
    Date.UTC(
      Number(year),
      Number(month) - 1,
      Number(day),
      Number(hour),
      Number(minute) - 330,
      Number(second)
    )
  );
}

function formatDateForSheet(date, fallback = '') {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return fallback || '';
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: process.env.DAILY_CRON_TZ || 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type)?.value || '00';
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}:${get('second')}`;
}

function buildHeaderLookup(headers, aliases) {
  const normalized = headers.map(normalizeHeader);
  const lookup = {};
  for (const [key, choices] of Object.entries(aliases)) {
    const idx = normalized.findIndex((h) => choices.includes(h));
    if (idx >= 0) lookup[key] = headers[idx];
  }
  return lookup;
}

function recallSearchId(recallId) {
  const text = String(recallId || '').trim();
  return text.replace(/^SP[_-]?/i, '').trim();
}

function parseBulkRecallCsv(csvText, { statuses = config.recallStatusFilter } = {}) {
  const records = parse(csvText, {
    columns: true,
    skip_empty_lines: true,
    relax_column_count: true,
    trim: true,
    bom: true,
  });
  if (!records.length) return [];

  const headers = Object.keys(records[0]);
  const lookup = buildHeaderLookup(headers, BULK_ALIASES);
  const allowed = new Set((statuses || []).map(normalizeStatus));
  const byKey = new Map();

  for (const row of records) {
    const recallId = cellText(row[lookup.recall_id]);
    const currentStatus = normalizeStatus(row[lookup.current_status]);
    const warehouseId = cellText(row[lookup.warehouse_id]);
    const actionRaw = cellText(row[lookup.action_date]);
    if (!recallId || !warehouseId || !currentStatus) continue;
    if (allowed.size && !allowed.has(currentStatus)) continue;
    const actionDate = parseFlipkartDate(actionRaw);
    const actionKey = actionDate ? actionDate.toISOString() : actionRaw;
    const candidate = {
      recall_id: recallId,
      recall_search_id: recallSearchId(recallId),
      warehouse_id: warehouseId,
      current_status: currentStatus,
      action_date: actionDate,
      action_key: actionKey || '',
      action_raw: actionRaw,
      raw_row: row,
    };
    const key = `${candidate.recall_id}\t${candidate.warehouse_id}\t${candidate.action_key}`;
    if (!byKey.has(key)) byKey.set(key, candidate);
  }

  return Array.from(byKey.values());
}

function mapDetailRecord(row, index) {
  const mapped = {};
  for (const col of DETAIL_HEADERS) {
    mapped[col.key] = cellText(row[col.header]);
  }
  mapped.requested_quantity = toNumberOrNull(row['Requested Quantity']);
  mapped.dispatched_quantity = toNumberOrNull(row['Dispatched Quantity']);
  mapped.delivered_quantity = toNumberOrNull(row['Delivered Quantity']);

  const rowKeySource = [
    mapped.return_id,
    mapped.order_id,
    mapped.listing_id,
    mapped.sku_id,
    mapped.fsn,
    index,
  ]
    .filter((x) => x !== null && x !== undefined && String(x).trim() !== '')
    .join('|');
  mapped.row_key = crypto.createHash('sha1').update(rowKeySource || String(index)).digest('hex');
  mapped.raw_row = row;
  return mapped;
}

function parseRecallDetailCsv(text) {
  const records = parse(text, {
    columns: true,
    skip_empty_lines: true,
    relax_column_count: true,
    trim: true,
    bom: true,
  });
  return records.map(mapDetailRecord);
}

function findZipEndOfCentralDirectory(buffer) {
  const min = Math.max(0, buffer.length - 0xffff - 22);
  for (let i = buffer.length - 22; i >= min; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) return i;
  }
  return -1;
}

function extractRecallDetailZipEntry(filePath) {
  const buffer = fs.readFileSync(filePath);
  const eocd = findZipEndOfCentralDirectory(buffer);
  if (eocd < 0) throw new Error('Recall detail ZIP is missing central directory');

  const totalEntries = buffer.readUInt16LE(eocd + 10);
  const centralDirSize = buffer.readUInt32LE(eocd + 12);
  const centralDirOffset = buffer.readUInt32LE(eocd + 16);
  const entries = [];
  let ptr = centralDirOffset;
  const centralDirEnd = centralDirOffset + centralDirSize;

  for (let i = 0; i < totalEntries && ptr < centralDirEnd; i += 1) {
    if (buffer.readUInt32LE(ptr) !== 0x02014b50) break;
    const method = buffer.readUInt16LE(ptr + 10);
    const compressedSize = buffer.readUInt32LE(ptr + 20);
    const fileNameLength = buffer.readUInt16LE(ptr + 28);
    const extraLength = buffer.readUInt16LE(ptr + 30);
    const commentLength = buffer.readUInt16LE(ptr + 32);
    const localHeaderOffset = buffer.readUInt32LE(ptr + 42);
    const nameStart = ptr + 46;
    const name = buffer.subarray(nameStart, nameStart + fileNameLength).toString('utf8');
    if (
      name &&
      !name.endsWith('/') &&
      !name.startsWith('__MACOSX/') &&
      /\.(xlsx|xls|csv)$/i.test(name)
    ) {
      entries.push({ name, method, compressedSize, localHeaderOffset });
    }
    ptr = nameStart + fileNameLength + extraLength + commentLength;
  }

  entries.sort((a, b) => {
    const score = (name) => (name.toLowerCase().endsWith('.xlsx') ? 0 : name.toLowerCase().endsWith('.csv') ? 1 : 2);
    return score(a.name) - score(b.name);
  });
  const entry = entries[0];
  if (!entry) throw new Error('Recall detail ZIP did not contain an XLSX/CSV file');
  if (buffer.readUInt32LE(entry.localHeaderOffset) !== 0x04034b50) {
    throw new Error(`Recall detail ZIP local header missing for ${entry.name}`);
  }
  const localNameLength = buffer.readUInt16LE(entry.localHeaderOffset + 26);
  const localExtraLength = buffer.readUInt16LE(entry.localHeaderOffset + 28);
  const dataStart = entry.localHeaderOffset + 30 + localNameLength + localExtraLength;
  const compressed = buffer.subarray(dataStart, dataStart + entry.compressedSize);
  let data;
  if (entry.method === 0) data = compressed;
  else if (entry.method === 8) data = zlib.inflateRawSync(compressed);
  else throw new Error(`Recall detail ZIP entry uses unsupported compression method ${entry.method}`);
  return { name: entry.name, buffer: data };
}

function detailRowsFromWorkbook(wb) {
  const ws = wb.worksheets[0];
  if (!ws) return [];

  const headerRow = ws.getRow(1);
  const headers = [];
  for (let c = 1; c <= ws.columnCount; c += 1) {
    headers[c] = cellText(headerRow.getCell(c).value);
  }

  const rows = [];
  for (let r = 2; r <= ws.rowCount; r += 1) {
    const row = ws.getRow(r);
    const record = {};
    let hasValue = false;
    for (let c = 1; c <= ws.columnCount; c += 1) {
      const header = headers[c];
      if (!header) continue;
      const value = cellText(row.getCell(c).value);
      if (value !== '') hasValue = true;
      record[header] = value;
    }
    if (hasValue) rows.push(mapDetailRecord(record, rows.length));
  }
  return rows;
}

async function parseRecallDetailWorkbook(filePath) {
  const lower = String(filePath || '').toLowerCase();
  if (lower.endsWith('.csv')) {
    return parseRecallDetailCsv(fs.readFileSync(filePath, 'utf8'));
  }

  if (lower.endsWith('.zip')) {
    const entry = extractRecallDetailZipEntry(filePath);
    const entryLower = entry.name.toLowerCase();
    if (entryLower.endsWith('.csv')) return parseRecallDetailCsv(entry.buffer.toString('utf8'));
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(entry.buffer);
    return detailRowsFromWorkbook(wb);
  }

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(filePath);
  return detailRowsFromWorkbook(wb);
}

function detailRowsToSheetValues(candidate, detailRows) {
  const dateForSheet = formatDateForSheet(candidate.action_date, candidate.action_raw || candidate.action_key);
  return (detailRows || []).map((row) => [
    candidate.warehouse_id,
    candidate.recall_id,
    dateForSheet,
    ...DETAIL_HEADERS.map((col) => row[col.key] ?? ''),
  ]);
}

module.exports = {
  DETAIL_HEADERS,
  normalizeHeader,
  normalizeStatus,
  parseFlipkartDate,
  formatDateForSheet,
  parseBulkRecallCsv,
  parseRecallDetailWorkbook,
  detailRowsToSheetValues,
  recallSearchId,
};
