'use strict';
/**
 * Reset password for the 3 vbexports admin accounts on the active (Docker)
 * Postgres to match ADMIN_PASSWORD in .env (default 'admin123'). Uses the
 * same bcrypt cost factor as src/utils/auth.js so verifyPassword still works.
 */
const { Client } = require('pg');
const bcrypt = require('bcryptjs');

const DOCKER = 'process.env.DATABASE_URL || 'postgresql://postgres:postgres@127.0.0.1:5432/flipkart_scraper'';
const NEW_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123';
const SALT_ROUNDS = 10; // matches auth.js
const TARGETS = [
  'returnorders@vbexports.co.in',
  'nidhi@vbexports.co.in',
  'vaibhav@vbexports.co.in',
];

(async () => {
  const c = new Client({ connectionString: DOCKER });
  await c.connect();
  try {
    const hash = await bcrypt.hash(NEW_PASSWORD, SALT_ROUNDS);
    for (const email of TARGETS) {
      const r = await c.query(
        'UPDATE users SET password_hash = $1 WHERE email = $2 RETURNING id, email',
        [hash, email]
      );
      if (r.rowCount) console.log('  reset', r.rows[0].email, '(id', r.rows[0].id + ')');
      else console.log('  missing on docker', email);
    }
    console.log('done — new password:', NEW_PASSWORD);
  } finally {
    await c.end().catch(() => {});
  }
})().catch((err) => { console.error('FATAL', err.stack || err); process.exit(1); });
