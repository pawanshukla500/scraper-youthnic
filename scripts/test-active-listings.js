'use strict';

const fs = require('fs');
const path = require('path');
const XLSX = require('xlsx');
const { buildActiveListingsWorkbook } = require('../src/utils/xlsx');

async function test() {
  console.log('--- Testing Flipkart Active Listings Automation Components ---');

  const desktopDir = 'C:\\Users\\Pawan Shukla\\Desktop';
  const candidates = fs.existsSync(desktopDir)
    ? fs.readdirSync(desktopDir)
        .filter(f => f.startsWith('S_listing') && f.endsWith('.xls'))
        .map(f => path.join(desktopDir, f))
        .filter(p => fs.statSync(p).size > 1000000)
    : [];

  const sampleFile = candidates.length > 0 ? candidates[candidates.length - 1] : null;
  if (!sampleFile || !fs.existsSync(sampleFile)) {
    console.warn('Sample file does not exist on desktop, skipping file parsing check');
    return;
  }

  console.log('1. Reading sample .xls file:', path.basename(sampleFile));
  const startTime = Date.now();
  const wb = XLSX.readFile(sampleFile, { cellDates: false });
  const sheet = wb.Sheets[wb.SheetNames[0]];
  const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' });
  const duration = (Date.now() - startTime) / 1000;
  console.log(`✓ Parsed ${rows.length} rows in ${duration.toFixed(2)}s`);

  // Verify headers
  const headers = rows[0];
  const required = ['Listing ID', 'Flipkart Serial Number', 'Seller SKU Id', 'Your Selling Price', 'System Stock count'];
  for (const req of required) {
    const found = headers.some(h => String(h).toLowerCase().includes(req.toLowerCase()));
    if (!found) throw new Error(`Missing expected header: ${req}`);
  }
  console.log('✓ All key column headers verified in file');

  // Verify sample row data mapping
  const sample = rows[2];
  console.log('✓ Sample row (item 1):');
  console.log('  Title:', sample[0]);
  console.log('  SKU:', sample[1]);
  console.log('  FSN:', sample[4]);
  console.log('  Listing ID:', sample[5]);
  console.log('  Status:', sample[6]);
  console.log('  MRP:', sample[8]);
  console.log('  Settlement:', sample[9]);
  console.log('  Selling Price:', sample[10]);
  console.log('  System Stock:', sample[14]);

  // Test building an export XLSX buffer with Date Range, New Rows, and Summary
  console.log('2. Testing multi-sheet date-to-date buildActiveListingsWorkbook export buffer...');
  const testRows = [
    {
      listing_id: sample[5],
      fsn: sample[4],
      sku: sample[1],
      product_title: sample[0],
      sub_category: sample[3],
      listing_status: sample[6],
      system_stock: sample[14],
      your_stock: 0,
      selling_price: sample[10],
      bank_settlement: sample[9],
      mrp: sample[8],
      benchmark_price: sample[12],
      first_seen_on: '2026-09-11',
      metric_date: '2026-09-11',
      is_new: true,
    }
  ];
  const summaryRows = [
    {
      metric_date: '2026-09-11',
      total_listings: 11535,
      new_discovered: 12,
      in_stock: 9400,
      out_of_stock: 2135,
      avg_selling_price: 759.50,
      avg_bank_settlement: 616.89,
    }
  ];
  const buf = await buildActiveListingsWorkbook(testRows, {
    fromDate: '2026-09-01',
    toDate: '2026-09-11',
    newRows: testRows,
    summaryRows,
  });
  console.log(`✓ Generated multi-sheet XLSX buffer of size ${buf.length} bytes`);

  console.log('--- All Component Tests Passed! ---');
}

test().catch(err => {
  console.error('Test failed:', err);
  process.exit(1);
});
