'use strict';

const amazonDb = require('../../db/amazonDb');
const logger = require('../../utils/logger');
const { launchBrowser, closeBrowser } = require('../browser');
const { scrapeTop50Asins } = require('./bestsellers');
const { scrapeAsinDetails } = require('./pdp');
const { uploadAsinImages, enabled: firebaseEnabled } = require('../../utils/firebaseStorage');

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function pauseMs() {
  const min = Math.max(400, Number(process.env.AMAZON_PAUSE_MS_MIN || 800));
  const max = Math.max(min, Number(process.env.AMAZON_PAUSE_MS_MAX || 1600));
  return min + Math.floor(Math.random() * (max - min + 1));
}

async function appendLog(jobId, level, message) {
  try {
    await amazonDb.query(
      `INSERT INTO amazon_scrape_job_logs (job_id, level, message) VALUES ($1,$2,$3)`,
      [jobId, level, String(message).slice(0, 4000)]
    );
  } catch (_) {
    /* ignore */
  }
  logger.info({ jobId, level }, message);
}

const FEED_TYPE = {
  'womens-kurtas-kurtis': 'kurta',
  'womens-sarees': 'saree',
};

/**
 * Max 2 attempts per ASIN (same rule as Flipkart batch).
 */
async function scrapeWithRetry(page, asin, opts, maxAttempts = 2) {
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await scrapeAsinDetails(page, asin, opts);
    } catch (err) {
      lastErr = err;
      await appendLog(
        opts.jobId,
        'warn',
        `ASIN ${asin} attempt ${attempt}/${maxAttempts} failed: ${err.message}`
      );
      if (attempt < maxAttempts) await sleep(1500 * attempt);
    }
  }
  throw lastErr || new Error('scrape failed');
}

async function upsertProduct(detail, categoryId, scrapeDate, rank) {
  const attrs = detail.attributes || {};
  await amazonDb.query(
    `INSERT INTO amazon_products (
       asin, category_id, feed_product_type, brand_name, item_name, product_description,
       bullet_points, part_number, manufacturer, color_name, material_type, fabric_type,
       pattern_type, style_name, department_name, care_instructions,
       standard_price, maximum_retail_price, attributes, image_urls,
       last_scraped_at, last_rank_date, last_rank, scrape_status, scrape_error
     ) VALUES (
       $1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19::jsonb,$20::jsonb,
       now(),$21,$22,'ok',NULL
     )
     ON CONFLICT (asin) DO UPDATE SET
       category_id = EXCLUDED.category_id,
       feed_product_type = COALESCE(EXCLUDED.feed_product_type, amazon_products.feed_product_type),
       brand_name = EXCLUDED.brand_name,
       item_name = EXCLUDED.item_name,
       product_description = EXCLUDED.product_description,
       bullet_points = EXCLUDED.bullet_points,
       part_number = EXCLUDED.part_number,
       manufacturer = EXCLUDED.manufacturer,
       color_name = EXCLUDED.color_name,
       material_type = EXCLUDED.material_type,
       fabric_type = EXCLUDED.fabric_type,
       pattern_type = EXCLUDED.pattern_type,
       style_name = EXCLUDED.style_name,
       department_name = EXCLUDED.department_name,
       care_instructions = EXCLUDED.care_instructions,
       standard_price = EXCLUDED.standard_price,
       maximum_retail_price = EXCLUDED.maximum_retail_price,
       attributes = EXCLUDED.attributes,
       image_urls = EXCLUDED.image_urls,
       last_scraped_at = now(),
       last_rank_date = EXCLUDED.last_rank_date,
       last_rank = EXCLUDED.last_rank,
       scrape_status = 'ok',
       scrape_error = NULL`,
    [
      detail.asin,
      categoryId,
      FEED_TYPE[categoryId] || attrs.feed_product_type,
      detail.brand_name,
      detail.item_name,
      detail.product_description,
      JSON.stringify(detail.bullet_points || []),
      detail.part_number,
      detail.manufacturer,
      detail.color_name,
      detail.material_type,
      detail.fabric_type,
      detail.pattern_type,
      detail.style_name,
      detail.department_name,
      detail.care_instructions,
      detail.standard_price,
      detail.maximum_retail_price,
      JSON.stringify(attrs),
      JSON.stringify(detail.image_urls || []),
      scrapeDate,
      rank,
    ]
  );

  await amazonDb.query(
    `INSERT INTO amazon_product_daily (
       scrape_date, category_id, asin, rank, standard_price, maximum_retail_price,
       item_name, brand_name, attributes, scraped_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,now())
     ON CONFLICT (scrape_date, category_id, asin) DO UPDATE SET
       rank = EXCLUDED.rank,
       standard_price = EXCLUDED.standard_price,
       maximum_retail_price = EXCLUDED.maximum_retail_price,
       item_name = EXCLUDED.item_name,
       brand_name = EXCLUDED.brand_name,
       attributes = EXCLUDED.attributes,
       scraped_at = now()`,
    [
      scrapeDate,
      categoryId,
      detail.asin,
      rank,
      detail.standard_price,
      detail.maximum_retail_price,
      detail.item_name,
      detail.brand_name,
      JSON.stringify(attrs),
    ]
  );
}

async function ensureImages(asin, categoryId, imageUrls) {
  const { rows } = await amazonDb.query(
    `SELECT firebase_images, images_uploaded_at FROM amazon_products WHERE asin = $1`,
    [asin]
  );
  const existing = rows[0]?.firebase_images;
  if (Array.isArray(existing) && existing.length > 0) {
    return { skipped: true, images: existing };
  }
  if (!firebaseEnabled()) return { skipped: true, images: [] };

  const uploaded = await uploadAsinImages({ asin, categoryId, imageUrls });
  if (uploaded.length) {
    await amazonDb.query(
      `UPDATE amazon_products
       SET firebase_images = $1::jsonb, images_uploaded_at = now()
       WHERE asin = $2`,
      [JSON.stringify(uploaded), asin]
    );
  }
  return { skipped: false, images: uploaded };
}

/**
 * @param {{ jobId:number, categoryId?:string|null, scrapeDate?:string }} opts
 */
async function runAmazonTop50Scrape({ jobId, categoryId = null, scrapeDate = null } = {}) {
  await amazonDb.ensureSchema();
  const date =
    scrapeDate ||
    new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

  let cats;
  if (categoryId) {
    const { rows } = await amazonDb.query(
      `SELECT * FROM amazon_categories WHERE id = $1 AND enabled = true`,
      [categoryId]
    );
    cats = rows;
  } else {
    const { rows } = await amazonDb.query(
      `SELECT * FROM amazon_categories WHERE enabled = true ORDER BY sort_order, id`
    );
    cats = rows;
  }

  if (!cats.length) throw new Error('No enabled Amazon categories');

  await amazonDb.query(
    `UPDATE amazon_scrape_jobs SET status = 'running', started_at = now() WHERE id = $1`,
    [jobId]
  );
  await appendLog(jobId, 'info', `Amazon Top-50 scrape started for ${cats.length} categor(y/ies) (${date})`);

  let browser = null;
  let ok = 0;
  let fail = 0;
  let processed = 0;

  try {
    browser = await launchBrowser();
    const page = await browser.newPage();
    await page.setViewport({ width: 1366, height: 900 });

    for (const cat of cats) {
      await appendLog(jobId, 'info', `Category: ${cat.label} — fetching bestsellers…`);
      let top50 = [];
      try {
        top50 = await scrapeTop50Asins(page, cat.bestsellers_url);
      } catch (err) {
        await appendLog(jobId, 'error', `Bestsellers failed (${cat.id}): ${err.message}`);
        fail += 1;
        continue;
      }

      await appendLog(jobId, 'info', `Found ${top50.length} ASINs for ${cat.label}`);
      await amazonDb.query(
        `UPDATE amazon_scrape_jobs SET total = total + $1 WHERE id = $2`,
        [top50.length, jobId]
      );

      // Replace today's ranks for this category
      await amazonDb.query(
        `DELETE FROM amazon_top50_ranks WHERE scrape_date = $1 AND category_id = $2`,
        [date, cat.id]
      );
      for (const row of top50) {
        await amazonDb.query(
          `INSERT INTO amazon_top50_ranks (scrape_date, category_id, rank, asin, title, product_url)
           VALUES ($1,$2,$3,$4,$5,$6)
           ON CONFLICT (scrape_date, category_id, rank) DO UPDATE SET
             asin = EXCLUDED.asin, title = EXCLUDED.title, product_url = EXCLUDED.product_url`,
          [date, cat.id, row.rank, row.asin, row.title || null, row.productUrl]
        );
      }

      for (const row of top50) {
        processed += 1;
        try {
          const detail = await scrapeWithRetry(
            page,
            row.asin,
            {
              feedProductType: cat.feed_product_type || FEED_TYPE[cat.id] || null,
              browseNode: cat.browse_node || null,
              jobId,
            },
            2
          );
          await upsertProduct(detail, cat.id, date, row.rank);
          const img = await ensureImages(row.asin, cat.id, detail.image_urls || []);
          ok += 1;
          await appendLog(
            jobId,
            'info',
            `#${row.rank} ${row.asin} ok — images ${img.skipped ? 'cached' : `uploaded ${img.images.length}`}`
          );
        } catch (err) {
          fail += 1;
          await amazonDb.query(
            `INSERT INTO amazon_products (asin, category_id, scrape_status, scrape_error, last_scraped_at, last_rank_date, last_rank)
             VALUES ($1,$2,'error',$3,now(),$4,$5)
             ON CONFLICT (asin) DO UPDATE SET
               scrape_status = 'error',
               scrape_error = EXCLUDED.scrape_error,
               last_scraped_at = now(),
               last_rank_date = EXCLUDED.last_rank_date,
               last_rank = EXCLUDED.last_rank`,
            [row.asin, cat.id, String(err.message).slice(0, 500), date, row.rank]
          );
          await appendLog(jobId, 'error', `#${row.rank} ${row.asin} failed: ${err.message}`);
        }

        await amazonDb.query(
          `UPDATE amazon_scrape_jobs
           SET processed = $1, ok_count = $2, fail_count = $3
           WHERE id = $4`,
          [processed, ok, fail, jobId]
        );
        await sleep(pauseMs());
      }
    }

    await amazonDb.query(
      `UPDATE amazon_scrape_jobs
       SET status = 'completed', finished_at = now(), processed = $1, ok_count = $2, fail_count = $3
       WHERE id = $4`,
      [processed, ok, fail, jobId]
    );
    await appendLog(jobId, 'info', `Done — ok=${ok} fail=${fail} processed=${processed}`);

    try {
      await appendLog(jobId, 'info', 'Building daily competitive analysis + emails…');
      const { runPostScrapeAnalysis } = require('./analysis');
      const analysis = await runPostScrapeAnalysis(date);
      await appendLog(
        jobId,
        'info',
        `Analysis emailed — ownBrands=${analysis.ownBrands} rank↑=${analysis.totals.rankImproved} rank↓=${analysis.totals.rankDropped}`
      );
    } catch (err) {
      await appendLog(jobId, 'warn', `Analysis/email skipped: ${err.message}`);
    }
  } catch (err) {
    await amazonDb.query(
      `UPDATE amazon_scrape_jobs
       SET status = 'failed', error_message = $1, finished_at = now(),
           processed = $2, ok_count = $3, fail_count = $4
       WHERE id = $5`,
      [String(err.message).slice(0, 1000), processed, ok, fail, jobId]
    );
    await appendLog(jobId, 'error', `Job failed: ${err.message}`);
    throw err;
  } finally {
    await closeBrowser(browser);
  }

  return { ok, fail, processed };
}

module.exports = { runAmazonTop50Scrape };
