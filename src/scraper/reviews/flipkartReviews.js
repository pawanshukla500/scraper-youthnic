'use strict';

/**
 * Flipkart product-reviews scraper.
 *
 * Verified live on 18 Sep 2026 (stealth Chromium, en-IN, no login):
 *
 * 1) URL SHAPE. The pid-only shortcut the old scraper used 404s:
 *      /product-reviews/pid=<FSN>?... → "Unfortunately the page you are
 *      looking for has been moved or deleted" (HTTP 404).
 *    The canonical shape needs slug + itmid:
 *      /<slug>/product-reviews/<itmid>?pid=<FSN>&marketplace=FLIPKART&page=<n>
 *    ...BUT Flipkart serves purely by the `pid` query param (verified: a
 *    garbage slug + garbage itmid with the real pid returns the correct
 *    product's reviews, HTTP 200). Search?q=<FSN> does NOT surface the pid
 *    reliably, so no search round-trip is needed. We use fixed placeholder
 *    segments and the real pid:
 *      https://www.flipkart.com/x/p/itm00000000000000?pid=<FSN>
 *        → real product page (title, brand, existence check)
 *      https://www.flipkart.com/x/product-reviews/itm00000000000000?pid=<FSN>&marketplace=FLIPKART&page=<n>
 *        → ratings header + review cards. Pagination verified (page 2
 *        returns different cards).
 *
 * 2) MARKUP (current build; old EKFha-/_27M-vq/ZmyHeo classes are GONE).
 *    Header: "3,650 ratings and 264 reviews" (also "X ratings & Y reviews").
 *    Histogram rows: bare text "1★209" (no spaces).
 *    Cards: footer-up grouping — innermost element containing
 *      "Verified Purchase ·", walked up to the ancestor holding a rating
 *      head + "Review for:". Ordered TEXT-NODE leaves (class-agnostic):
 *        ["5.0","•","Just wow!","Review for: Color ... 128 GB",
 *         "Very good phone","Mohd Shabbu",", Nawabganj Bareilly District",
 *         "Helpful for","107","51","Verified Purchase","· 7 months ago"]
 *      → rating 5, title "Just wow!", body, author, location, helpful=107
 *      (the "51" is the likes chip), verified, relative date.
 */

const logger = require('../../utils/logger');
const { parseVariant } = require('../../utils/variantParser');

const PLACEHOLDER_PRODUCT = 'https://www.flipkart.com/x/p/itm00000000000000';
const PLACEHOLDER_REVIEWS = 'https://www.flipkart.com/x/product-reviews/itm00000000000000';

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function buildReviewUrl(fsn, page = 1) {
  return `${PLACEHOLDER_REVIEWS}?pid=${encodeURIComponent(String(fsn).toUpperCase())}&marketplace=FLIPKART&sortOrder=MOST_RECENT&page=${page}`;
}

function buildProductUrl(fsn) {
  return `${PLACEHOLDER_PRODUCT}?pid=${encodeURIComponent(String(fsn).toUpperCase())}&marketplace=FLIPKART`;
}

function parseFlipkartRelativeDate(raw) {
  const text = String(raw || '').trim();
  if (!text) return { date: null, raw: '' };
  const now = new Date();
  const lower = text.toLowerCase();
  const num = (re) => {
    const m = lower.match(re);
    return m ? Number(m[1]) : 0;
  };
  const years = num(/(\d+)\s*year/);
  const months = num(/(\d+)\s*month/);
  const weeks = num(/(\d+)\s*week/);
  const days = num(/(\d+)\s*day/);
  const hours = num(/(\d+)\s*hour/);
  const mins = num(/(\d+)\s*(?:min|minute)/);
  if (years || months || weeks || days || hours || mins || /just now|\bnow\b|today|yesterday/i.test(lower)) {
    const ref = new Date(now.getTime());
    if (/yesterday/i.test(lower)) ref.setDate(ref.getDate() - 1);
    ref.setFullYear(ref.getFullYear() - years);
    ref.setMonth(ref.getMonth() - months);
    ref.setDate(ref.getDate() - weeks * 7 - days);
    if (!years && !months && !weeks && !days && (hours || mins)) ref.setDate(ref.getDate() - 1);
    return {
      date: `${ref.getFullYear()}-${String(ref.getMonth() + 1).padStart(2, '0')}-${String(ref.getDate()).padStart(2, '0')}`,
      raw: text,
    };
  }

  // Handle explicit dates e.g. "May, 2025" or "14 Sep, 2026"
  const monthNames = {
    january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
    july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
    jan: 1, feb: 2, mar: 3, apr: 4, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12
  };
  const mMonthYear = text.match(/^([A-Za-z]+),?\s*(\d{4})$/);
  if (mMonthYear && monthNames[mMonthYear[1].toLowerCase()]) {
    const m = monthNames[mMonthYear[1].toLowerCase()];
    const y = Number(mMonthYear[2]);
    return {
      date: `${y}-${String(m).padStart(2, '0')}-01`,
      raw: text,
    };
  }
  const mFullDate = text.match(/^(\d{1,2})\s+([A-Za-z]+),?\s*(\d{4})$/);
  if (mFullDate && monthNames[mFullDate[2].toLowerCase()]) {
    const d = Number(mFullDate[1]);
    const m = monthNames[mFullDate[2].toLowerCase()];
    const y = Number(mFullDate[3]);
    return {
      date: `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
      raw: text,
    };
  }

  return { date: null, raw: text };
}

function buildDedupeKey(fsn, review) {
  const author = String(review.author || '').trim().toLowerCase();
  const date = review.review_date || '';
  const body = String(review.review_body || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  return ['flipkart', String(fsn).toUpperCase(), author, date, body].join('|').toLowerCase();
}

function detectBlockedState({ title, bodyText, finalUrl, httpStatus }) {
  const t = String(title || '').toLowerCase();
  const b = String(bodyText || '').slice(0, 4000).toLowerCase();
  const u = String(finalUrl || '').toLowerCase();
  if (Number(httpStatus) === 404) return 'not_found';
  if (b.includes('has been moved or deleted') || b.includes('go to homepage')) return 'not_found';
  if (b.includes('something went wrong') && /e00\d/.test(b)) return 'not_found';
  if (t.includes("we couldn't find") || b.includes("we couldn't find the page")) return 'not_found';
  if (t.includes('access denied') || b.includes('access to this page has been denied')) return 'blocked';
  if (b.includes('please verify') || b.includes('unusual traffic') || b.includes('puzzle captcha') || b.includes('robot check')) {
    return 'blocked';
  }
  if (u.includes('/login') || b.includes('please login') || b.includes('sign in to continue')) return 'blocked';
  return null;
}

async function setupPage(page) {
  await page.setUserAgent(
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
  );
  await page.setExtraHTTPHeaders({ 'accept-language': 'en-IN,en;q=0.9' });
  await page.setViewport({ width: 1366, height: 900 });
}

async function settle(page) {
  await sleep(2200);
  try {
    await page.evaluate(async () => {
      for (let i = 0; i < 6; i += 1) { window.scrollBy(0, 650); await new Promise((r) => setTimeout(r, 200)); }
    });
  } catch (_) { /* non-fatal */ }
  await sleep(1200);
}

function cleanProductTitle(raw) {
  return String(raw || '')
    .replace(/\s+Online at Best Price On Flipkart\.com\s*$/i, '')
    .replace(/\s*\|\s*Price in India\s*\|\s*Flipkart\.com\s*$/i, '')
    .replace(/\s+Reviews:\s*Latest Review of.*$/i, '')
    .trim()
    .slice(0, 300) || null;
}

/** Load the placeholder product URL (pid-driven) for title/brand/existence. */
async function fetchProductHeader(page, fsn) {
  const code = String(fsn).toUpperCase();
  await setupPage(page);
  const resp = await page.goto(`${PLACEHOLDER_PRODUCT}?pid=${encodeURIComponent(code)}&marketplace=FLIPKART`, {
    waitUntil: 'domcontentloaded', timeout: 60_000,
  });
  const httpStatus = resp ? resp.status() : 0;
  await settle(page);
  const data = await page.evaluate(() => {
    const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
    const bodyText = document.body ? document.body.innerText : '';
    // Brand: specifications table "Brand" row wins ...
    let brand = null;
    const brandTd = Array.from(document.querySelectorAll('td')).find(
      (el) => norm(el.textContent) === 'Brand' && el.nextElementSibling && el.nextElementSibling.tagName === 'TD'
    );
    if (brandTd) brand = norm(brandTd.nextElementSibling.textContent).slice(0, 80) || null;
    // ... else the breadcrumb trail ("Home / Mobiles / OPPO Mobiles / ...").
    // Scoped to the breadcrumb container so promo/carousel links ("X Store")
    // can't leak in as a fake brand.
    if (!brand) {
      const trail = document.querySelector('[aria-label*="readcrumb" i], .breadcrumb, [class*="breadcrumb" i]');
      const scope = trail || document;
      const crumbs = Array.from(scope.querySelectorAll('a'))
        .map((a) => norm(a.textContent))
        .filter((t) => t && t.length < 60);
      for (let i = crumbs.length - 1; i >= 0; i -= 1) {
        const m = crumbs[i].match(/^(.+?)\s+(Mobiles|Fashion|Electronics|Appliances|Grocery|Toys|Footwear|Watches|Jewellery|Furniture|Decor|Stationery|Automotive|Health|Beauty|Sports|Books|Music|Movies|Gaming|Cameras|Audio|Laptops|Tablets|Wearables|Accessories|Store)$/i);
        if (m) { brand = m[1].trim().slice(0, 80); break; }
      }
    }
    return {
      finalUrl: location.href,
      title: document.title || '',
      bodyTextSample: bodyText.slice(0, 4000),
      brand,
    };
  });
  return { ...data, httpStatus };
}

async function extractReviewsAndHistogram(page, fsn, opts) {
  const code = String(fsn || '').toUpperCase();
  const maxPages = Math.max(1, Math.min(50, Number((opts && opts.maxPages) || 10)));
  const cutoffMs = Date.now() - Number((opts && opts.lookbackDays) || 20) * 24 * 60 * 60 * 1000;

  let productTitle = null;
  let productBrand = null;
  const histogram = { star_5: 0, star_4: 0, star_3: 0, star_2: 0, star_1: 0 };
  let totalRatings = null; let totalReviews = null; let avgRating = null;
  let blocked = false; let blockedReason = null; let notFound = false;
  const reviews = [];
  const seenKeys = new Set();

  const finishBlocked = (reason) => ({
    product: { title: productTitle, total_ratings: totalRatings, total_reviews: totalReviews, average_rating: avgRating, ...histogram },
    reviews: [], blocked: true, blockedReason: reason, notFound: false, stopReason: 'blocked',
  });
  const finishNotFound = () => ({
    product: { title: productTitle, total_ratings: null, total_reviews: null, average_rating: null, ...histogram },
    reviews: [], blocked: false, blockedReason: null, notFound: true, stopReason: 'not_found',
  });

  // 1) Product header (also the existence check).
  try {
    const head = await fetchProductHeader(page, code);
    const wall = detectBlockedState({
      title: head.title, bodyText: head.bodyTextSample, finalUrl: head.finalUrl, httpStatus: head.httpStatus,
    });
    if (wall === 'blocked' || (head.httpStatus >= 400 && head.httpStatus !== 404)) {
      return finishBlocked(wall === 'blocked' ? 'captcha_or_signin_wall' : `http_${head.httpStatus}`);
    }
    if (wall === 'not_found') return finishNotFound();
    productTitle = cleanProductTitle(head.title);
    productBrand = head.brand || null;
    // Guard: a brand that doesn't appear in the product title is almost
    // certainly a promo/carousel leak (seen live: "LG LATEST" on an OPPO
    // page) — drop it rather than storing a wrong brand.
    if (productBrand && productTitle &&
        !productTitle.toLowerCase().includes(productBrand.toLowerCase())) {
      productBrand = null;
    }
    // A placeholder title with no real product behind it ("X ...") means bogus FSN.
    if (!productTitle || /^x\b/i.test(productTitle)) return finishNotFound();
  } catch (err) {
    logger.warn({ fsn: code, err: err.message }, 'Flipkart product header failed');
    return {
      product: { title: null, total_ratings: null, total_reviews: null, average_rating: null, ...histogram },
      reviews, blocked: false, blockedReason: null, notFound: false,
      stopReason: 'resolve_failed', error: String(err.message).slice(0, 300),
    };
  }

  // 2) Page through pid-driven reviews URLs.
  for (let pageNum = 1; pageNum <= maxPages; pageNum += 1) {
    const url = buildReviewUrl(code, pageNum);
    let httpStatus = 0;
    try {
      await setupPage(page);
      const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
      httpStatus = resp ? resp.status() : 0;
      await settle(page);
      if (httpStatus >= 400 && httpStatus !== 404) {
        blocked = true;
        blockedReason = 'http_' + httpStatus;
        break;
      }
    } catch (err) {
      logger.warn({ fsn: code, pageNum, err: err.message }, 'Flipkart reviews page navigation failed');
      break;
    }

    const pageData = await page.evaluate(() => {
      const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
      const bodyText = document.body ? document.body.innerText : '';

      let totalR = null; let totalRv = null;
      const agg = bodyText.match(/([\d,]+)\s*ratings?\s*(?:and|&)\s*([\d,]+)\s*reviews?/i);
      if (agg) {
        totalR = Number(agg[1].replace(/,/g, ''));
        totalRv = Number(agg[2].replace(/,/g, ''));
      }

      const hist = { 5: null, 4: null, 3: null, 2: null, 1: null };
      const seen = new Set();
      document.querySelectorAll('div, li, span').forEach((el) => {
        const t = norm(el.textContent);
        if (t.length > 24) return;
        const m = t.match(/^([1-5])\s*★\s*([\d,]+)$/);
        if (!m || seen.has(m[1])) return;
        seen.add(m[1]);
        hist[Number(m[1])] = { count: Number(m[2].replace(/,/g, '')) };
      });

      // Cards via footer-up grouping with ordered text-node leaves.
      const isFooter = (el) => /Verified Purchase\s*·/.test(norm(el.textContent)) &&
        !Array.from(el.querySelectorAll('div,span')).some((k) => k !== el && /Verified Purchase\s*·/.test(norm(k.textContent)));
      const footers = Array.from(document.querySelectorAll('div,span')).filter(isFooter);
      const cards = [];
      const seenRoots = new Set();
      for (const f of footers) {
        let root = f;
        let depth = 0;
        while (root.parentElement && depth < 10) {
          root = root.parentElement;
          const t = norm(root.textContent);
          if (/\d(?:\.\d)?\s*•/.test(t) && /Review for:|Helpful for/.test(t)) break;
          depth += 1;
        }
        if (seenRoots.has(root)) continue;
        seenRoots.add(root);
        const leaves = [];
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        let n;
        while ((n = walker.nextNode())) {
          const t = norm(n.nodeValue);
          if (t) leaves.push(t.slice(0, 2000));
          if (leaves.length > 40) break;
        }

        // Extract customer review photos from within this review card
        const images = [];
        const seenImg = new Set();
        root.querySelectorAll('img').forEach((img) => {
          let src = img.getAttribute('src') || img.getAttribute('data-src') || '';
          if (!src || src.startsWith('data:')) return;
          const cls = String(img.className || '').toLowerCase();
          const alt = String(img.getAttribute('alt') || '').toLowerCase();
          if (/star|like|dislike|thumb|badge|verify|verified|avatar|profile|logo|arrow/i.test(src + ' ' + cls + ' ' + alt)) return;
          if (src.includes('blobio') || src.includes('rukminim') || src.includes('/image/') || /review/i.test(src)) {
            // Upgrade rukminim thumbnail size to high-resolution (800x800)
            src = src.replace(/\/\d{2,4}\/\d{2,4}\//, '/800/800/');
            if (!seenImg.has(src)) {
              seenImg.add(src);
              images.push(src);
            }
          }
        });

        if (leaves.length >= 4) {
          cards.push({ leaves: leaves.slice(0, 24), images: images.slice(0, 8) });
        }
      }

      return {
        finalUrl: location.href,
        title: document.title || '',
        bodyTextSample: bodyText.slice(0, 4000),
        totalR, totalRv, hist, cards,
      };
    });

    const wall = detectBlockedState({
      title: pageData.title, bodyText: pageData.bodyTextSample, finalUrl: pageData.finalUrl, httpStatus,
    });
    if (wall === 'blocked') {
      blocked = true;
      blockedReason = 'captcha_or_signin_wall';
      break;
    }
    if (wall === 'not_found') {
      if (pageNum === 1) notFound = true;
      break;
    }

    if (pageNum === 1) {
      for (let s = 1; s <= 5; s += 1) {
        histogram[`star_${s}`] = (pageData.hist[s] && pageData.hist[s].count) || 0;
      }
      totalRatings = pageData.totalR;
      totalReviews = pageData.totalRv;
      if (totalRatings) {
        let sum = 0; let n = 0;
        for (let s = 1; s <= 5; s += 1) {
          sum += s * (histogram[`star_${s}`] || 0);
          n += histogram[`star_${s}`] || 0;
        }
        if (n > 0) avgRating = Math.round((sum / n) * 100) / 100;
      }
    }

    const cards = Array.isArray(pageData.cards) ? pageData.cards : [];
    if (!cards.length) {
      logger.info({ fsn: code, pageNum }, 'Flipkart reviews page had no cards — stopping');
      break;
    }

    let oldestMs = null;
    let added = 0;
    for (const card of cards) {
      const leaves = Array.isArray(card) ? card : (card && card.leaves);
      const cardImages = (card && Array.isArray(card.images)) ? card.images : [];
      const parsed = parseFlipkartLeaves(leaves);
      if (!parsed) continue;
      const rel = parseFlipkartRelativeDate(parsed.dateRaw);
      const row = {
        marketplace: 'flipkart',
        identifier: code,
        rating: parsed.rating,
        review_title: parsed.title,
        review_body: parsed.body,
        author: parsed.author,
        author_location: parsed.location,
        verified_purchase: true,
        helpful_count: parsed.helpful,
        external_review_id: null,
        review_date: rel.date,
        review_date_raw: rel.raw || parsed.dateRaw,
        review_url: buildProductUrl(code),
        images: cardImages,
        size: parsed.size || null,
        color: parsed.color || null,
        variant: parsed.variant || null,
      };
      row.dedupe_key = buildDedupeKey(code, row);
      if (seenKeys.has(row.dedupe_key)) continue;
      seenKeys.add(row.dedupe_key);
      const ts = rel.date ? Date.parse(rel.date) : null;
      if (ts != null && !Number.isNaN(ts) && (oldestMs == null || ts < oldestMs)) oldestMs = ts;
      reviews.push(row);
      added += 1;
    }
    logger.info(
      {
        fsn: code, pageNum, added, totalCollected: reviews.length,
        oldestDate: oldestMs ? new Date(oldestMs).toISOString().slice(0, 10) : null,
      },
      'Flipkart reviews page parsed'
    );
    if (oldestMs != null && oldestMs < cutoffMs && reviews.length >= 8) break;
    await sleep(1000 + Math.floor(Math.random() * 700));
  }

  if (blocked) return finishBlocked(blockedReason || 'captcha_or_signin_wall');
  if (notFound) return finishNotFound();
  const empty = reviews.length === 0 && totalRatings == null;
  return {
    product: {
      title: productTitle,
      brand: productBrand,
      total_ratings: totalRatings,
      total_reviews: totalReviews,
      average_rating: avgRating,
      ...histogram,
    },
    reviews,
    blocked: false,
    blockedReason: null,
    notFound: false,
    empty,
    stopReason: empty ? 'empty' : 'pages_exhausted',
  };
}

/**
 * Parse ordered text-node leaves of one card. Verified shape:
 *   ["5.0","•","Just wow!","Review for: Color ... 128 GB","Very good phone",
 *    "Mohd Shabbu",", Nawabganj Bareilly District","Helpful for","107","51",
 *    "Verified Purchase","· 7 months ago"]
 */
function parseFlipkartLeaves(leaves) {
  if (!Array.isArray(leaves) || leaves.length < 4) return null;
  const L = leaves.map((s) => String(s || '').trim()).filter((s) => s.length > 0);
  if (L.length < 4) return null;

  let headIdx = -1;
  for (let i = 0; i < L.length - 1; i += 1) {
    if (/^\d(?:\.\d)?$/.test(L[i]) && L[i + 1] === '•') { headIdx = i; break; }
  }
  if (headIdx < 0) {
    const m0 = L[0].match(/^(\d(?:\.\d)?)\s*•\s*(.+)$/);
    if (!m0) return null;
    return parseFromAnchors(Number(m0[1]), m0[2], L.slice(1));
  }
  const rating = Math.max(1, Math.min(5, Math.round(Number(L[headIdx]))));
  const title = (L[headIdx + 2] || '').slice(0, 250) || null;
  return parseFromAnchors(rating, title, L.slice(headIdx + 3));
}

function parseFromAnchors(rating, title, rest) {
  if (!rating || Number.isNaN(rating)) return null;
  let variant = null;
  let cursor = 0;
  const vIdx = rest.findIndex((t) => /^Review for:/i.test(t));
  if (vIdx >= 0) {
    variant = rest[vIdx].replace(/^Review for:\s*/i, '').trim().slice(0, 250);
    rest = rest.filter((_, idx) => idx !== vIdx);
  }

  let size = null;
  let color = null;
  let cleanVariant = null;
  if (variant) {
    const pv = parseVariant(variant);
    size = pv.size;
    color = pv.color;
    cleanVariant = pv.variant || variant;
  }

  // Location leaf starts with a comma (", Nawabganj ...").
  let locIdx = -1;
  for (let i = cursor; i < rest.length; i += 1) {
    if (/^,/.test(rest[i])) { locIdx = i; break; }
  }
  let author = null; let location = null; let bodyParts = [];
  if (locIdx > 0) {
    location = rest[locIdx].replace(/^,\s*/, '').trim().slice(0, 120) || null;
    author = (rest[locIdx - 1] || '').trim().slice(0, 120) || null;
    bodyParts = rest.slice(cursor, locIdx - 1);
  } else {
    bodyParts = rest.slice(cursor, Math.max(cursor, rest.length - 3));
  }
  // Drop footer fragments from the body window.
  bodyParts = bodyParts.filter((t) => !/^(Helpful for|Verified Purchase|·)/i.test(t) && !/^\d[\d,]*$/.test(t));
  const bodyText = bodyParts.join(' ').trim().slice(0, 4000) || null;

  let helpful = 0;
  const helpIdx = rest.findIndex((t) => /^Helpful for$/i.test(t));
  if (helpIdx >= 0 && /^[\d,]+$/.test(rest[helpIdx + 1] || '')) {
    helpful = Number((rest[helpIdx + 1] || '').replace(/,/g, '')) || 0;
  } else {
    const hm = rest.join(' ').match(/Helpful for\s*([\d,]+)/i);
    if (hm) helpful = Number(hm[1].replace(/,/g, '')) || 0;
  }

  let dateRaw = '';
  const vpIdx = rest.findIndex((t) => /^Verified Purchase$/i.test(t));
  if (vpIdx >= 0 && rest[vpIdx + 1]) dateRaw = rest[vpIdx + 1].replace(/^·\s*/, '').trim();
  if (!dateRaw) {
    const dm = rest.join(' ').match(/(\d+\s*(?:year|month|week|day|hour|min)[s]?\s*ago|today|yesterday)/i);
    if (dm) dateRaw = dm[1].trim();
  }

  if (!author && !bodyText) return null;
  return { rating, title, body: bodyText, author, location, helpful, dateRaw, size, color, variant: cleanVariant };
}

module.exports = {
  buildReviewUrl,
  buildProductUrl,
  parseFlipkartRelativeDate,
  buildDedupeKey,
  extractReviewsAndHistogram,
  detectBlockedState,
  fetchProductHeader,
  parseFlipkartLeaves,
};
