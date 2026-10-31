const { Client } = require('pg');
(async () => {
  const url = process.argv[2];
  const c = new Client({ connectionString: url });
  try {
    await c.connect();
    const r = await c.query("SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename LIKE 'review%' ORDER BY tablename");
    console.log('  review tables on VPS:', r.rows.length, '(' + r.rows.map(x => x.tablename).join(', ') + ')');
    const t = await c.query("SELECT count(*)::int n FROM information_schema.tables WHERE table_schema='public'");
    console.log('  total public tables:', t.rows[0].n);
    const u = await c.query("SELECT count(*)::int n FROM review_products");
    console.log('  review_products rows:', u.rows[0].n);
    await c.end();
  } catch (err) { console.error('  FAIL', err.message); }
})();
