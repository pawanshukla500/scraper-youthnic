'use strict';
require('dotenv').config();
const { Pool } = require('pg');

(async () => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const users = await pool.query(
    'SELECT id, name, email, role, last_login_at FROM users ORDER BY id'
  );
  console.log('HOSTINGER users:', JSON.stringify(users.rows, null, 2));

  const urls = {
    DATABASE_URL: process.env.DATABASE_URL || '',
    PRICE_DATABASE_URL: process.env.PRICE_DATABASE_URL || '',
    OFFER_DATABASE_URL: process.env.OFFER_DATABASE_URL || '',
    NEON_DATABASE_URL: process.env.NEON_DATABASE_URL || '',
  };
  for (const [k, v] of Object.entries(urls)) {
    const neon = /neon\.tech/i.test(v);
    const host = (v.match(/@([^/:?]+)/) || [])[1] || '(unset)';
    console.log(`${k}: host=${host} neon=${neon}`);
  }
  await pool.end();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
