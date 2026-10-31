const { Client } = require('pg');
(async () => {
  const adminUrl = process.argv[2].replace(/\/[^/]+$/, '/postgres');
  const target = process.argv[3];
  const c = new Client({ connectionString: adminUrl });
  try {
    await c.connect();
    const r = await c.query('SELECT 1 FROM pg_database WHERE datname = $1', [target]);
    if (r.rowCount) {
      console.log("  database '" + target + "' already exists on the server");
    } else {
      await c.query('CREATE DATABASE "' + target.replace(/"/g,'""') + '"');
      console.log("  created database '" + target + "'");
    }
    // Now connect to the target and report tables
    await c.end();
    const c2 = new Client({ connectionString: process.argv[2] });
    await c2.connect();
    const t = await c2.query("SELECT count(*)::int n FROM information_schema.tables WHERE table_schema='public'");
    console.log('  tables now:', t.rows[0].n);
    await c2.end();
  } catch (err) {
    console.error('  FAIL', err.message);
    process.exit(1);
  }
})();
