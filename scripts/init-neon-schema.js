require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const p = require('../src/db/priceDb');
p.ensureSchema()
  .then(() => p.query('SELECT COUNT(*)::int AS n FROM unique_listings'))
  .then((r) => {
    console.log('schema_ok unique=', r.rows[0].n);
    return p.pool.end();
  })
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
