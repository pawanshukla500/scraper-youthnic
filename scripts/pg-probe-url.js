const { Client } = require('pg');
(async () => {
  const url = process.argv[2];
  const c = new Client({ connectionString: url });
  try {
    await c.connect();
    const r = await c.query('SELECT current_user, current_database(), version()');
    console.log('  user:', r.rows[0].current_user);
    console.log('  db  :', r.rows[0].current_database);
    console.log('  ver :', r.rows[0].version.split(' ').slice(0, 2).join(' '));
    const tabs = await c.query("SELECT count(*)::int n FROM information_schema.tables WHERE table_schema='public'");
    console.log('  public tables:', tabs.rows[0].n);
    await c.end();
  } catch (err) { console.error('  FAIL', err.message); process.exit(1); }
})();
