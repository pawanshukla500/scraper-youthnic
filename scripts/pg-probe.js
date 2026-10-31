'use strict';
const { Client } = require('pg');
(async () => {
  const c = new Client({ connectionString: 'process.env.DATABASE_URL || 'postgresql://postgres:postgres@127.0.0.1:5432/flipkart_scraper'' });
  try {
    await c.connect();
    const r = await c.query('SELECT version()');
    console.log('OK', r.rows[0].version.slice(0, 80));
    const dbs = await c.query("SELECT datname FROM pg_database WHERE datistemplate = false ORDER BY datname");
    console.log('DBs:', dbs.rows.map(x => x.datname).join(', '));
    const tabs = await c.query("SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'");
    console.log('public tables:', tabs.rows[0].n);
    await c.end();
  } catch (err) { console.error('FAIL', err.message); process.exit(1); }
})();
