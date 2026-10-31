require('dotenv').config();
const { Client } = require('pg');
(async () => {
  const c = new Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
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
