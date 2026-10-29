'use strict';

/**
 * Map Flipkart.com day-wise selling prices onto offer listing rows.
 * Matches listing_id + scrape_date === price_date (works for past dates too).
 */

const priceDb = require('../db/priceDb');

function toDateKey(v) {
  if (v == null) return '';
  if (v instanceof Date) {
    // Prefer calendar date in local TZ (IST) — avoid UTC day shift
    const y = v.getFullYear();
    const m = String(v.getMonth() + 1).padStart(2, '0');
    const d = String(v.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const s = String(v).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  // DD-MM-YY / DD-MM-YYYY (Excel-style)
  const m1 = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
  if (m1) {
    let yy = m1[3];
    if (yy.length === 2) yy = `20${yy}`;
    return `${yy}-${m1[2].padStart(2, '0')}-${m1[1].padStart(2, '0')}`;
  }
  const d = new Date(s);
  if (!Number.isNaN(d.getTime())) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }
  return s;
}

/**
 * @param {Array<{listing_id?: string, scrape_date?: any}>} rows
 * @returns {Promise<typeof rows>}
 */
async function attachDaySellingPrices(rows) {
  if (!rows || !rows.length) return rows || [];

  const listingIds = [...new Set(rows.map((r) => r.listing_id).filter(Boolean))];
  const dates = [...new Set(rows.map((r) => toDateKey(r.scrape_date)).filter(Boolean))];
  if (!listingIds.length || !dates.length) {
    return rows.map((r) => ({ ...r, fk_selling_price: null }));
  }

  try {
    await priceDb.ensureSchema();
    const { rows: prices } = await priceDb.query(
      `SELECT listing_id, price_date::text AS d, selling_price
       FROM listing_selling_prices
       WHERE listing_id = ANY($1::text[])
         AND price_date = ANY($2::date[])
         AND selling_price IS NOT NULL`,
      [listingIds, dates]
    );

    const map = new Map();
    for (const p of prices) {
      map.set(`${p.listing_id}|${toDateKey(p.d)}`, Number(p.selling_price));
    }

    return rows.map((r) => {
      const key = `${r.listing_id}|${toDateKey(r.scrape_date)}`;
      const fk = map.has(key) ? map.get(key) : null;
      return { ...r, fk_selling_price: fk };
    });
  } catch (_) {
    return rows.map((r) => ({ ...r, fk_selling_price: null }));
  }
}

module.exports = { attachDaySellingPrices, toDateKey };
