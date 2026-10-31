'use strict';
require('dotenv').config();
const { Client } = require('pg');

(async () => {
  const c = new Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  const r = await c.query(
    `UPDATE scrape_jobs
     SET status = 'failed', finished_at = now(), error_message = 'reset for smoke'
     WHERE status IN ('queued','running','awaiting_otp')
     RETURNING id`
  );
  console.log('cleared', r.rows.map((x) => x.id));
  await c.end();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
