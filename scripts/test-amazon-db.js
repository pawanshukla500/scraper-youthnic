'use strict';
require('dotenv').config();
const { Client } = require('pg');

const url = process.env.AMAZON_DATABASE_URL;
if (!url) {
  console.error('AMAZON_DATABASE_URL missing in .env');
  process.exit(1);
}

(async () => {
  const c = new Client({
    connectionString: url,
    ssl: { rejectUnauthorized: false },
  });
  await c.connect();
  const r = await c.query('select current_database() as db, now() as t');
  console.log(JSON.stringify(r.rows[0], null, 2));
  await c.end();
})().catch((e) => {
  console.error('FAIL', e.message);
  process.exit(1);
});
