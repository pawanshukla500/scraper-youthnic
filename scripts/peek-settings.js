'use strict';
require('dotenv').config({ path: '/opt/flipkart-scraper/.env' });
const { Client } = require('pg');

(async () => {
  const c = new Client({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
  });
  await c.connect();
  const tables = await c.query(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema='public' AND table_name ILIKE '%setting%'`
  );
  console.log('tables', tables.rows);
  try {
    const r = await c.query(`SELECT key, value FROM app_settings ORDER BY key`);
    for (const row of r.rows) {
      const v = String(row.value || '');
      const show = /pass|secret|token|key/i.test(row.key) ? `[len=${v.length}]` : v.slice(0, 120);
      console.log(row.key, '=', show);
    }
  } catch (e) {
    console.error('app_settings', e.message);
  }
  await c.end();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
