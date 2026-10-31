require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');
(async () => {
  const c = new Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  const sql = fs.readFileSync(path.join(__dirname, '..', 'migrations', '005_cancelled_status.sql'), 'utf8');
  await c.query(sql);
  console.log('migration 005 applied');
  const r = await c.query(`
    UPDATE scrape_jobs
    SET status = 'cancelled',
        error_message = 'Stopped (manual cleanup)',
        finished_at = now()
    WHERE status IN ('queued','running','awaiting_otp','cancelling')
    RETURNING id, status
  `);
  console.log('cancelled', r.rows);
  await c.end();
})();
