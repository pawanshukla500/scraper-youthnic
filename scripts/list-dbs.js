require('dotenv').config();
const { Client } = require('pg');

(async () => {
  const u = new URL(process.env.DATABASE_URL.replace(/^postgresql:/, 'http:'));
  const adminUrl = `postgresql://${encodeURIComponent(u.username)}:${encodeURIComponent(u.password)}@${u.hostname}:${u.port || 5432}/postgres`;
  const c = new Client({ connectionString: adminUrl });
  await c.connect();
  const r = await c.query(
    `SELECT datname FROM pg_database WHERE datistemplate = false ORDER BY 1`
  );
  console.log('databases:', r.rows.map((x) => x.datname));
  await c.end();
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
