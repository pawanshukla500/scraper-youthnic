const { Client } = require('pg');
(async () => {
  const url = process.argv[2];
  const c = new Client({ connectionString: url });
  try {
    await c.connect();
    const r = await c.query("SELECT datname FROM pg_database WHERE datistemplate=false ORDER BY datname");
    console.log('  DBs:', r.rows.map(x=>x.datname).join(', '));
    const t = await c.query("SELECT count(*)::int n FROM information_schema.tables WHERE table_schema='public'");
    console.log('  public tables:', t.rows[0].n);
    if (r.rows.find(x => x.datname === 'scapingtoo')) {
      const t2 = await c.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename");
      console.log('  scapingtoo tables:', t2.rows.map(x => x.tablename).join(', ') || '(none yet)');
    }
    await c.end();
  } catch (err) { console.error('  FAIL', err.message); }
})();
