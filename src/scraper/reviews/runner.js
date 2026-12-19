'use strict';

/**
 * Reviews scraper orchestrator.
 *
 * One job = one marketplace + a list of identifiers (FSNs or ASINs).
 * Per product: launch browser once, call the marketplace scraper, persist:
 *   - review_products (histogram + totals, upsert)
 *   - reviews (per-row, idempotent on dedupe_key)
 *   - review_product_daily (aggregated per-day for the dashboard chart)
 */

const reviewsDb = require('../../db/reviewsDb');
const logger = require('../../utils/logger');
const { launchBrowser, closeBrowser } = require('../browser');
const { uploadReviewImages } = require('../../utils/firebaseStorage');
const flipkartReviews = require('./flipkartReviews');
const amazonReviews = require('./amazonReviews');

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function pauseMs() {
  const min = Math.max(400, Number(process.env.REVIEWS_PAUSE_MS_MIN || 900));
  const max = Math.max(min, Number(process.env.REVIEWS_PAUSE_MS_MAX || 1800));
  return min + Math.floor(Math.random() * (max - min + 1));
}

async function appendLog(jobId, level, message) {
  try {
    await reviewsDb.query(
      `INSERT INTO review_scrape_job_logs (job_id, level, message)
       VALUES (
         (SELECT id FROM review_scrape_jobs WHERE id = $1 OR id = $1::bigint),
         $2, $3
       )`,
      [jobId, level, String(message).slice(0, 4000)]
    );
  } catch (err) {
    // Fall back without subquery in case the table does not yet exist
    try {
      await reviewsDb.query(
        `INSERT INTO review_scrape_job_logs (job_id, level, message) VALUES ($1,$2,$3)`,
        [jobId, level, String(message).slice(0, 4000)]
      );
    } catch (_) {
      /* ignore */
    }
  }
  logger.info({ jobId, level }, message);
}

function cleanIdentifiers(raw, marketplace) {
  const list = Array.isArray(raw)
    ? raw
    : String(raw || '')
        .split(/[\s,;\n]+/)
        .map((v) => v.trim())
        .filter(Boolean);
  const seen = new Set();
  const out = [];
  for (const v of list) {
    const id = String(v).trim();
    if (!id) continue;
    if (marketplace === 'amazon') {
      // ASIN = 10 alphanumeric chars
      if (!/^[A-Z0-9]{10}$/i.test(id)) continue;
    } else if (marketplace === 'flipkart') {
      // FSN — alphanumeric, 12-20 chars
      if (!/^[A-Z0-9]{8,24}$/i.test(id)) continue;
    }
    const upper = id.toUpperCase();
    if (seen.has(upper)) continue;
    seen.add(upper);
    out.push(upper);
  }
  return out;
}

async function scrapeOne(marketplace, identifier, opts, browser) {
  const page = await browser.newPage();
  await page.setViewport({ width: 1366, height: 900 });
  try {
    const result =
      marketplace === 'amazon'
        ? await amazonReviews.extractReviewsAndHistogram(page, identifier, opts)
        : await flipkartReviews.extractReviewsAndHistogram(page, identifier, opts);
    return result;
  } finally {
    try { await page.close(); } catch (_) { /* ignore */ }
  }
}

/**
 * @param {{ jobId:number, marketplace:'flipkart'|'amazon', identifiers:string[], lookbackDays?:number, maxPages?:number }} opts
 */
async function runReviewScrape(opts) {
  const marketplace = String(opts.marketplace || '').toLowerCase();
  if (!['flipkart', 'amazon'].includes(marketplace)) {
    throw new Error(`Invalid marketplace: ${marketplace}`);
  }

  const identifiers = cleanIdentifiers(opts.identifiers || [], marketplace);
  const lookbackDays = Math.max(1, Math.min(60, Number(opts.lookbackDays || 20)));
  const maxPages = Math.max(1, Math.min(50, Number(opts.maxPages || 10)));
  const jobId = opts.jobId;

  await reviewsDb.ensureSchema();
  await reviewsDb.query(
    `UPDATE review_scrape_jobs
        SET status = 'running', started_at = COALESCE(started_at, now()),
            total = $2, identifiers = $3::jsonb,
            lookback_days = $4, max_pages = $5
      WHERE id = $1`,
    [jobId, identifiers.length, JSON.stringify(identifiers), lookbackDays, maxPages]
  );
  await appendLog(
    jobId,
    'info',
    `Reviews scrape started — marketplace=${marketplace} count=${identifiers.length} lookback=${lookbackDays}d maxPages=${maxPages}`
  );

  if (!identifiers.length) {
    await reviewsDb.query(
      `UPDATE review_scrape_jobs
          SET status = 'failed', error_message = 'No valid identifiers supplied', finished_at = now()
        WHERE id = $1`,
      [jobId]
    );
    await appendLog(jobId, 'error', 'No valid identifiers supplied');
    return { ok: 0, fail: 0, processed: 0 };
  }

  // If user selected "purge existing data", remove previous reviews for these identifiers
  if (opts.purgePrevious) {
    await appendLog(jobId, 'info', `[Purge] Clearing prior review records for ${identifiers.length} identifiers on ${marketplace.toUpperCase()}...`);
    try {
      const purged = await reviewsDb.purgeReviewsData({ marketplace, identifiers });
      await appendLog(
        jobId,
        'info',
        `[Purge] Removed ${purged.reviews} reviews, ${purged.daily} daily entries, and ${purged.snapshots} snapshots.`
      );
    } catch (purgeErr) {
      logger.warn({ err: purgeErr.message }, 'Failed to purge prior reviews before scrape');
      await appendLog(jobId, 'warn', `[Purge Warning] ${purgeErr.message}`);
    }
  }

  let browser = null;
  let ok = 0;
  let fail = 0;
  let processed = 0;
  let aborted = false;
  const shouldAbort = typeof opts.shouldAbort === 'function' ? opts.shouldAbort : () => false;
  const startedAt = Date.now();

  try {
    browser = await launchBrowser();
    for (const identifier of identifiers) {
      if (shouldAbort()) {
        aborted = true;
        await appendLog(jobId, 'warn', 'Reviews scrape stopped by user request.');
        break;
      }
      processed += 1;
      await appendLog(
        jobId,
        'info',
        `[${processed}/${identifiers.length}] Connecting to ${marketplace.toUpperCase()} for ${identifier}...`
      );
      try {
        const result = await scrapeOne(
          marketplace,
          identifier,
          { lookbackDays, maxPages },
          browser
        );

        if (result.blocked) {
          fail += 1;
          await reviewsDb.upsertProduct({
            marketplace,
            identifier,
            product_url:
              marketplace === 'amazon' ? amazonReviews.buildProductUrl(identifier) : null,
            title: result.product?.title || null,
            brand: result.product?.brand || null,
            total_ratings: result.product?.total_ratings ?? null,
            total_reviews: result.product?.total_reviews ?? null,
            average_rating: result.product?.average_rating ?? null,
            star_5_count: result.product?.star_5 || 0,
            star_4_count: result.product?.star_4 || 0,
            star_3_count: result.product?.star_3 || 0,
            star_2_count: result.product?.star_2 || 0,
            star_1_count: result.product?.star_1 || 0,
            scrape_status: 'blocked',
            scrape_error: result.blockedReason
              ? `Blocked: ${result.blockedReason}`
              : 'Amazon/Flipkart served a captcha or sign-in wall',
          });
          await appendLog(
            jobId,
            'error',
            `[${processed}/${identifiers.length}] ${marketplace}/${identifier} blocked (${result.blockedReason || 'captcha_or_signin_wall'}). Aborting run.`
          );
          await reviewsDb.query(
            `UPDATE review_scrape_jobs
                SET processed = $2, ok_count = $3, fail_count = $4,
                    error_message = $5, status = 'failed', finished_at = now()
              WHERE id = $1`,
            [jobId, processed, ok, fail, `Blocked on ${marketplace}/${identifier}`]
          );
          break;
        }

        // Product does not exist (bad ASIN/FSN) or the page came back with
        // no usable data — never store this as a healthy "ok with zeros" row,
        // otherwise the dashboard shows fake 0-rating products.
        if (result.notFound || result.empty) {
          const isMissing = Boolean(result.notFound);
          fail += 1;
          await reviewsDb.upsertProduct({
            marketplace,
            identifier,
            product_url:
              marketplace === 'amazon' ? amazonReviews.buildProductUrl(identifier) : null,
            title: result.product?.title || null,
            brand: result.product?.brand || null,
            total_ratings: null,
            total_reviews: null,
            average_rating: null,
            star_5_count: 0,
            star_4_count: 0,
            star_3_count: 0,
            star_2_count: 0,
            star_1_count: 0,
            scrape_status: isMissing ? 'not_found' : 'empty',
            scrape_error: isMissing
              ? `No such product page (${result.stopReason || 'not_found'})`
              : `Page reachable but no reviews/totals parsed (${result.stopReason || 'empty'}${result.error ? `: ${result.error}` : ''})`,
          });
          await appendLog(
            jobId,
            'error',
            `[${processed}/${identifiers.length}] ${marketplace}/${identifier} ${isMissing ? 'not found' : 'empty'} (stop=${result.stopReason || 'unknown'}).`
          );
        } else {
          await reviewsDb.upsertProduct({
            marketplace,
            identifier,
            product_url:
              marketplace === 'amazon'
                ? amazonReviews.buildProductUrl(identifier)
                : flipkartReviews.buildProductUrl(identifier),
            title: result.product?.title || null,
            brand: result.product?.brand || null,
            total_ratings: result.product?.total_ratings,
            total_reviews: result.product?.total_reviews,
            average_rating: result.product?.average_rating,
            star_5_count: result.product?.star_5 || 0,
            star_4_count: result.product?.star_4 || 0,
            star_3_count: result.product?.star_3 || 0,
            star_2_count: result.product?.star_2 || 0,
            star_1_count: result.product?.star_1 || 0,
            scrape_status: 'ok',
            scrape_error: null,
          });

          // Record day-wise snapshot in review_product_snapshots
          await reviewsDb.recordProductSnapshot({
            marketplace,
            identifier,
            totalRatings: result.product?.total_ratings,
            totalReviews: result.product?.total_reviews,
            averageRating: result.product?.average_rating,
            star5Count: result.product?.star_5 || 0,
            star4Count: result.product?.star_4 || 0,
            star3Count: result.product?.star_3 || 0,
            star2Count: result.product?.star_2 || 0,
            star1Count: result.product?.star_1 || 0,
          });

          let insertedNew = 0;
          let archivedPhotos = 0;
          for (const r of result.reviews || []) {
            // Belt-and-braces: scrapers set these, but the DB requires NOT NULL.
            r.marketplace = r.marketplace || marketplace;
            r.identifier = r.identifier || identifier;
            if (!r.dedupe_key) continue;

            // Archive customer review images to Firebase Storage (with graceful CDN fallback)
            if (Array.isArray(r.images) && r.images.length > 0) {
              try {
                r.images = await uploadReviewImages({
                  marketplace,
                  identifier,
                  reviewId: r.external_review_id || r.dedupe_key.slice(-16),
                  imageUrls: r.images,
                  maxImages: 6,
                });
                archivedPhotos += r.images.length;
              } catch (imgErr) {
                logger.warn({ err: imgErr.message, identifier }, 'Firebase image archive notice');
              }
            }

            const before = await reviewsDb.query(
              `SELECT 1 FROM reviews WHERE dedupe_key = $1`,
              [r.dedupe_key]
            );
            await reviewsDb.insertReview(jobId, r);
            if (!before.rowCount) insertedNew += 1;
          }
          await reviewsDb.applyDailySummary(jobId, marketplace, identifier);

          ok += 1;
          const photoMsg = archivedPhotos > 0 ? ` | 📷 ${archivedPhotos} photos archived` : '';
          await appendLog(
            jobId,
            'info',
            `✓ [${processed}/${identifiers.length}] ${marketplace.toUpperCase()} ${identifier}: "${(result.product?.title || 'Product').slice(0, 42)}..." | Rating: ${result.product?.average_rating ?? 'N/A'}★ (${result.product?.total_ratings?.toLocaleString() ?? 0} ratings, ${result.product?.total_reviews?.toLocaleString() ?? 0} total reviews) | Captured ${result.reviews.length} reviews (${insertedNew} new${photoMsg})`
          );
        }
      } catch (err) {
        fail += 1;
        await reviewsDb.upsertProduct({
          marketplace,
          identifier,
          product_url:
            marketplace === 'amazon' ? amazonReviews.buildProductUrl(identifier) : null,
          scrape_status: 'error',
          scrape_error: String(err.message).slice(0, 500),
        });
        await appendLog(
          jobId,
          'error',
          `${marketplace}/${identifier} failed: ${err.message}`
        );
      }

      await reviewsDb.query(
        `UPDATE review_scrape_jobs
            SET processed = $2, ok_count = $3, fail_count = $4
          WHERE id = $1`,
        [jobId, processed, ok, fail]
      );

      await sleep(pauseMs());
    }

    const finalStatus = aborted || shouldAbort() ? 'cancelled' : 'completed';
    await reviewsDb.query(
      `UPDATE review_scrape_jobs
          SET status = $5, finished_at = now(), processed = $2, ok_count = $3, fail_count = $4
        WHERE id = $1`,
      [jobId, processed, ok, fail, finalStatus]
    );
    await appendLog(jobId, 'info', `Done (${finalStatus}) — ok=${ok} fail=${fail} processed=${processed}`);
  } catch (err) {
    await reviewsDb.query(
      `UPDATE review_scrape_jobs
          SET status = 'failed', error_message = $2, finished_at = now(),
              processed = $3, ok_count = $4, fail_count = $5
        WHERE id = $1`,
      [jobId, String(err.message).slice(0, 1000), processed, ok, fail]
    );
    await appendLog(jobId, 'error', `Job failed: ${err.message}`);
    throw err;
  } finally {
    await closeBrowser(browser);
  }

  return { ok, fail, processed };
}

module.exports = { runReviewScrape, cleanIdentifiers };
