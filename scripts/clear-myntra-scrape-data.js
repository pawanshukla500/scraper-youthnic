'use strict';

const path = require('path');

require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });

const myntraDb = require('../src/db/myntraDb');
const db = require('../src/db');

(async () => {
  const summary = await myntraDb.clearMyntraScrapeData();
  console.log(JSON.stringify(summary, null, 2));
})()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await db.pool.end().catch(() => null);
  });
