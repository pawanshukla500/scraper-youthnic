'use strict';
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const db = require('../src/db');

const emails =
  'vaibhav@vbexports.co.in, listings@vbexports.co.in, listings2@vbexports.co.in';

(async () => {
  const pairs = [
    ['price_change_email_to', emails],
    ['alert_email_to', emails],
    ['price_change_alerts', 'true'],
    ['alerts_enabled', 'true'],
  ];
  for (const [k, v] of pairs) {
    await db.query(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ($1,$2,now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [k, v]
    );
  }
  const { rows } = await db.query(
    `SELECT key, value FROM app_settings
     WHERE key LIKE '%email%' OR key LIKE 'price_change%' OR key = 'alerts_enabled'
     ORDER BY 1`
  );
  console.log(JSON.stringify(rows, null, 2));
  process.exit(0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
