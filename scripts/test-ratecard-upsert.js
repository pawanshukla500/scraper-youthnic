'use strict';

/**
 * Rate-card persistence validation.
 * - Pure: normalizeSectionTable accepts well-formed tables, rejects junk.
 * - Live: upsertRateCard insert -> unchanged (no rewrite) -> updated on
 *   change -> invalid inputs rejected. Uses TEST- rows, cleaned up after.
 */

const assert = require('assert');
const { normalizeSectionTable, upsertRateCard } = require('../src/scraper/ratecard-worker');

async function main() {
  assert.deepStrictEqual(
    normalizeSectionTable([['a', 'b'], ['c', 1]]),
    [['a', 'b'], ['c', '1']]
  );
  assert.strictEqual(normalizeSectionTable(null), null);
  assert.strictEqual(normalizeSectionTable([]), null);
  assert.strictEqual(normalizeSectionTable('nope'), null);
  assert.strictEqual(normalizeSectionTable([[{}, []]]), null);

  require('dotenv').config();
  const db = require('../src/db/offerDb');
  await db.ensureSchema();

  const FSN = 'TEST-RATECARD-001';
  const base = { fsn: FSN, fulfillment: 'seller', section: 'commission' };
  const tableA = [['Weight', 'Local'], ['0kg', '10']];
  const tableB = [['Weight', 'Local'], ['0kg', '12']];

  let r = await upsertRateCard(db, { ...base, rows: tableA });
  assert.strictEqual(r.status, 'inserted', JSON.stringify(r));
  r = await upsertRateCard(db, { ...base, rows: tableA });
  assert.strictEqual(r.status, 'unchanged', JSON.stringify(r));
  r = await upsertRateCard(db, { ...base, rows: tableB });
  assert.strictEqual(r.status, 'updated', JSON.stringify(r));
  r = await upsertRateCard(db, { ...base, rows: [] });
  assert.strictEqual(r.status, 'invalid', JSON.stringify(r));
  r = await upsertRateCard(db, { ...base, section: 'bogus', rows: tableA });
  assert.strictEqual(r.status, 'invalid', JSON.stringify(r));

  await db.query('DELETE FROM flipkart_rate_cards WHERE fsn = $1', [FSN]);
  const left = await db.query('SELECT COUNT(*)::int AS n FROM flipkart_rate_cards WHERE fsn = $1', [FSN]);
  assert.strictEqual(left.rows[0].n, 0);

  console.log('Rate card upsert: OK');
}

main().catch((err) => {
  console.error(`Rate card upsert: FAIL - ${err.message}`);
  process.exit(1);
});
