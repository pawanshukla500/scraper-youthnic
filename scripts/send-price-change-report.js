'use strict';
/**
 * Manually send Flipkart PRICE_CHANGE Excel + HTML report for a scrape date.
 * Usage (on server):
 *   node scripts/send-price-change-report.js
 *   node scripts/send-price-change-report.js 2026-07-24
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });

const path = require('path');
process.chdir(path.join(__dirname, '..'));

async function main() {
  const db = require('../src/db');
  const settings = require('../src/utils/settings');
  const {
    notify,
    buildPriceChangeReportHtml,
    getPriceChangeRecipients,
  } = require('../src/utils/notify');
  const { buildPriceChangeWorkbook } = require('../src/utils/xlsx');

  await settings.ensureSettingsSeeded?.().catch(() => {});

  let scrapeDate = process.argv[2];
  if (!scrapeDate) {
    const { rows } = await db.query(
      `SELECT MAX(price_date)::text AS d FROM listing_selling_prices WHERE selling_price IS NOT NULL`
    );
    scrapeDate = rows[0]?.d;
  }
  if (!scrapeDate) {
    console.error('No scrape date found');
    process.exit(1);
  }

  const minRs = Math.max(0.01, Number((await settings.getSetting('price_change_min_rs')) || 2));
  const { rows } = await db.query(
    `SELECT t.listing_id, u.fsn, u.sku,
            y.selling_price::float AS yesterday,
            t.selling_price::float AS today,
            ABS(t.selling_price - y.selling_price)::float AS delta,
            (t.selling_price - y.selling_price)::float AS signed_delta
     FROM listing_selling_prices t
     JOIN listing_selling_prices y
       ON y.listing_id = t.listing_id
      AND y.price_date = ($1::date - 1)
     JOIN unique_listings u ON u.listing_id = t.listing_id
     WHERE t.price_date = $1::date
       AND t.selling_price IS NOT NULL
       AND y.selling_price IS NOT NULL
       AND ABS(t.selling_price - y.selling_price) > $2
     ORDER BY ABS(t.selling_price - y.selling_price) DESC
     LIMIT 5000`,
    [scrapeDate, minRs]
  );

  const drops = rows
    .filter((r) => r.signed_delta < 0)
    .map((r) => ({ ...r, delta: Math.abs(r.signed_delta) }));
  const increases = rows
    .filter((r) => r.signed_delta > 0)
    .map((r) => ({ ...r, delta: Math.abs(r.signed_delta) }));

  console.log({ scrapeDate, minRs, drops: drops.length, increases: increases.length });

  if (!drops.length && !increases.length) {
    console.log('No changes above threshold — nothing to send');
    process.exit(0);
  }

  const displayDate = new Date(`${scrapeDate}T12:00:00`)
    .toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })
    .replace(/ /g, '-');
  const filename = `Flipkart_Price_Changes_${scrapeDate}.xlsx`;
  const xlsxBuffer = await buildPriceChangeWorkbook({ scrapeDate, minRs, drops, increases });
  const recipients = await getPriceChangeRecipients();
  const html = buildPriceChangeReportHtml({
    scrapeDate,
    minRs,
    drops: drops.slice(0, 80),
    increases: increases.slice(0, 80),
    attachedFile: filename,
  });
  const subject = `Flipkart Price Changes · ${displayDate} · ${drops.length}↓ / ${increases.length}↑ (>₹${minRs})`;
  const text = `Flipkart Daily Price Change Report — ${displayDate}\nDropped: ${drops.length} | Increased: ${increases.length}\nExcel: ${filename}`;

  const result = await notify(
    'PRICE_CHANGE',
    text,
    { scrapeDate, drops: drops.length, increases: increases.length, minRs, manual: true },
    {
      subject,
      text,
      html,
      to: recipients.to,
      attachments: [
        {
          filename,
          content: Buffer.from(xlsxBuffer),
          contentType:
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        },
      ],
    }
  );

  console.log({ sent: result.sent, to: result.to || recipients.to });
  process.exit(result.sent ? 0 : 2);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
