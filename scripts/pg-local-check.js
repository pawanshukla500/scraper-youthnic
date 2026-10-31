const { Client } = require('pg');
(async () => {
  const c = new Client({ connectionString: 'process.env.DATABASE_URL || 'postgresql://postgres:postgres@127.0.0.1:5432/flipkart_scraper'' });
  try {
    await c.connect();
    const t = await c.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename");
    console.log('  scapingtoo tables:', t.rows.length, '(' + t.rows.map(x => x.tablename).slice(0, 6).join(', ') + ', …)');
    await c.end();
  } catch (err) {
    if (err.code === '3D000') {
      console.log('  scapingtoo does NOT exist on local Postgres');
    } else { console.error('  FAIL', err.message); }
  }
})();
