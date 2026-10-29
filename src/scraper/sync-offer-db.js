'use strict';

/**
 * Dual-DB sync for offer scrape data:
 * Neon (always-on writer) → office Postgres when reachable.
 */

const officeDb = require('../db/officeDb');
const offerDb = require('../db/offerDb');
const logger = require('../utils/logger');

async function pingLocal() {
  return officeDb.ping();
}

async function getCursor(key) {
  await offerDb.ensureSchema();
  const { rows } = await offerDb.query(`SELECT value FROM offer_sync_state WHERE key = $1`, [key]);
  return rows[0]?.value || null;
}

async function setCursor(key, value) {
  await offerDb.query(
    `INSERT INTO offer_sync_state (key, value, updated_at)
     VALUES ($1, $2, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [key, String(value)]
  );
}

async function bumpSeq(poolOrDb, table) {
  try {
    await poolOrDb.query(
      `SELECT setval(pg_get_serial_sequence('${table}', 'id'), COALESCE((SELECT MAX(id) FROM ${table}), 1), true)`
    );
  } catch (_) {
    /* ignore */
  }
}

/**
 * Pull offer scrape results from primary DB (Hostinger/Neon) → office Postgres.
 */
async function syncOffersNeonToLocal({ daysBack = 14 } = {}) {
  await offerDb.ensureSchema();

  if (!(await pingLocal())) {
    logger.warn('Offer sync skipped — office Postgres unreachable');
    return { skipped: true, reason: 'local_offline' };
  }

  const cursor =
    (await getCursor('offers_to_local_at')) ||
    new Date(Date.now() - Math.max(1, daysBack) * 24 * 60 * 60 * 1000).toISOString();

  let jobs = 0;
  let offers = 0;
  let listings = 0;
  let eligibility = 0;
  let firstSeen = 0;
  let logs = 0;
  let catalog = 0;
  let maxAt = cursor;

  // 1) scrape_jobs (preserve Neon ids so FKs match)
  const { rows: jobRows } = await offerDb.query(
    `SELECT id, status, started_at, finished_at, scrape_date, total_offers, processed,
            failed_offers, error_message, triggered_by, offer_queue
     FROM scrape_jobs
     WHERE COALESCE(finished_at, started_at, now()) > $1::timestamptz
        OR started_at > $1::timestamptz
     ORDER BY id ASC
     LIMIT 5000`,
    [cursor]
  );

  for (const j of jobRows) {
    await officeDb.query(
      `INSERT INTO scrape_jobs
         (id, status, started_at, finished_at, scrape_date, total_offers, processed,
          failed_offers, error_message, triggered_by, offer_queue)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,COALESCE($11::jsonb,'[]'::jsonb))
       ON CONFLICT (id) DO UPDATE SET
         status = EXCLUDED.status,
         finished_at = EXCLUDED.finished_at,
         total_offers = EXCLUDED.total_offers,
         processed = EXCLUDED.processed,
         failed_offers = EXCLUDED.failed_offers,
         error_message = EXCLUDED.error_message,
         offer_queue = EXCLUDED.offer_queue`,
      [
        j.id,
        j.status,
        j.started_at,
        j.finished_at,
        j.scrape_date,
        j.total_offers,
        j.processed,
        JSON.stringify(j.failed_offers || []),
        j.error_message,
        j.triggered_by,
        JSON.stringify(j.offer_queue || []),
      ]
    );
    jobs += 1;
    const t = j.finished_at || j.started_at;
    if (t && new Date(t) > new Date(maxAt)) maxAt = new Date(t).toISOString();
  }
  await bumpSeq(officeDb, 'scrape_jobs');

  // 2) scrape_job_logs for those jobs
  if (jobRows.length) {
    const ids = jobRows.map((j) => j.id);
    const { rows: logRows } = await offerDb.query(
      `SELECT id, job_id, level, message, created_at
       FROM scrape_job_logs WHERE job_id = ANY($1::int[]) ORDER BY id ASC`,
      [ids]
    );
    const chunkSize = 200;
    for (let i = 0; i < logRows.length; i += chunkSize) {
      const chunk = logRows.slice(i, i + chunkSize);
      const values = [];
      const params = [];
      let p = 1;
      for (const r of chunk) {
        values.push(`($${p++},$${p++},$${p++},$${p++},$${p++})`);
        params.push(r.id, r.job_id, r.level, r.message, r.created_at);
      }
      await officeDb.query(
        `INSERT INTO scrape_job_logs (id, job_id, level, message, created_at)
         VALUES ${values.join(',')}
         ON CONFLICT (id) DO NOTHING`,
        params
      );
      logs += chunk.length;
    }
    await bumpSeq(officeDb, 'scrape_job_logs');
  }

  // 3) offers touched recently
  const { rows: offerRows } = await offerDb.query(
    `SELECT offer_id, title, offer_type, status, discount_text, discount_pct,
            start_date, end_date, last_scraped_at, last_job_id, raw_meta
     FROM offers
     WHERE last_scraped_at > $1::timestamptz
     ORDER BY last_scraped_at ASC
     LIMIT 20000`,
    [cursor]
  );
  for (const o of offerRows) {
    await officeDb.query(
      `INSERT INTO offers
         (offer_id, title, offer_type, status, discount_text, discount_pct,
          start_date, end_date, last_scraped_at, last_job_id, raw_meta)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb)
       ON CONFLICT (offer_id) DO UPDATE SET
         title = EXCLUDED.title,
         offer_type = EXCLUDED.offer_type,
         status = EXCLUDED.status,
         discount_text = EXCLUDED.discount_text,
         discount_pct = EXCLUDED.discount_pct,
         start_date = EXCLUDED.start_date,
         end_date = EXCLUDED.end_date,
         last_scraped_at = EXCLUDED.last_scraped_at,
         last_job_id = EXCLUDED.last_job_id,
         raw_meta = EXCLUDED.raw_meta`,
      [
        o.offer_id,
        o.title,
        o.offer_type,
        o.status,
        o.discount_text,
        o.discount_pct,
        o.start_date,
        o.end_date,
        o.last_scraped_at,
        o.last_job_id,
        JSON.stringify(o.raw_meta || {}),
      ]
    );
    offers += 1;
    if (o.last_scraped_at && new Date(o.last_scraped_at) > new Date(maxAt)) {
      maxAt = new Date(o.last_scraped_at).toISOString();
    }
  }

  // 4) offer_listings
  const { rows: listingRows } = await offerDb.query(
    `SELECT offer_id, scrape_date, downloaded_at, job_id, listing_id, fsn, sku,
            mrp, selling_price, benchmark_price, raw_row
     FROM offer_listings
     WHERE downloaded_at > $1::timestamptz
     ORDER BY downloaded_at ASC
     LIMIT 50000`,
    [cursor]
  );
  const chunkSize = 150;
  for (let i = 0; i < listingRows.length; i += chunkSize) {
    const chunk = listingRows.slice(i, i + chunkSize);
    for (const r of chunk) {
      await officeDb.query(
        `INSERT INTO offer_listings
           (offer_id, scrape_date, downloaded_at, job_id, listing_id, fsn, sku,
            mrp, selling_price, benchmark_price, raw_row)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb)
         ON CONFLICT (offer_id, listing_id, scrape_date) DO UPDATE SET
           downloaded_at = EXCLUDED.downloaded_at,
           job_id = EXCLUDED.job_id,
           fsn = EXCLUDED.fsn,
           sku = EXCLUDED.sku,
           mrp = EXCLUDED.mrp,
           selling_price = EXCLUDED.selling_price,
           benchmark_price = EXCLUDED.benchmark_price,
           raw_row = EXCLUDED.raw_row`,
        [
          r.offer_id,
          r.scrape_date,
          r.downloaded_at,
          r.job_id,
          r.listing_id,
          r.fsn,
          r.sku,
          r.mrp,
          r.selling_price,
          r.benchmark_price,
          JSON.stringify(r.raw_row || {}),
        ]
      );
      listings += 1;
      if (r.downloaded_at && new Date(r.downloaded_at) > new Date(maxAt)) {
        maxAt = new Date(r.downloaded_at).toISOString();
      }
    }
  }

  // 5) sku_eligibility_daily
  const { rows: eligRows } = await offerDb.query(
    `SELECT scrape_date, offer_id, listing_id, fsn, sku, offer_title, offer_status,
            offer_type, discount_text, offer_start, offer_end, mrp, selling_price,
            benchmark_price, downloaded_at
     FROM sku_eligibility_daily
     WHERE downloaded_at > $1::timestamptz
     ORDER BY downloaded_at ASC
     LIMIT 50000`,
    [cursor]
  );
  for (let i = 0; i < eligRows.length; i += chunkSize) {
    const chunk = eligRows.slice(i, i + chunkSize);
    for (const r of chunk) {
      await officeDb.query(
        `INSERT INTO sku_eligibility_daily
           (scrape_date, offer_id, listing_id, fsn, sku, offer_title, offer_status,
            offer_type, discount_text, offer_start, offer_end, mrp, selling_price,
            benchmark_price, downloaded_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
         ON CONFLICT (scrape_date, offer_id, sku, listing_id) DO UPDATE SET
           fsn = EXCLUDED.fsn,
           offer_title = EXCLUDED.offer_title,
           offer_status = EXCLUDED.offer_status,
           offer_type = EXCLUDED.offer_type,
           discount_text = EXCLUDED.discount_text,
           offer_start = EXCLUDED.offer_start,
           offer_end = EXCLUDED.offer_end,
           mrp = EXCLUDED.mrp,
           selling_price = EXCLUDED.selling_price,
           benchmark_price = EXCLUDED.benchmark_price,
           downloaded_at = EXCLUDED.downloaded_at`,
        [
          r.scrape_date,
          r.offer_id,
          r.listing_id,
          r.fsn,
          r.sku,
          r.offer_title,
          r.offer_status,
          r.offer_type,
          r.discount_text,
          r.offer_start,
          r.offer_end,
          r.mrp,
          r.selling_price,
          r.benchmark_price,
          r.downloaded_at,
        ]
      );
      eligibility += 1;
    }
  }

  // 6) listing_first_seen
  const { rows: fsRows } = await offerDb.query(
    `SELECT offer_id, listing_id, fsn, sku, first_seen_on, first_job_id
     FROM listing_first_seen
     WHERE first_seen_on >= ($1::timestamptz)::date - 2
     ORDER BY first_seen_on ASC
     LIMIT 50000`,
    [cursor]
  );
  for (const r of fsRows) {
    await officeDb.query(
      `INSERT INTO listing_first_seen (offer_id, listing_id, fsn, sku, first_seen_on, first_job_id)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (offer_id, listing_id) DO NOTHING`,
      [r.offer_id, r.listing_id, r.fsn, r.sku, r.first_seen_on, r.first_job_id]
    );
    firstSeen += 1;
  }

  // 7) unique_listings catalog
  const { rows: ulRows } = await offerDb.query(
    `SELECT listing_id, fsn, sku, first_seen_on, last_seen_on
     FROM unique_listings
     WHERE updated_at > $1::timestamptz
     ORDER BY listing_id
     LIMIT 50000`,
    [cursor]
  );
  for (let i = 0; i < ulRows.length; i += 400) {
    const chunk = ulRows.slice(i, i + 400);
    if (!chunk.length) continue;
    const values = [];
    const params = [];
    let p = 1;
    for (const r of chunk) {
      values.push(`($${p++},$${p++},$${p++},$${p++},$${p++},now())`);
      params.push(r.listing_id, r.fsn, r.sku, r.first_seen_on, r.last_seen_on);
    }
    await officeDb.query(
      `INSERT INTO unique_listings
         (listing_id, fsn, sku, first_seen_on, last_seen_on, updated_at)
       VALUES ${values.join(',')}
       ON CONFLICT (listing_id) DO UPDATE SET
         fsn = EXCLUDED.fsn,
         sku = COALESCE(EXCLUDED.sku, unique_listings.sku),
         last_seen_on = GREATEST(unique_listings.last_seen_on, EXCLUDED.last_seen_on),
         updated_at = now()`,
      params
    );
    catalog += chunk.length;
  }

  if (jobs || offers || listings || eligibility) {
    await setCursor('offers_to_local_at', maxAt);
  }

  const summary = { jobs, offers, listings, eligibility, firstSeen, logs, catalog, cursor, maxAt };
  logger.info(summary, 'Synced offers Neon → office Postgres');
  return summary;
}

async function syncOffersLocalToNeon({ daysBack = 30 } = {}) {
  await offerDb.ensureSchema();
  if (!offerDb.isRemote) return { skipped: true, reason: 'offer_db_is_local' };
  if (!(await pingLocal())) return { skipped: true, reason: 'local_offline' };

  const { rows: countRows } = await offerDb.query('SELECT COUNT(*)::int AS n FROM offers');
  // Always push recent jobs/offers so Neon stays useful for UI; if empty, do a fuller seed
  const empty = (countRows[0]?.n || 0) === 0;
  const since = new Date(Date.now() - Math.max(1, daysBack) * 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);

  const { rows: offers } = await officeDb.query(
    empty
      ? `SELECT * FROM offers ORDER BY last_scraped_at DESC NULLS LAST LIMIT 5000`
      : `SELECT * FROM offers WHERE last_scraped_at::date >= $1::date ORDER BY last_scraped_at DESC LIMIT 5000`,
    empty ? [] : [since]
  );

  let upserted = 0;
  for (const o of offers) {
    await offerDb.query(
      `INSERT INTO offers
         (offer_id, title, offer_type, status, discount_text, discount_pct,
          start_date, end_date, last_scraped_at, last_job_id, raw_meta)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NULL,$10::jsonb)
       ON CONFLICT (offer_id) DO UPDATE SET
         title = EXCLUDED.title,
         offer_type = EXCLUDED.offer_type,
         status = EXCLUDED.status,
         discount_text = EXCLUDED.discount_text,
         discount_pct = EXCLUDED.discount_pct,
         start_date = EXCLUDED.start_date,
         end_date = EXCLUDED.end_date,
         last_scraped_at = EXCLUDED.last_scraped_at,
         raw_meta = EXCLUDED.raw_meta`,
      [
        o.offer_id,
        o.title,
        o.offer_type,
        o.status,
        o.discount_text,
        o.discount_pct,
        o.start_date,
        o.end_date,
        o.last_scraped_at,
        JSON.stringify(o.raw_meta || {}),
      ]
    );
    upserted += 1;
  }

  const { rows: listings } = await officeDb.query(
    `SELECT offer_id, scrape_date, downloaded_at, listing_id, fsn, sku,
            mrp, selling_price, benchmark_price, raw_row
     FROM offer_listings
     WHERE scrape_date >= $1::date
     ORDER BY downloaded_at DESC NULLS LAST
     LIMIT 80000`,
    [since]
  );
  let listingUpserted = 0;
  for (const r of listings) {
    await offerDb.query(
      `INSERT INTO offer_listings
         (offer_id, scrape_date, downloaded_at, job_id, listing_id, fsn, sku,
          mrp, selling_price, benchmark_price, raw_row)
       VALUES ($1,$2,$3,NULL,$4,$5,$6,$7,$8,$9,$10::jsonb)
       ON CONFLICT (offer_id, listing_id, scrape_date) DO UPDATE SET
         downloaded_at = EXCLUDED.downloaded_at,
         fsn = EXCLUDED.fsn,
         sku = EXCLUDED.sku,
         mrp = EXCLUDED.mrp,
         selling_price = EXCLUDED.selling_price,
         benchmark_price = EXCLUDED.benchmark_price,
         raw_row = EXCLUDED.raw_row`,
      [
        r.offer_id,
        r.scrape_date,
        r.downloaded_at,
        r.listing_id,
        r.fsn,
        r.sku,
        r.mrp,
        r.selling_price,
        r.benchmark_price,
        JSON.stringify(r.raw_row || {}),
      ]
    );
    listingUpserted += 1;
  }

  logger.info({ upserted, listingUpserted, empty }, 'Seeded/refreshed Neon offers from office');
  return { upserted, listingUpserted, empty };
}

async function runOfferDbSyncCycle() {
  const toNeon = await syncOffersLocalToNeon().catch((err) => {
    logger.warn({ err: err.message }, 'Office → Neon offer seed failed');
    return { error: err.message };
  });
  const toLocal = await syncOffersNeonToLocal().catch((err) => {
    logger.warn({ err: err.message }, 'Offer Neon → office sync failed');
    return { error: err.message };
  });
  return { toNeon, toLocal };
}

module.exports = {
  pingLocal,
  syncOffersNeonToLocal,
  syncOffersLocalToNeon,
  runOfferDbSyncCycle,
};
