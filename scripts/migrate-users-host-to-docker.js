'use strict';
/**
 * One-shot migration: copy users from the HOST Postgres (127.0.0.1:5432)
 * into the DOCKER Postgres (127.0.0.1:5433). Both use the same `scapingtoo`
 * database. Skips users that already exist on the destination (idempotent
 * on email). Run via `node scripts/migrate-users-host-to-docker.js` ON the VPS.
 */
const { Client } = require('pg');

const HOST = 'process.env.DATABASE_URL || 'postgresql://postgres:postgres@127.0.0.1:5432/flipkart_scraper'';
const DOCKER = 'process.env.DATABASE_URL || 'postgresql://postgres:postgres@127.0.0.1:5432/flipkart_scraper'';

const PROTECTED = new Set(['admin@flipkart.local']); // don't overwrite the seed

(async () => {
  const src = new Client({ connectionString: HOST });
  const dst = new Client({ connectionString: DOCKER });
  await src.connect();
  await dst.connect();

  try {
    const { rows: srcUsers } = await src.query(
      'SELECT id, name, email, password_hash, role, neon_user_id, access, created_at FROM users ORDER BY id'
    );
    console.log('source rows:', srcUsers.length);
    const { rows: dstUsers } = await dst.query('SELECT email FROM users');
    const existing = new Set(dstUsers.map((r) => r.email));
    console.log('destination existing:', dstUsers.length, '→', [...existing].join(', '));

    let inserted = 0, skipped = 0;
    for (const u of srcUsers) {
      if (PROTECTED.has(u.email)) { console.log('  skip (protected)', u.email); skipped++; continue; }
      if (existing.has(u.email))   { console.log('  skip (already on docker)', u.email); skipped++; continue; }
      await dst.query(
        `INSERT INTO users (name, email, password_hash, role, neon_user_id, access, created_at)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7)
         ON CONFLICT (email) DO NOTHING`,
        [
          u.name,
          u.email,
          u.password_hash,
          u.role || 'admin',
          u.neon_user_id || null,
          JSON.stringify(u.access || null),
          u.created_at || new Date().toISOString(),
        ]
      );
      console.log('  inserted', u.email);
      inserted++;
    }
    console.log('done — inserted:', inserted, 'skipped:', skipped);

    const { rows: after } = await dst.query('SELECT id, email, role FROM users ORDER BY id');
    console.log('destination now:');
    after.forEach((r) => console.log(' ', r.id, r.email, r.role));
  } finally {
    await src.end().catch(() => {});
    await dst.end().catch(() => {});
  }
})().catch((err) => { console.error('FATAL', err.stack || err); process.exit(1); });
