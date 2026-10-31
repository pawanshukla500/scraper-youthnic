'use strict';

require('dotenv').config();
const { Client } = require('pg');

function adminConnectionString() {
  const raw = process.env.ADMIN_DATABASE_URL || process.env.DATABASE_URL;
  if (!raw) {
    throw new Error('Set ADMIN_DATABASE_URL or DATABASE_URL before running ensure-db.js');
  }

  const url = new URL(raw.replace(/^postgresql:/, 'http:'));
  url.pathname = '/postgres';
  url.protocol = 'postgresql:';
  return url.toString();
}

async function main() {
  const admin = new Client({
    connectionString: adminConnectionString(),
  });
  await admin.connect();
  const r = await admin.query("SELECT 1 FROM pg_database WHERE datname = 'flipkart'");
  if (!r.rowCount) {
    await admin.query('CREATE DATABASE flipkart');
    console.log('created database flipkart');
  } else {
    console.log('database flipkart already exists');
  }
  await admin.end();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
