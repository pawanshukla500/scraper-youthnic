'use strict';
/**
 * Ensure Pawan admin on Hostinger + Neon Auth.
 * Usage: node scripts/seed-primary-admin.js
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });

const auth = require('../src/utils/auth');
const neonAuth = require('../src/utils/neonAuth');
const access = require('../src/utils/access');
const db = require('../src/db');

const NAME = process.env.ADMIN_NAME || 'Pawan Shukla';
const EMAIL = (process.env.ADMIN_EMAIL || 'returnorders@vbexports.co.in').toLowerCase();
const PASSWORD = process.env.ADMIN_PASSWORD;
if (!PASSWORD) {
  console.error('Set ADMIN_PASSWORD in .env before running this script');
  process.exit(1);
}

(async () => {
  await db.ensureAppSchema();

  console.log('Creating/updating Hostinger admin…');
  process.env.ADMIN_RESET_PASSWORD = 'true';
  const user = await auth.ensureSeedAdmin();
  await auth.setPassword(user.id, PASSWORD);
  await auth.updateUserAccess(user.id, {
    role: 'admin',
    name: NAME,
    access: access.adminAccess(),
  });
  console.log('Hostinger admin OK:', { id: user.id, email: EMAIL, role: 'admin' });

  if (neonAuth.neonAuthUrl()) {
    console.log('Creating Neon Auth identity…', neonAuth.neonAuthUrl());
    try {
      const result = await neonAuth.createNeonAuthUser({
        name: NAME,
        email: EMAIL,
        password: PASSWORD,
      });
      console.log('Neon Auth result:', result.status, result.ok);
    } catch (err) {
      console.warn('Neon Auth create warning:', err.message);
    }
  } else {
    console.warn('NEON_AUTH_URL not set — skip Neon identity create');
  }

  process.exit(0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
