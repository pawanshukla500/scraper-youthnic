require('dotenv').config();
const { Client } = require('pg');

async function tables(name) {
  const u = new URL(process.env.DATABASE_URL.replace(/^postgresql:/, 'http:'));
  const url = `postgresql://${encodeURIComponent(u.username)}:${encodeURIComponent(u.password)}@${u.hostname}:${u.port || 5432}/${encodeURIComponent(name)}`;
  const c = new Client({ connectionString: url });
  await c.connect();
  const r = await c.query(
    `SELECT table_name FROM information_schema.tables WHERE table_schema='public' ORDER BY 1`
  );
  console.log(name, '→', r.rows.map((x) => x.table_name));
  await c.end();
}

(async () => {
  await tables('flipkart');
  await tables('Flipkart Scaping Tool');
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
