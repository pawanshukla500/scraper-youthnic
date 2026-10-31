'use strict';
require('dotenv').config();
const amazonDb = require('../src/db/amazonDb');
const { enabled, getConfig } = require('../src/utils/firebaseStorage');

(async () => {
  if (!amazonDb.enabled) throw new Error('AMAZON_DATABASE_URL missing');
  await amazonDb.ensureSchema();
  const { rows } = await amazonDb.query(
    `SELECT id, label, LEFT(bestsellers_url, 80) AS url FROM amazon_categories ORDER BY sort_order`
  );
  console.log('categories', rows);
  console.log('firebase_enabled', enabled());
  const cfg = getConfig();
  console.log('firebase', {
    projectId: cfg.projectId,
    bucket: cfg.bucket,
    clientEmail: cfg.clientEmail,
    hasKey: Boolean(cfg.privateKey && cfg.privateKey.includes('BEGIN')),
  });
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
