#!/usr/bin/env bash
set -euo pipefail
cd /opt/flipkart-scraper

cp /tmp/fk-deploy/config.js src/config.js
cp /tmp/fk-deploy/auth.js src/utils/auth.js
cp /tmp/fk-deploy/offers-list.js src/scraper/offers-list.js
cp /tmp/fk-deploy/worker.js src/scraper/worker.js
cp /tmp/fk-deploy/offer-details.js src/scraper/offer-details.js
cp /tmp/fk-deploy/browser.js src/scraper/browser.js
cp /tmp/fk-deploy/clear-scrape-data.js scripts/clear-scrape-data.js
cp /tmp/fk-deploy/reset-admin.js scripts/reset-admin.js

grep -q '^COOKIE_SECURE=' .env || echo 'COOKIE_SECURE=false' >> .env
sed -i 's|^COOKIE_SECURE=.*|COOKIE_SECURE=false|' .env
grep -q '^OFFER_STATUS_FILTER=' .env || echo 'OFFER_STATUS_FILTER=ONGOING' >> .env
sed -i 's|^OFFER_STATUS_FILTER=.*|OFFER_STATUS_FILTER=ONGOING|' .env

echo '==> .env keys'
grep -E '^(DATABASE_URL|COOKIE_SECURE|OFFER_STATUS_FILTER|ADMIN_EMAIL)=' .env

echo '==> Cancel active jobs'
node <<'NODE'
require('dotenv').config();
const { Client } = require('pg');
(async () => {
  const c = new Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  const r = await c.query(
    `UPDATE scrape_jobs
     SET status = 'cancelled', finished_at = now(),
         error_message = 'reset for Ongoing-only deploy'
     WHERE status IN ('queued','running','awaiting_otp','cancelling')
     RETURNING id, status`
  );
  console.log('cancelled jobs', r.rows);
  await c.end();
})().catch((e) => { console.error(e.message); process.exit(1); });
NODE

echo '==> Clear scrape data'
node scripts/clear-scrape-data.js
node scripts/reset-admin.js

rm -rf /tmp/flipkart-downloads/* 2>/dev/null || true
rm -f tmp/job-*-offer-queue.json 2>/dev/null || true

systemctl restart flipkart-scraper
sleep 2
systemctl is-active flipkart-scraper
journalctl -u flipkart-scraper -n 12 --no-pager

node -e 'require("dotenv").config(); const c=require("./src/config"); console.log("offersListUrl", c.offersListUrl); console.log("filter", c.offerStatusFilter);'
echo '==> Deploy done'
