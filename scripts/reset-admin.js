'use strict';
/**
 * Reset/create admin user on whatever DATABASE_URL is in .env
 * Usage on server: node scripts/reset-admin.js
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const bcrypt = require('bcryptjs');
const { Client } = require('pg');

(async () => {
  const email = (process.env.ADMIN_EMAIL || 'admin@flipkart.local').trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD || 'admin123';
  const name = process.env.ADMIN_NAME || 'Admin';
  const hash = await bcrypt.hash(password, 10);

  const c = new Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  console.log('DB:', (await c.query('select current_database() as d')).rows[0].d);

  const existing = await c.query('SELECT id FROM users WHERE email = $1', [email]);
  if (existing.rowCount) {
    await c.query('UPDATE users SET password_hash = $1, name = $2, role = $3 WHERE email = $4', [
      hash,
      name,
      'admin',
      email,
    ]);
    console.log('Updated password for', email);
  } else {
    await c.query(
      `INSERT INTO users (name, email, password_hash, role) VALUES ($1,$2,$3,'admin')`,
      [name, email, hash]
    );
    console.log('Created admin', email);
  }

  const users = await c.query('SELECT id, email, role FROM users ORDER BY id');
  console.log('Users:', users.rows);
  await c.end();
})().catch((e) => {
  console.error('FAILED:', e.message);
  process.exit(1);
});
