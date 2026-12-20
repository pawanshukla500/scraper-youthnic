'use strict';

const myntraDb = require('../../db/myntraDb');
const logger = require('../../utils/logger');
const {
  launchBrowser,
  closeBrowser,
  clearStaleChromeProfiles,
  detectCaptcha,
} = require('../browser');
const {
  extractMyx,
  parseListingProduct,
  parsePdpData,
  absoluteMyntraUrl,
} = require('./parser');

const DEFAULT_START_URL = 'https://www.myntra.com/kurta-set-for-woman?sort=popularity';
const PRODUCT_CARD_SELECTOR = '.product-base';
const PRODUCT_LINK_SELECTOR = '.product-base a[href*="/buy"], .product-base a[href]';
const NEXT_BUTTON_SELECTOR = 'li.pagination-next';
const DEFAULT_HEADERS = {
  'user-agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'accept-language': 'en-IN,en;q=0.9',
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function todayIst() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

function pageUrl(startUrl, pageNo) {
  const ensureSort = myntraDb.ensureMyntraSortUrl || ((u) => {
    try {
      const parsed = new URL(u || DEFAULT_START_URL);
      if (!parsed.searchParams.has('sort')) parsed.searchParams.set('sort', 'popularity');
      return parsed.toString();
    } catch (_) { return u || DEFAULT_START_URL; }
  });
  const url = new URL(ensureSort(startUrl || DEFAULT_START_URL));
  url.searchParams.set('p', String(pageNo));
  return url.toString();
}

function normalizeCategory(row, fallback = {}) {
  const id = String(row?.id || fallback.id || 'manual').trim() || 'manual';
  const label = String(row?.label || fallback.label || id).trim() || id;
  const ensureSort = myntraDb.ensureMyntraSortUrl || ((u) => u);
  const rawUrl = String(row?.listing_url || row?.listingUrl || fallback.listingUrl || DEFAULT_START_URL).trim();
  return {
    id,
    label,
    listingUrl: ensureSort(rawUrl),
    maxPages: clampInt(row?.max_pages ?? row?.maxPages ?? fallback.maxPages, 10, 1, 10),
    maxProducts: clampInt(row?.max_products ?? row?.maxProducts ?? fallback.maxProducts, 500, 1, 500),
    delayMs: clampInt(row?.delay_ms ?? row?.delayMs ?? fallback.delayMs, 1000, 1000, 60_000),
  };
}

function withLimitOverrides(category, { maxPages, maxProducts, delayMs } = {}) {
  const normalized = normalizeCategory(category, { maxPages, maxProducts, delayMs });
  if (maxPages != null && maxPages !== '') normalized.maxPages = clampInt(maxPages, normalized.maxPages, 1, 10);
  if (maxProducts != null && maxProducts !== '') {
    normalized.maxProducts = clampInt(maxProducts, normalized.maxProducts, 1, 500);
  }
  if (delayMs != null && delayMs !== '') normalized.delayMs = clampInt(delayMs, normalized.delayMs, 1000, 60_000);
  return normalized;
}

async function resolveCategories({ categories, categoryIds, startUrl, maxPages, maxProducts, delayMs }) {
  await myntraDb.ensureSchema();
  if (Array.isArray(categories) && categories.length) {
    return categories.map((c) => withLimitOverrides(c, { maxPages, maxProducts, delayMs }));
  }

  const ids = (Array.isArray(categoryIds) ? categoryIds : [categoryIds])
    .flatMap((value) => String(value || '').split(','))
    .map((value) => value.trim())
    .filter((value) => value && (!startUrl || value.toLowerCase() !== 'manual'));

  if (ids.length) {
    const rows = await myntraDb.getCategoriesByIds(ids);
    if (!rows.length) throw new Error(`No Myntra categories found for: ${ids.join(', ')}`);
    return rows.map((c) => withLimitOverrides(c, { maxPages, maxProducts, delayMs }));
  }

  if (startUrl) {
    return [
      withLimitOverrides(
        {
          id: 'manual',
          label: 'Manual URL',
          listing_url: startUrl,
          max_pages: maxPages,
          max_products: maxProducts,
          delay_ms: delayMs,
        },
        { maxPages, maxProducts, delayMs }
      ),
    ];
  }

  const enabled = await myntraDb.listCategories({ enabledOnly: true });
  if (!enabled.length) {
    throw new Error('No enabled Myntra categories configured. Add one under Myntra → Category URLs.');
  }
  return enabled.map((c) => withLimitOverrides(c, { maxPages, maxProducts, delayMs }));
}

async function fetchHtml(url, timeoutMs = 90_000) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      headers: DEFAULT_HEADERS,
      signal: controller.signal,
    });
    const text = await response.text();
    if (!response.ok) {
      const err = new Error(`Myntra request failed ${response.status}`);
      err.responseStatus = response.status;
      err.bodySnippet = text.slice(0, 500);
      throw err;
    }
    return text;
  } finally {
    clearTimeout(timeout);
  }
}

async function appendLog(jobId, level, message) {
  try {
    if (jobId) {
      await myntraDb.query(
        `INSERT INTO myntra_scrape_job_logs (job_id, level, message) VALUES ($1,$2,$3)`,
        [jobId, level, String(message).slice(0, 4000)]
      );
    }
  } catch (_) {
    /* best-effort log */
  }
  logger.info({ jobId, level }, message);
}

async function upsertListingSnapshot({ jobId, categoryId, pageNo, rank, listing }) {
  await myntraDb.query(
    `INSERT INTO myntra_listing_snapshots (job_id, category_id, page_no, rank, product_id, listing)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb)
     ON CONFLICT (job_id, category_id, page_no, rank) DO UPDATE SET
       product_id = EXCLUDED.product_id,
       listing = EXCLUDED.listing`,
    [jobId, categoryId, pageNo, rank, listing.productId, JSON.stringify(listing.raw || listing)]
  );
}

async function upsertProduct(detail, listing, { jobId, scrapeDate, categoryId }) {
  const productUrl =
    detail.productUrl ||
    listing.productUrl ||
    absoluteMyntraUrl(detail.landingPageUrl || listing.landingPageUrl);
  await myntraDb.query(
    `INSERT INTO myntra_products (
       product_id, product_code, product_url, landing_page_url, brand, product_name,
       description, material_care, size_fit, product_details, specifications, images,
       search_image, price, mrp, discount_percent, discount_label, rating, rating_count,
       reviews_count, seller_name, selected_seller, sellers, manufacturer, country_of_origin,
       gender, master_category, sub_category, article_type, base_colour, primary_colour,
       sizes, inventory, colours, ratings_raw, raw, last_scraped_at, scrape_status, scrape_error
     ) VALUES (
       $1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12::jsonb,$13,$14,$15,$16,$17,$18,$19,
       $20,$21,$22::jsonb,$23::jsonb,$24,$25,$26,$27,$28,$29,$30,$31,$32::jsonb,$33::jsonb,
       $34::jsonb,$35::jsonb,$36::jsonb,now(),'ok',NULL
     )
     ON CONFLICT (product_id) DO UPDATE SET
       product_code = EXCLUDED.product_code,
       product_url = EXCLUDED.product_url,
       landing_page_url = EXCLUDED.landing_page_url,
       brand = EXCLUDED.brand,
       product_name = EXCLUDED.product_name,
       description = EXCLUDED.description,
       material_care = EXCLUDED.material_care,
       size_fit = EXCLUDED.size_fit,
       product_details = EXCLUDED.product_details,
       specifications = EXCLUDED.specifications,
       images = EXCLUDED.images,
       search_image = EXCLUDED.search_image,
       price = EXCLUDED.price,
       mrp = EXCLUDED.mrp,
       discount_percent = EXCLUDED.discount_percent,
       discount_label = EXCLUDED.discount_label,
       rating = EXCLUDED.rating,
       rating_count = EXCLUDED.rating_count,
       reviews_count = EXCLUDED.reviews_count,
       seller_name = EXCLUDED.seller_name,
       selected_seller = EXCLUDED.selected_seller,
       sellers = EXCLUDED.sellers,
       manufacturer = EXCLUDED.manufacturer,
       country_of_origin = EXCLUDED.country_of_origin,
       gender = EXCLUDED.gender,
       master_category = EXCLUDED.master_category,
       sub_category = EXCLUDED.sub_category,
       article_type = EXCLUDED.article_type,
       base_colour = EXCLUDED.base_colour,
       primary_colour = EXCLUDED.primary_colour,
       sizes = EXCLUDED.sizes,
       inventory = EXCLUDED.inventory,
       colours = EXCLUDED.colours,
       ratings_raw = EXCLUDED.ratings_raw,
       raw = EXCLUDED.raw,
       last_scraped_at = now(),
       scrape_status = 'ok',
       scrape_error = NULL`,
    [
      detail.productId,
      detail.productCode,
      productUrl,
      detail.landingPageUrl || listing.landingPageUrl || null,
      detail.brand || listing.brand || null,
      detail.productName || listing.productName || null,
      detail.description || null,
      detail.materialCare || null,
      detail.sizeFit || null,
      JSON.stringify(detail.productDetails || []),
      JSON.stringify(detail.specifications || {}),
      JSON.stringify(detail.images || listing.imageUrls || []),
      detail.searchImage || listing.searchImage || null,
      detail.price ?? listing.price ?? null,
      detail.mrp ?? listing.mrp ?? null,
      detail.discountPercent ?? null,
      detail.discountLabel || listing.discountLabel || null,
      detail.rating ?? listing.rating ?? null,
      detail.ratingCount ?? listing.ratingCount ?? null,
      detail.reviewsCount ?? null,
      detail.sellerName || null,
      JSON.stringify(detail.selectedSeller || {}),
      JSON.stringify(detail.sellers || []),
      detail.manufacturer || null,
      detail.countryOfOrigin || null,
      detail.gender || listing.gender || null,
      detail.masterCategory || listing.masterCategory || null,
      detail.subCategory || listing.subCategory || null,
      detail.articleType || listing.articleType || null,
      detail.baseColour || null,
      detail.primaryColour || listing.primaryColour || null,
      JSON.stringify(detail.sizes || []),
      JSON.stringify(detail.inventory || listing.inventory || []),
      JSON.stringify(detail.colours || []),
      JSON.stringify(detail.ratingsRaw || {}),
      JSON.stringify(detail.raw || {}),
    ]
  );

  await myntraDb.query(
    `INSERT INTO myntra_product_daily (
       scrape_date, category_id, product_id, job_id, page_no, rank, price, mrp, rating, rating_count, attributes, scraped_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,now())
     ON CONFLICT (scrape_date, category_id, product_id) DO UPDATE SET
       job_id = EXCLUDED.job_id,
       page_no = EXCLUDED.page_no,
       rank = EXCLUDED.rank,
       price = EXCLUDED.price,
       mrp = EXCLUDED.mrp,
       rating = EXCLUDED.rating,
       rating_count = EXCLUDED.rating_count,
       attributes = EXCLUDED.attributes,
       scraped_at = now()`,
    [
      scrapeDate,
      categoryId || 'manual',
      detail.productId,
      jobId,
      listing.pageNo || null,
      listing.rank || null,
      detail.price ?? listing.price ?? null,
      detail.mrp ?? listing.mrp ?? null,
      detail.rating ?? listing.rating ?? null,
      detail.ratingCount ?? listing.ratingCount ?? null,
      JSON.stringify({
        categoryId: categoryId || 'manual',
        categoryLabel: listing.categoryLabel || null,
        brand: detail.brand || listing.brand || null,
        productName: detail.productName || listing.productName || null,
        productUrl,
        searchImage: detail.searchImage || listing.searchImage || null,
        images: detail.images || listing.imageUrls || [],
        specifications: detail.specifications || {},
        sellerName: detail.sellerName || null,
      }),
    ]
  );
}

async function markProductError(productId, listing, errorMessage) {
  if (!productId) return;
  await myntraDb.query(
    `INSERT INTO myntra_products (
       product_id, product_code, product_url, landing_page_url, brand, product_name,
       search_image, price, mrp, rating, rating_count, gender, master_category,
       sub_category, article_type, primary_colour, inventory, images,
       last_scraped_at, scrape_status, scrape_error
     ) VALUES (
       $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb,$18::jsonb,
       now(),'error',$19
     )
     ON CONFLICT (product_id) DO UPDATE SET
       scrape_status = 'error',
       scrape_error = EXCLUDED.scrape_error,
       last_scraped_at = now()`,
    [
      productId,
      String(productId),
      listing.productUrl || null,
      listing.landingPageUrl || null,
      listing.brand || null,
      listing.productName || null,
      listing.searchImage || null,
      listing.price ?? null,
      listing.mrp ?? null,
      listing.rating ?? null,
      listing.ratingCount ?? null,
      listing.gender || null,
      listing.masterCategory || null,
      listing.subCategory || null,
      listing.articleType || null,
      listing.primaryColour || null,
      JSON.stringify(listing.inventory || []),
      JSON.stringify(listing.imageUrls || []),
      String(errorMessage || '').slice(0, 1000),
    ]
  );
}

async function prepareMyntraListingPage(page) {
  await page.setUserAgent(DEFAULT_HEADERS['user-agent']);
  await page.setExtraHTTPHeaders({ 'accept-language': DEFAULT_HEADERS['accept-language'] });
  page.setDefaultTimeout(60_000);
  page.setDefaultNavigationTimeout(90_000);
}

async function waitForListingCards(page) {
  await page.waitForFunction(
    (selector) => {
      const cards = Array.from(document.querySelectorAll(selector));
      return cards.some((card) => card.querySelector('a[href*="/buy"], a[href]'));
    },
    { timeout: 60_000 },
    PRODUCT_CARD_SELECTOR
  );
}

async function readPageMarker(page) {
  return page.evaluate(() => {
    const text = document.body?.innerText || '';
    return (text.match(/Page\s+\d+\s+of\s+\d+/i) || [''])[0];
  });
}

async function firstVisibleProductId(page) {
  return page.evaluate(() => {
    const href = document.querySelector('.product-base a[href*="/buy"], .product-base a[href]')?.href || '';
    return (href.match(/\/(\d+)\/buy(?:[/?#]|$)/) || [])[1] || '';
  });
}

async function scrollListingPage(page) {
  await page.evaluate(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    let stableRounds = 0;
    let lastHeight = 0;
    for (let i = 0; i < 16; i += 1) {
      window.scrollBy(0, Math.max(650, Math.floor(window.innerHeight * 0.8)));
      await wait(250);
      const height = document.documentElement.scrollHeight || document.body.scrollHeight || 0;
      const bottom = window.scrollY + window.innerHeight >= height - 8;
      stableRounds = height === lastHeight ? stableRounds + 1 : 0;
      lastHeight = height;
      if (bottom && stableRounds >= 1) break;
    }
    window.scrollTo(0, document.documentElement.scrollHeight || document.body.scrollHeight || 0);
    await wait(650);
  });
}

async function extractVisibleListingCards(page) {
  return page.evaluate(
    ({ cardSelector }) => {
      const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim();
      const firstText = (root, selectors) => {
        for (const selector of selectors) {
          const value = clean(root.querySelector(selector)?.textContent);
          if (value) return value;
        }
        return '';
      };
      const imageSrc = (img) => {
        if (!img) return '';
        const srcset = img.getAttribute('srcset') || img.getAttribute('data-srcset') || '';
        const srcFromSet = srcset
          .split(',')
          .map((part) => part.trim().split(/\s+/)[0])
          .filter(Boolean)
          .pop();
        return (
          img.currentSrc ||
          img.src ||
          img.getAttribute('src') ||
          img.getAttribute('data-src') ||
          srcFromSet ||
          ''
        );
      };
      const productIdFromHref = (href) => {
        const match = String(href || '').match(/\/(\d+)\/buy(?:[/?#]|$)/);
        return match ? match[1] : '';
      };
      const parseRating = (value) => {
        const text = clean(value);
        const ratingMatch = text.match(/(\d+(?:\.\d+)?)/);
        const parts = text.split('|');
        return {
          rating: ratingMatch ? Number(ratingMatch[1]) : null,
          ratingCount: parts[1] ? parts[1].replace(/[^\d]/g, '') : null,
        };
      };
      const pageMarker = (document.body?.innerText || '').match(/Page\s+\d+\s+of\s+\d+/i)?.[0] || '';
      const cards = Array.from(document.querySelectorAll(cardSelector));
      const products = [];
      for (const card of cards) {
        const anchor = card.querySelector('a[href*="/buy"]') || card.querySelector('a[href]');
        if (!anchor) continue;
        const href = anchor.href || anchor.getAttribute('href') || '';
        const productId = productIdFromHref(href);
        if (!productId) continue;
        const url = new URL(href, window.location.origin);
        const image = imageSrc(card.querySelector('img'));
        const ratingText = firstText(card, [
          '.product-ratingsContainer',
          '[class*="product-ratingsContainer"]',
          '[class*="ratingsContainer"]',
        ]);
        const rating = parseRating(ratingText);
        const rawText = clean(card.textContent);
        products.push({
          productId,
          landingPageUrl: `${url.pathname}${url.search || ''}`.replace(/^\/+/, ''),
          productName: firstText(card, ['.product-product', '[class*="product-product"]']),
          brand: firstText(card, ['.product-brand', '[class*="product-brand"]']),
          price: firstText(card, [
            '.product-discountedPrice',
            '[class*="product-discountedPrice"]',
            '.product-price',
            '[class*="product-price"]',
          ]),
          mrp: firstText(card, ['.product-strike', '[class*="product-strike"]']),
          discountDisplayLabel: firstText(card, [
            '.product-discountPercentage',
            '[class*="product-discountPercentage"]',
          ]),
          rating: rating.rating,
          ratingCount: rating.ratingCount,
          searchImage: image,
          images: image ? [{ src: image }] : [],
          isPLA: /sponsored|advertisement|\bad\b/i.test(rawText),
          rawDomText: rawText,
        });
      }
      return {
        pageMarker,
        url: window.location.href,
        visibleCards: cards.length,
        products,
      };
    },
    { cardSelector: PRODUCT_CARD_SELECTOR }
  );
}

async function clickNextListingPage(page) {
  const beforeMarker = await readPageMarker(page).catch(() => '');
  const beforeFirstId = await firstVisibleProductId(page).catch(() => '');

  const clicked = await page.evaluate((selector) => {
    const next = document.querySelector(selector);
    if (!next) return false;
    const cls = String(next.className || '');
    const disabled =
      cls.toLowerCase().includes('disabled') ||
      next.getAttribute('aria-disabled') === 'true' ||
      next.getAttribute('disabled') != null;
    if (disabled) return false;
    next.scrollIntoView({ block: 'center', inline: 'center' });
    next.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    next.click();
    return true;
  }, NEXT_BUTTON_SELECTOR);

  if (!clicked) return false;

  await page
    .waitForFunction(
      ({ beforeMarker: oldMarker, beforeFirstId: oldFirstId }) => {
        const text = document.body?.innerText || '';
        const marker = (text.match(/Page\s+\d+\s+of\s+\d+/i) || [''])[0];
        const href = document.querySelector('.product-base a[href*="/buy"], .product-base a[href]')?.href || '';
        const firstId = (href.match(/\/(\d+)\/buy(?:[/?#]|$)/) || [])[1] || '';
        return (marker && marker !== oldMarker) || (firstId && firstId !== oldFirstId);
      },
      { timeout: 60_000 },
      { beforeMarker, beforeFirstId }
    )
    .catch(() => null);

  await waitForListingCards(page);
  await sleep(1000);
  return true;
}

async function collectListings({ jobId, category, maxPages, maxProducts, delayMs, browser = null, shouldAbort = () => false }) {
  const byProduct = new Map();
  let globalRank = 0;
  const pages = clampInt(maxPages ?? category.maxPages, category.maxPages || 10, 1, 10);
  const limit = clampInt(maxProducts ?? category.maxProducts, category.maxProducts || 500, 1, 500);
  const pageDelay = clampInt(delayMs ?? category.delayMs, category.delayMs || 1000, 1000, 10_000);
  let ownBrowser = false;
  let page = null;

  try {
    if (!browser) {
      browser = await launchBrowser();
      ownBrowser = true;
    }
    page = await browser.newPage();
    await prepareMyntraListingPage(page);

    await appendLog(jobId, 'info', `${category.label}: opening listing URL ${category.listingUrl}`);
    await page.goto(category.listingUrl, { waitUntil: 'domcontentloaded', timeout: 90_000 });
    if (await detectCaptcha(page).catch(() => false)) {
      throw new Error('Myntra CAPTCHA/human verification detected on listing page');
    }
    await waitForListingCards(page);

    for (let pageNo = 1; pageNo <= pages; pageNo += 1) {
      if (shouldAbort()) break;
      await appendLog(jobId, 'info', `${category.label}: scrolling page ${pageNo}/${pages}`);
      let payload = null;
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        await scrollListingPage(page);
        payload = await extractVisibleListingCards(page);
        if ((payload.products || []).length >= 50 || attempt === 3) break;
        await sleep(1000);
      }

      const rawProducts = payload?.products || [];
      const pageMarker = payload?.pageMarker || `page ${pageNo}`;
      const logLevel = rawProducts.length === 50 ? 'info' : rawProducts.length ? 'warn' : 'error';
      await appendLog(
        jobId,
        logLevel,
        `${category.label}: ${pageMarker || `page ${pageNo}`} found ${rawProducts.length} product card(s) from DOM`
      );
      if (!rawProducts.length) break;

      for (let i = 0; i < rawProducts.length; i += 1) {
        globalRank += 1;
        const listing = parseListingProduct(rawProducts[i], { pageNo, rank: globalRank });
        if (!listing) continue;
        listing.pageRank = i + 1;
        listing.categoryId = category.id;
        listing.categoryLabel = category.label;
        listing.delayMs = category.delayMs;
        listing.listingPageUrl = payload?.url || category.listingUrl;
        if (!byProduct.has(listing.productId)) byProduct.set(listing.productId, listing);
        if (byProduct.size >= limit) break;
      }

      if (byProduct.size >= limit || pageNo >= pages) break;
      await sleep(pageDelay);
      const moved = await clickNextListingPage(page);
      if (!moved) {
        await appendLog(jobId, 'warn', `${category.label}: Next page button unavailable after page ${pageNo}`);
        break;
      }
      await sleep(pageDelay);
    }
  } finally {
    if (page) await page.close().catch(() => null);
    if (ownBrowser) await closeBrowser(browser).catch(() => null);
  }

  return Array.from(byProduct.values()).slice(0, limit);
}

async function persistListingSnapshots({ jobId, categoryId, listings }) {
  for (const listing of listings) {
    await upsertListingSnapshot({
      jobId,
      categoryId,
      pageNo: listing.pageNo,
      rank: listing.rank,
      listing,
    });
  }
}

async function runMyntraScrape({
  jobId,
  categories = null,
  categoryIds = [],
  startUrl = null,
  maxPages = null,
  maxProducts = null,
  delayMs = null,
  scrapeDate = null,
  sendWeeklyReport = false,
  shouldAbort = () => false,
} = {}) {
  await myntraDb.ensureSchema();
  const date = scrapeDate || todayIst();
  const defaults = {
    maxPages: maxPages == null || maxPages === '' ? null : clampInt(maxPages, 10, 1, 10),
    maxProducts: maxProducts == null || maxProducts === '' ? null : clampInt(maxProducts, 500, 1, 500),
    delayMs: delayMs == null || delayMs === '' ? null : clampInt(delayMs, 1000, 1000, 60_000),
  };
  const resolvedCategories = await resolveCategories({
    categories,
    categoryIds,
    startUrl,
    ...defaults,
  });
  const selectedIds = resolvedCategories.map((c) => c.id);
  const firstUrl = resolvedCategories[0]?.listingUrl || startUrl || DEFAULT_START_URL;
  const mode = resolvedCategories.length === 1 && resolvedCategories[0].id === 'manual' ? 'manual' : 'category';

  await myntraDb.query(
    `UPDATE myntra_scrape_jobs
     SET status = 'running',
         started_at = now(),
         start_url = $2,
         category_id = $3,
         category_ids = $4::jsonb,
         mode = $5,
         max_pages = $6,
         max_products = $7,
         delay_ms = $8
     WHERE id = $1`,
    [
      jobId,
      firstUrl,
      selectedIds.length === 1 ? selectedIds[0] : null,
      JSON.stringify(selectedIds),
      mode,
      Math.max(...resolvedCategories.map((c) => c.maxPages)),
      Math.max(...resolvedCategories.map((c) => c.maxProducts)),
      Math.max(...resolvedCategories.map((c) => c.delayMs)),
    ]
  );
  await appendLog(
    jobId,
    'info',
    `Myntra scrape started: ${resolvedCategories.length} categor${resolvedCategories.length === 1 ? 'y' : 'ies'} (${selectedIds.join(', ')})`
  );

  let listings = [];
  let processed = 0;
  let ok = 0;
  let fail = 0;
  const pdpCache = new Map();
  let listingBrowser = null;

  try {
    listingBrowser = await launchBrowser();
    for (const category of resolvedCategories) {
      if (shouldAbort()) break;
      const categoryListings = await collectListings({
        jobId,
        category,
        maxPages: category.maxPages,
        maxProducts: category.maxProducts,
        delayMs: category.delayMs,
        browser: listingBrowser,
        shouldAbort,
      });
      await persistListingSnapshots({
        jobId,
        categoryId: category.id,
        listings: categoryListings,
      });
      listings.push(...categoryListings);
      await appendLog(
        jobId,
        'info',
        `${category.label}: collected ${categoryListings.length} unique product(s)`
      );
    }
    await closeBrowser(listingBrowser);
    listingBrowser = null;

    await myntraDb.query(`UPDATE myntra_scrape_jobs SET total = $1 WHERE id = $2`, [
      listings.length,
      jobId,
    ]);
    await appendLog(jobId, 'info', `Collected ${listings.length} category/product row(s) from listing pages`);

    for (const listing of listings) {
      if (shouldAbort()) {
        await appendLog(jobId, 'warn', 'Myntra scrape stopped by user request.');
        break;
      }
      processed += 1;
      try {
        const productUrl = listing.productUrl || absoluteMyntraUrl(listing.landingPageUrl);
        if (!productUrl) throw new Error('Product URL missing from listing');
        await appendLog(
          jobId,
          'info',
          `#${processed}/${listings.length} ${listing.categoryLabel || listing.categoryId}: opening product ${listing.productCode} ${listing.brand || ''}`.trim()
        );

        let pdpData = pdpCache.get(listing.productId);
        if (!pdpData) {
          const html = await fetchHtml(productUrl);
          const myx = extractMyx(html);
          if (!myx.pdpData) throw new Error('Myntra PDP data not found');
          pdpData = myx.pdpData;
          pdpCache.set(listing.productId, pdpData);
        }

        const detail = parsePdpData(pdpData, listing);
        await upsertProduct(detail, listing, {
          jobId,
          scrapeDate: date,
          categoryId: listing.categoryId || 'manual',
        });
        ok += 1;
        await appendLog(
          jobId,
          'info',
          `Saved ${detail.productCode} · ${detail.brand || ''} · Rs ${detail.price ?? 'n/a'}`
        );
      } catch (err) {
        fail += 1;
        await markProductError(listing.productId, listing, err.message);
        await appendLog(jobId, 'error', `${listing.productCode} failed: ${err.message}`);
      }

      await myntraDb.query(
        `UPDATE myntra_scrape_jobs
         SET processed = $1, ok_count = $2, fail_count = $3
         WHERE id = $4`,
        [processed, ok, fail, jobId]
      );
      await sleep(clampInt(listing.delayMs, 1000, 1000, 60_000));
    }

    let analysisPayload = {};
    try {
      const { buildMyntraAnalysis, maybeSendMyntraWeeklyReport } = require('./analysis');
      analysisPayload = await buildMyntraAnalysis({ reportDate: date });
      await myntraDb.query(
        `UPDATE myntra_scrape_jobs SET analysis_payload = $1::jsonb WHERE id = $2`,
        [JSON.stringify(analysisPayload.summary || {}), jobId]
      );
      if (sendWeeklyReport) {
        const reportResult = await maybeSendMyntraWeeklyReport({
          reportDate: date,
          jobId,
          force: false,
        });
        if (reportResult.sent) {
          await myntraDb.query(`UPDATE myntra_scrape_jobs SET report_sent_at = now() WHERE id = $1`, [jobId]);
          await appendLog(jobId, 'info', 'Weekly Myntra analysis email queued.');
        } else if (reportResult.reason) {
          await appendLog(jobId, 'info', `Weekly Myntra email skipped: ${reportResult.reason}`);
        }
      }
    } catch (err) {
      await appendLog(jobId, 'warn', `Analysis/report step skipped: ${err.message}`);
    }

    if (shouldAbort()) {
      await myntraDb.query(
        `UPDATE myntra_scrape_jobs
         SET status = 'cancelled', finished_at = now(), processed = $1, ok_count = $2, fail_count = $3
         WHERE id = $4`,
        [processed, ok, fail, jobId]
      );
      clearStaleChromeProfiles({ olderThanMs: 60 * 60 * 1000 });
      await appendLog(jobId, 'warn', `Myntra scrape cancelled: processed=${processed}`);
      return { ok, fail, processed, total: listings.length, categories: selectedIds, status: 'cancelled' };
    }

    await myntraDb.query(
      `UPDATE myntra_scrape_jobs
       SET status = 'completed', finished_at = now(), processed = $1, ok_count = $2, fail_count = $3
       WHERE id = $4`,
      [processed, ok, fail, jobId]
    );
    clearStaleChromeProfiles({ olderThanMs: 60 * 60 * 1000 });
    await appendLog(jobId, 'info', `Myntra scrape completed: ok=${ok}, fail=${fail}, processed=${processed}`);
  } catch (err) {
    if (listingBrowser) {
      await closeBrowser(listingBrowser).catch(() => null);
      listingBrowser = null;
    }
    await myntraDb.query(
      `UPDATE myntra_scrape_jobs
       SET status = 'failed', error_message = $1, finished_at = now(),
           processed = $2, ok_count = $3, fail_count = $4
       WHERE id = $5`,
      [String(err.message).slice(0, 1000), processed, ok, fail, jobId]
    );
    await appendLog(jobId, 'error', `Myntra job failed: ${err.message}`);
    throw err;
  }

  return { ok, fail, processed, total: listings.length, categories: selectedIds };
}

module.exports = {
  DEFAULT_START_URL,
  pageUrl,
  fetchHtml,
  resolveCategories,
  collectListings,
  runMyntraScrape,
};
