const { Client } = require('pg');
(async () => {
  const c = new Client({ connectionString: 'process.env.DATABASE_URL || 'postgresql://postgres:postgres@127.0.0.1:5432/flipkart_scraper'' });
  await c.connect();
  const r = await c.query("SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename LIKE 'review%' ORDER BY tablename");
  console.log('  ' + r.rows.map(x => x.tablename).join(', '));
  await c.end();
})();
