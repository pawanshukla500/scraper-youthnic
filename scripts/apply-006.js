require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');
(async () => {
  const c = new Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  const sql = fs.readFileSync(path.join(__dirname, '..', 'migrations', '006_offer_queue.sql'), 'utf8');
  await c.query(sql);
  console.log('migration 006 applied');
  await c.end();
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
