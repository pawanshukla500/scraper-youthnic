'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ExcelJS = require('exceljs');

process.env.DATABASE_URL ||= 'postgresql://test:test@127.0.0.1:5432/test';
process.env.FLIPKART_EMAIL ||= 'test@example.com';
process.env.FLIPKART_PASSWORD ||= 'test-password';
process.env.RECALL_STATUS_FILTER ||= 'PL_DISPATCHED,READY_FOR_PICK_UP,COMPLETED';

const {
  DETAIL_HEADERS,
  parseBulkRecallCsv,
  parseRecallDetailWorkbook,
  detailRowsToSheetValues,
  parseFlipkartDate,
} = require('../src/scraper/recallCsv');
const { normalizeRecallForLookup } = require('../src/utils/googleSheets');

function makeStoredZip(fileName, payload) {
  const name = Buffer.from(fileName, 'utf8');
  const data = Buffer.from(payload);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0, 6);
  local.writeUInt16LE(0, 8);
  local.writeUInt32LE(0, 10);
  local.writeUInt32LE(0, 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(name.length, 26);
  local.writeUInt16LE(0, 28);

  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0, 8);
  central.writeUInt16LE(0, 10);
  central.writeUInt32LE(0, 12);
  central.writeUInt32LE(0, 16);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(name.length, 28);
  central.writeUInt16LE(0, 30);
  central.writeUInt16LE(0, 32);
  central.writeUInt16LE(0, 34);
  central.writeUInt16LE(0, 36);
  central.writeUInt32LE(0, 38);
  central.writeUInt32LE(0, 42);

  const centralOffset = local.length + name.length + data.length;
  const centralSize = central.length + name.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(centralOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([local, name, data, central, name, eocd]);
}

async function main() {
  const bulk = [
    'Recall Id,Seller Id,Current Status,Warehouse Id,Recall Type,Created By,Recall Creation Date,Last Action Taken On',
    'SP_3583863,97e6,COMPLETED,sanpka 01,CUSTOMER_RETURN,Flipkart,10:00.0,2026-02-17T12:00:00.000',
    'SP_1111111,97e6,CANCELLED,malur_bts,CUSTOMER_RETURN,Flipkart,10:00.0,2026-02-17T13:00:00.000',
    'SP_2222222,97e6,PL_DISPATCHED,ulub_bts,CUSTOMER_RETURN,Flipkart,10:00.0,2026-08-07T16:01:00.000',
  ].join('\n');
  const candidates = parseBulkRecallCsv(bulk);
  assert.strictEqual(candidates.length, 2);
  assert.deepStrictEqual(
    candidates.map((x) => x.recall_id),
    ['SP_3583863', 'SP_2222222']
  );
  assert.strictEqual(candidates[0].recall_search_id, '3583863');
  assert.strictEqual(normalizeRecallForLookup('SP_3583863'), '3583863');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'recall-test-'));
  const filePath = path.join(tmpDir, '3583863.xlsx');
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Sheet1');
  ws.addRow(DETAIL_HEADERS.map((col) => col.header));
  ws.addRow([
    'Youthnic Women Kurta Palazzo Dupatta Set',
    'ETHGMWCHWPEQVQ7D',
    'LSTETHGMWCHWPEQVQ7DG6U4JL',
    'SKD9-Kanchan-Bottle Green_XL',
    'N/A',
    'SKD9-Kanchan-Bottle Green',
    'XL',
    'XL',
    'N/A',
    'Youthnic',
    '1',
    '1',
    '0',
    '1RWLXS_R',
    'OD336673235554769100',
    '3583863',
    'SEAL., TAG_ISSUE.MRP_TAG_MISSING',
    'SIZE_FIT_ISSUES',
    'NA',
  ]);
  await wb.xlsx.writeFile(filePath);

  const details = await parseRecallDetailWorkbook(filePath);
  assert.strictEqual(details.length, 1);
  assert.strictEqual(details[0].return_id, '3583863');
  assert.strictEqual(details[0].requested_quantity, 1);

  const zipPath = path.join(tmpDir, '3583863.zip');
  const xlsxBuffer = await wb.xlsx.writeBuffer();
  fs.writeFileSync(zipPath, makeStoredZip('3583863.xlsx', xlsxBuffer));
  const zippedDetails = await parseRecallDetailWorkbook(zipPath);
  assert.strictEqual(zippedDetails.length, 1);
  assert.strictEqual(zippedDetails[0].return_id, '3583863');
  assert.strictEqual(zippedDetails[0].requested_quantity, 1);

  const values = detailRowsToSheetValues(
    {
      ...candidates[0],
      action_date: parseFlipkartDate('2026-02-17T12:00:00.000'),
      action_key: '2026-02-17T12:00:00.000',
      action_raw: '2026-02-17T12:00:00.000',
    },
    details
  );
  assert.strictEqual(values.length, 1);
  assert.strictEqual(values[0].length, 22);
  assert.deepStrictEqual(values[0].slice(0, 4), [
    'sanpka 01',
    'SP_3583863',
    '2026-02-17 12:00:00',
    'Youthnic Women Kurta Palazzo Dupatta Set',
  ]);

  fs.rmSync(tmpDir, { recursive: true, force: true });
  console.log('Recall file parsing: OK');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
