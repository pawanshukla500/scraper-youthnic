'use strict';

/**
 * Amazon.in product-reviews scraper.
 *
 * Verified live on 18 Sep 2026 (stealth Chromium, en-IN):
 *   - ALL dedicated review endpoints are auth-walled, even with stealth:
 *       /portal/customer-reviews/<ASIN>?..., /gp/customer-reviews/<ASIN>...,
 *       /product-reviews/<ASIN>...  → 302/200 to /ap/signin ("Sign in"),
 *       0 review nodes. Paginating "all reviews" is therefore impossible
 *       from a server IP without a logged-in session.
 *   - The product page itself is REACHABLE and embeds real review data:
 *       https://www.amazon.in/dp/<ASIN>
 *     It exposes (all verified against B0F948JZ5D):
 *       title .......... #productTitle
 *       brand .......... #bylineInfo ("Visit the <Brand> Store")
 *       avg ............ [data-hook="rating-out-of-text"]  ("3.8 out of 5")
 *       totals ......... [data-hook="total-review-count"]  ("125 global ratings")
 *                        #acrCustomerReviewText             ("(125)")
 *       histogram ...... #histogramTable li — link aria-label
 *                        "47 percent of reviews have 5 stars", text "5 star47%"
 *       review cards ... div[data-hook="review"] (8 embedded top reviews)
 *         rating ... [data-hook="review-star-rating"] (.a-icon-alt "5 out of 5 stars",
 *                      class a-star-5)
 *         title .... [data-hook="reviewTitle"]  (DP page, capital T!)
 *                    [data-hook="review-title"]  (dedicated reviews page)
 *         body ..... [data-hook="reviewText"]   (DP page)
 *                    [data-hook="review-body"]   (dedicated reviews page)
 *         date ..... [data-hook="review-date"]  ("Reviewed in India on 12 June 2026")
 *         author ... .a-profile-name
 *         verified . [data-hook="avp-badge"] / "Verified Purchase"
 *         helpful .. [data-hook="helpful-vote-statement"]
 *                      ("2 people found this helpful" / "One person ...")
 *         ext id ... the card's own id attribute (e.g. id="R338933O6XN24O")
 *                      or the title permalink href.
 *
 * Strategy: scrape /dp/<ASIN> only (maxPages is accepted but pagination is
 * not possible while the reviews endpoints wall us — stopReason reflects
 * that as `dp_top_reviews_only`). If /dp/ itself serves the signin/captcha
 * wall, report blocked instead of silently storing zeros.
 */

const logger = require('../../utils/logger');
const { parseVariant } = require('../../utils/variantParser');

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function buildReviewUrl(asin) {
  return 'https://www.amazon.in/dp/' + encodeURIComponent(String(asin).toUpperCase());
}

function buildProductUrl(asin) {
  return 'https://www.amazon.in/dp/' + encodeURIComponent(String(asin).toUpperCase());
}

function parseAmazonReviewDate(raw) {
  const text = String(raw || '').trim();
  if (!text) return { date: null, country: null, raw: '' };
  const months = {
    january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
    july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
    jan: 1, feb: 2, mar: 3, apr: 4, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
  };
  let country = null;
  let body = text;
  const m1 = text.match(/^Reviewed\s+in\s+(?:the\s+)?([A-Za-z][\w .'-]+?)\s+on\s+(.+)$/i);
  if (m1) { country = m1[1].trim(); body = m1[2].trim(); }
  const m = body.match(/^(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})$/) ||
    body.match(/^([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})$/);
  let day = null; let month = null; let year = null;
  if (m) {
    if (/^\d+$/.test(m[1])) { day = Number(m[1]); month = months[m[2].toLowerCase()]; year = Number(m[3]); }
    else { month = months[m[1].toLowerCase()]; day = Number(m[2]); year = Number(m[3]); }
  }
  if (!day || !month || !year) return { date: null, country, raw: text };
  return { date: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`, country, raw: text };
}

function buildDedupeKey(asin, review) {
  const author = String(review.author || '').trim().toLowerCase();
  const date = review.review_date || '';
  const body = String(review.review_body || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  return ['amazon', String(asin).toUpperCase(), author, date, body].join('|').toLowerCase();
}

async function safeEvaluate(page, fn, ...args) {
  let lastErr;
  for (let i = 0; i < 3; i += 1) {
    try {
      return await page.evaluate(fn, ...args);
    } catch (err) {
      lastErr = err;
      if (i === 2 || !/detached/i.test(err.message)) throw err;
      await sleep(1000);
    }
  }
  throw lastErr;
}

function detectBlockedState({ title, bodyText, finalUrl }) {
  const t = String(title || '').toLowerCase();
  const b = String(bodyText || '').slice(0, 4000).toLowerCase();
  const u = String(finalUrl || '').toLowerCase();
  if (
    t.includes('page not found') || t.includes('sorry! something went wrong') ||
    t.includes('page not available') || t.includes("looking for a page?") ||
    b.includes("we couldn't find that page") || b.includes('this page could not be found')
  ) {
    return 'not_found';
  }
  if (
    t.includes('robot check') || b.includes('enter the characters you see below') ||
    b.includes('sorry, we just need to make sure you') || b.includes('type the characters') ||
    u.includes('/errors/validaterecaptcha') || u.includes('validatecaptcha')
  ) {
    if (b.includes('click the button below to continue')) {
      return null;
    }
    return 'blocked';
  }
  if (
    t === 'sign in' || t.includes('sign in to amazon') || t.includes('amazon sign in') ||
    u.includes('/ap/signin') ||
    b.includes('sign in or create account') || b.includes('enter your mobile number or email') ||
    b.includes('sign in for the best experience')
  ) {
    return 'blocked';
  }
  if (b.includes('unusual traffic from your computer')) {
    return 'blocked';
  }
  return null;
}

async function handleAmazonInterstitial(page, asin) {
  try {
    const isInterstitial = await safeEvaluate(page, () => {
      const b = (document.body ? document.body.innerText : '').toLowerCase();
      const t = (document.title || '').toLowerCase();
      const hasBtn = !!document.querySelector('button[type="submit"], input[type="submit"], .a-button-input, .a-button-text');
      return hasBtn && (b.includes('click the button below to continue') || b.includes('continue shopping') || t.includes('continue shopping'));
    });
    if (!isInterstitial) return false;

    logger.info({ asin }, 'Amazon Continue Shopping interstitial encountered, executing automated bypass...');
    const dpPath = '/dp/' + String(asin).toUpperCase();
    await safeEvaluate(page, (target) => {
      const rInput = document.querySelector('input[name="amzn-r"]');
      if (rInput) rInput.value = target;
    }, dpPath);

    const btn = await page.$('button[type="submit"], input[type="submit"], .a-button-input, .a-button-text');
    if (btn) {
      await Promise.all([
        page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 25_000 }).catch(() => {}),
        btn.click(),
      ]);
      logger.info({ asin, postSubmitUrl: page.url() }, 'Interstitial submitted. Navigating to product DP page with valid session...');
      await page.goto(buildReviewUrl(asin), {
        waitUntil: 'domcontentloaded',
        timeout: 45_000,
      }).catch(() => {});
      await sleep(2500);
      return true;
    }
  } catch (err) {
    logger.warn({ asin, err: err.message }, 'Failed during Amazon interstitial bypass attempt');
  }
  return false;
}

async function fetchPopoverWidget(page, asin) {
  const widgetUrl = '/gp/customer-reviews/widgets/average-customer-review/popover/ref=dpx_acr_pop_?contextId=dpx&asin=' + String(asin).toUpperCase();
  try {
    return await safeEvaluate(page, async (u) => {
      const res = await fetch(u);
      if (!res.ok) return null;
      const text = await res.text();
      const doc = new DOMParser().parseFromString(text, 'text/html');
      const norm = (el) => ((el && (el.innerText || el.textContent)) || '').replace(/\s+/g, ' ').trim();

      const ratingEl = doc.querySelector('[data-hook="rating-out-of-text"], #acr-popover-title span');
      const ratingText = ratingEl ? norm(ratingEl) : '';
      let widgetAvg = null;
      const rm = ratingText.match(/([\d.]+)\s*out of\s*5/i);
      if (rm) widgetAvg = Number(rm[1]);

      const countEl = doc.querySelector('[data-hook="total-review-count"]');
      let widgetCount = null;
      if (countEl) {
        const cm = norm(countEl).match(/([\d,]+)/);
        if (cm) widgetCount = Number(cm[1].replace(/,/g, ''));
      }

      const histPct = { 5: null, 4: null, 3: null, 2: null, 1: null };

      // Strategy 1: modern flex histogram with aria-label ("48% of reviews have 5 stars")
      doc.querySelectorAll('ul.histogram > li a.histogram-row-container, a.histogram-row-container, a[aria-label]').forEach((a) => {
        const label = a.getAttribute('aria-label') || '';
        const lm = label.match(/([\d.]+)\s*(?:%|percent)\s*of reviews have\s*(\d)\s*stars?/i) ||
                   label.match(/(\d)\s*stars?\s*have\s*([\d.]+)\s*(?:%|percent)/i);
        if (lm) {
          const star = Number(lm[2]);
          const pct = Number(lm[1]);
          if (star >= 1 && star <= 5 && histPct[star] == null) histPct[star] = pct;
        }
      });

      // Strategy 2: data-reviews-state-param star mapping + trailing percentage
      if (Object.values(histPct).some((v) => v == null)) {
        const starMap = { five_star: 5, four_star: 4, three_star: 3, two_star: 2, one_star: 1 };
        doc.querySelectorAll('ul.histogram > li').forEach((li) => {
          const a = li.querySelector('a[data-reviews-state-param]');
          let star = null;
          if (a) {
            try {
              const parsed = JSON.parse(a.getAttribute('data-reviews-state-param'));
              star = starMap[parsed.filterByStar];
            } catch (_) {}
          }
          const allText = norm(li);
          const pm = allText.match(/(\d{1,3})%$/);
          if (star && pm && histPct[star] == null) {
            histPct[star] = Number(pm[1]);
          }
        });
      }

      // Strategy 3: parse standard histogram table if present
      if (Object.values(histPct).some((v) => v == null)) {
        doc.querySelectorAll('#histogramTable tr.a-histogram-row').forEach((row) => {
          const t = norm(row);
          for (let s = 1; s <= 5; s += 1) {
            const m = t.match(new RegExp('^' + s + '\\s*star.*?([\\d.]+)%'));
            if (m && histPct[s] == null) histPct[s] = Number(m[1]);
          }
        });
      }

      return { widgetAvg, widgetCount, histPct };
    }, widgetUrl);
  } catch (err) {
    logger.warn({ asin, err: err.message }, 'Failed to fetch Amazon popover widget');
    return null;
  }
}

async function gotoWithHeaders(page, url) {
  await page.setUserAgent(
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
  );
  await page.setExtraHTTPHeaders({
    'accept-language': 'en-IN,en-GB,en;q=0.9',
    'sec-ch-ua': '"Chromium";v="124", "Google Chrome";v="124", "Not-A.Brand";v="99"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Windows"',
    'upgrade-insecure-requests': '1',
  });
  await page.setViewport({ width: 1366, height: 900 });

  if (process.env.AMAZON_COOKIE) {
    try {
      const rawCookies = process.env.AMAZON_COOKIE.split(';');
      const cookies = rawCookies.map((c) => {
        const [k, ...v] = c.trim().split('=');
        return { name: k, value: v.join('='), domain: '.amazon.in', path: '/' };
      }).filter((c) => c.name && c.value);
      if (cookies.length) await page.setCookie(...cookies);
    } catch (_) {}
  }

  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      return await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    } catch (err) {
      lastErr = err;
      const isTransient = /ERR_CONNECTION_RESET|ERR_TIMED_OUT|ERR_NETWORK|ERR_PROXY|timeout/i.test(err.message);
      if (attempt < 3 && isTransient) {
        logger.warn({ url, attempt, err: err.message }, 'Transient navigation failure, retrying...');
        await sleep(1200 * attempt);
      } else {
        throw err;
      }
    }
  }
  throw lastErr;
}

async function extractReviewsAndHistogram(page, asin, opts) {
  const code = String(asin || '').toUpperCase();
  const lookbackDays = Number((opts && opts.lookbackDays) || 20);

  let title = null; let brand = null; let totalRatings = null; let totalReviews = null; let avgRating = null;
  const histogram = { star_5: 0, star_4: 0, star_3: 0, star_2: 0, star_1: 0 };
  const histPct = { 5: null, 4: null, 3: null, 2: null, 1: null };
  let blocked = false;
  let blockedReason = null;
  let notFound = false;
  const reviews = [];

  const url = buildReviewUrl(code);
  let pageData = null;
  try {
    const resp = await gotoWithHeaders(page, url);
    const httpStatus = resp ? resp.status() : 0;
    if (httpStatus === 404) {
      return {
        product: { title, brand, total_ratings: null, total_reviews: null, average_rating: null, ...histogram },
        reviews, blocked: false, blockedReason: null, notFound: true, stopReason: 'not_found',
      };
    }

    // Interstitial check & bypass ("Click the button below to continue shopping")
    await handleAmazonInterstitial(page, code);

    if (!page.url().includes('/dp/')) {
      logger.info({ asin: code, currentUrl: page.url() }, 'Re-navigating to Amazon DP page...');
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {});
      await sleep(2000);
    }

    try {
      await safeEvaluate(page, async () => {
        // First check if reviews already visible in DOM
        let cards = document.querySelectorAll('[data-hook="review"]').length;
        if (cards >= 5) return;

        // Progressive scroll down the page to trigger lazy-loaded review medley
        const totalHeight = Math.min(document.body.scrollHeight || 14000, 16000);
        for (let y = 1000; y < totalHeight; y += 1200) {
          window.scrollTo(0, y);
          await new Promise((r) => setTimeout(r, 220));
          cards = document.querySelectorAll('[data-hook="review"]').length;
          if (cards >= 5) break;
        }

        // If review medley is found, scroll it into view and settle
        const anchor = document.querySelector('#cm-cr-dp-review-list, #reviewsMedley, #histogramTable');
        if (anchor) {
          anchor.scrollIntoView();
          await new Promise((r) => setTimeout(r, 600));
        }
      });
    } catch (_) { /* non-fatal */ }
    await sleep(1500);

    if (httpStatus >= 400 && httpStatus !== 404) {
      blocked = true;
      blockedReason = 'http_' + httpStatus;
    }
  } catch (err) {
    logger.warn({ asin: code, err: err.message }, 'Amazon DP navigation failed');
    return {
      product: { title, brand, total_ratings: null, total_reviews: null, average_rating: null, ...histogram },
      reviews, blocked: false, blockedReason: null, notFound: false,
      stopReason: 'navigation_failed', error: String(err.message).slice(0, 300),
    };
  }

  if (!blocked) {
    pageData = await safeEvaluate(page, () => {
      const norm = (root) => ((root && root.textContent) || '').replace(/\s+/g, ' ').trim();
      const bodyText = document.body ? document.body.innerText : '';

      const titleEl = document.querySelector('#productTitle') ||
        document.querySelector('[data-hook="product-link"]');
      let productTitle = titleEl ? norm(titleEl) : '';
      if (!productTitle) {
        const h1 = document.querySelector('h1#title, h1');
        const h1Text = h1 ? norm(h1) : '';
        if (h1Text && !/sign\s*in|robot\s*check|sorry/i.test(h1Text)) {
          productTitle = h1Text;
        }
      }

      let brandName = null;
      const byline = document.querySelector('#bylineInfo');
      if (byline) {
        brandName = norm(byline)
          .replace(/^Visit the\s+/i, '')
          .replace(/\s+Store$/i, '')
          .replace(/^Brand\s*:\s*/i, '')
          .trim() || null;
      }
      if (!brandName) {
        const chip = document.querySelector('[data-hook="product-byline"]');
        if (chip) {
          const m = norm(chip).match(/^by\s+(.+)$/i);
          if (m) brandName = m[1].trim();
        }
      }

      let avg = null;
      const ratingHeader = document.querySelector('[data-hook="rating-out-of-text"]');
      if (ratingHeader) {
        const m = norm(ratingHeader).match(/([\d.]+)\s*out of\s*5/i);
        if (m) avg = Number(m[1]);
      }
      if (avg == null) {
        const popoverBase = document.querySelector('#acrPopover .a-color-base');
        if (popoverBase) {
          const m = norm(popoverBase).match(/([\d.]+)/);
          if (m) avg = Number(m[1]);
        }
      }
      if (avg == null) {
        const alt = document.querySelector('#averageCustomerReviews .a-icon-alt, #acrPopover .a-icon-alt');
        if (alt) {
          const m = norm(alt).match(/([\d.]+)\s*out of\s*5/i);
          if (m) avg = Number(m[1]);
        }
      }

      let totalR = null;
      const totalEl = document.querySelector('[data-hook="total-review-count"]');
      if (totalEl) {
        const m = norm(totalEl).match(/([\d,]+)/);
        if (m) totalR = Number(m[1].replace(/,/g, ''));
      }
      if (totalR == null) {
        const acr = document.querySelector('#acrCustomerReviewText');
        if (acr) {
          const m = norm(acr).match(/([\d,]+)/);
          if (m) totalR = Number(m[1].replace(/,/g, ''));
        }
      }

      const asinInput = document.querySelector('#ASIN, input[name="ASIN"]');
      const resolvedAsin = (asinInput && asinInput.value) ||
        (location.pathname.match(/\/dp\/([A-Z0-9]{10})/i) || [])[1] ||
        null;

      // DP histogram: support modern ul.histogram, #histogramTable, and data-csa widgets
      const extractedHist = { 5: null, 4: null, 3: null, 2: null, 1: null };
      const histRows = document.querySelectorAll(
        '#histogramTable li, ul.histogram > li, [data-csa-c-slot-id*="histogram"], ._cr-ratings-histogram_style_histogram__-J2UR li, #histogramTable tr'
      );
      histRows.forEach((el) => {
        const a = el.querySelector('a[aria-label]') || (el.tagName === 'A' ? el : null);
        const label = a ? (a.getAttribute('aria-label') || '') : (el.getAttribute('aria-label') || '');
        let star = null; let pct = null;
        let m = label.match(/([\d.]+)\s*(?:%|percent)\s*of reviews have\s*(\d)\s*stars?/i) ||
                label.match(/(\d)\s*stars?\s*have\s*([\d.]+)\s*(?:%|percent)/i);
        if (m) { pct = Number(m[1]); star = Number(m[2]); }
        if (star == null || pct == null) {
          const t = norm(el);
          m = t.match(/(\d)\s*star[^\d]*?([\d.]+)\s*%/i);
          if (m) { star = Number(m[1]); pct = Number(m[2]); }
        }
        if (star >= 1 && star <= 5 && pct != null && extractedHist[star] == null) {
          extractedHist[star] = pct;
        }
      });

      if (Object.values(extractedHist).some((v) => v == null)) {
        document.querySelectorAll('[data-hook="cr-filter-info"] a, .a-histogram-row').forEach((row) => {
          const m = norm(row).match(/(\d)\s*star[^\d]*?([\d.]+)\s*%/i);
          if (m) {
            const star = Number(m[1]);
            if (star >= 1 && star <= 5 && extractedHist[star] == null) extractedHist[star] = Number(m[2]);
          }
        });
      }

      const out = [];
      document.querySelectorAll('[data-hook="review"]').forEach((card) => {
        const cardText = norm(card);
        if (!cardText || cardText.length < 20) return;

        let rating = 0;
        const starEl = card.querySelector('[data-hook="review-star-rating"]');
        if (starEl) {
          const alt = starEl.querySelector('.a-icon-alt');
          const t = ((alt && alt.textContent) || starEl.getAttribute('title') || '') + ' ' + (starEl.getAttribute('class') || '');
          const m = t.match(/([\d.]+)\s*out of\s*5/i);
          if (m) rating = Math.round(Number(m[1]));
          if (!rating) {
            const cls = (starEl.getAttribute('class') || '').match(/a-star-(\d)(?:-(\d))?/);
            if (cls) rating = Number(cls[1]);
          }
        }
        if (!rating) {
          const m = cardText.match(/([\d.]+)\s*out of\s*5\s*stars?/i);
          if (m) rating = Math.round(Number(m[1]));
        }
        if (!rating) return;

        const titleNode = card.querySelector('[data-hook="reviewTitle"]') ||
          card.querySelector('[data-hook="review-title"]');
        let reviewTitle = titleNode ? norm(titleNode) : null;
        if (reviewTitle) {
          reviewTitle = reviewTitle
            .replace(/^[\d.]+\s*out of\s*5\s*stars?\s*/i, '')
            .replace(/^Verified Purchase\s*/i, '')
            .trim() || null;
        }
        const bodyNode = card.querySelector('[data-hook="reviewText"]') ||
          card.querySelector('[data-hook="review-body"]');
        let reviewBody = bodyNode ? norm(bodyNode) : '';
        if (reviewBody) {
          reviewBody = reviewBody
            .replace(/Brief content visible, double tap to read full content\.?\s*/i, '')
            .replace(/Full content visible, double tap to read brief content\.?\s*/i, '')
            .replace(/\s*Read more\s*Read less\s*$/i, '')
            .replace(/\s*Read more\s*$/i, '')
            .trim();
        }
        const dateEl = card.querySelector('[data-hook="review-date"]');
        const dateRaw = dateEl ? norm(dateEl) : '';
        const authorEl = card.querySelector('.a-profile-name');
        const author = authorEl ? norm(authorEl) : null;

        const verified = Boolean(card.querySelector('[data-hook="avp-badge"]')) ||
          /verified\s*purchase/i.test(cardText);

        let helpful = null;
        const helpfulEl = card.querySelector('[data-hook="helpful-vote-statement"]');
        if (helpfulEl) {
          const ht = norm(helpfulEl);
          const m = ht.match(/([\d,]+)/);
          if (m) helpful = Number(m[1].replace(/,/g, ''));
          else if (/one person/i.test(ht)) helpful = 1;
        }

        let externalId = null;
        const cardId = card.getAttribute('id') || '';
        const idm = cardId.match(/(R[A-Z0-9]{5,})/);
        if (idm) externalId = idm[1];
        if (!externalId) {
          const permalink = card.querySelector('a[data-hook="review-title"], a[data-hook="reviewTitle"]');
          if (permalink) {
            const hm = (permalink.getAttribute('href') || '').match(/(R[A-Z0-9]{5,})/);
            if (hm) externalId = hm[1];
          }
        }

        const images = [];
        card.querySelectorAll('img[data-hook="review-image-tile"], img.review-image-tile, .review-image-tile img').forEach((img) => {
          let src = img.getAttribute('src') || img.getAttribute('data-src') || '';
          if (src && !src.includes('grey-pixel') && !src.includes('avatar') && !src.includes('badge')) {
            const hiRes = src.replace(/\._[A-Z0-9_,]+_\./i, '.');
            if (!images.includes(hiRes)) images.push(hiRes);
          }
        });
        if (!images.length) {
          card.querySelectorAll('img').forEach((img) => {
            let src = img.getAttribute('src') || img.getAttribute('data-src') || '';
            if (src && src.includes('/images/I/') && !src.includes('avatar') && !src.includes('pixel') && !src.includes('badge')) {
              const hiRes = src.replace(/\._[A-Z0-9_,]+_\./i, '.');
              if (!images.includes(hiRes)) images.push(hiRes);
            }
          });
        }

        let formatRaw = null;
        const formatEl = card.querySelector(
          '[data-hook="format-strip"], [data-hook="format-strip-linkless"], [data-hook="review-format-strip"], .review-format-strip'
        );
        if (formatEl) {
          formatRaw = norm(formatEl);
        } else {
          const candidates = card.querySelectorAll('.a-size-mini.a-color-secondary, .a-color-secondary');
          for (const cand of candidates) {
            const ct = norm(cand);
            if (/(?:size|colo[u]?r|pattern|style)\s*:/i.test(ct) && !cand.querySelector('[data-hook="review-date"]')) {
              formatRaw = ct;
              break;
            }
          }
        }

        out.push({
          rating,
          review_title: reviewTitle,
          review_body: reviewBody || null,
          author,
          review_date_raw: dateRaw,
          verified_purchase: verified,
          helpful_count: helpful,
          external_review_id: externalId,
          images: images.slice(0, 8),
          format_raw: formatRaw,
        });
      });

      return {
        finalUrl: location.href,
        title: document.title || '',
        bodyTextSample: bodyText.slice(0, 4000),
        productTitle, brand: brandName, avg, totalR, histPct: extractedHist, reviews: out, resolvedAsin,
      };
    });

    const wall = detectBlockedState({
      title: pageData.title,
      bodyText: pageData.bodyTextSample,
      finalUrl: pageData.finalUrl,
    });
    if (wall === 'blocked') {
      // Re-verify if interstitial challenge appeared
      const bypassed = await handleAmazonInterstitial(page, code);
      if (!bypassed) {
        blocked = true;
        blockedReason = 'captcha_or_signin_wall';
      }
    } else if (wall === 'not_found') {
      notFound = true;
    }

    if (!blocked && !notFound) {
      title = pageData.productTitle || null;
      brand = pageData.brand || null;
      avgRating = pageData.avg;
      totalRatings = pageData.totalR;
      totalReviews = pageData.totalR;

      // Copy any histogram data parsed directly from DP
      if (pageData.histPct) {
        for (let s = 1; s <= 5; s += 1) {
          if (pageData.histPct[s] != null) histPct[s] = pageData.histPct[s];
        }
      }

      // Fetch Amazon average-customer-review popover widget to fill breakdown/avg/ratings
      let widget = await fetchPopoverWidget(page, code);
      if ((!widget || !widget.widgetCount) && pageData.resolvedAsin && pageData.resolvedAsin !== code) {
        const widgetResolved = await fetchPopoverWidget(page, pageData.resolvedAsin);
        if (widgetResolved && widgetResolved.widgetCount) widget = widgetResolved;
      }
      if (widget) {
        if (avgRating == null && widget.widgetAvg != null) avgRating = widget.widgetAvg;
        if (totalRatings == null && widget.widgetCount != null) {
          totalRatings = widget.widgetCount;
          totalReviews = widget.widgetCount;
        }
        if (widget.histPct) {
          for (let s = 1; s <= 5; s += 1) {
            if (histPct[s] == null && widget.histPct[s] != null) {
              histPct[s] = widget.histPct[s];
            }
          }
        }
      }

      // Convert DP percentages back to counts so dashboard math adds up
      for (let s = 1; s <= 5; s += 1) {
        const pct = histPct[s];
        if (pct != null && totalRatings) {
          histogram[`star_${s}`] = Math.round((Number(pct) / 100) * totalRatings);
        }
      }

      const seen = new Set();
      const cutoffMs = Date.now() - lookbackDays * 24 * 60 * 60 * 1000;
      let inWindow = 0;
      for (const r of pageData.reviews || []) {
        const key = r.external_review_id || `${r.author}|${r.review_title}|${r.review_date_raw}`;
        if (key && seen.has(key)) continue;
        if (key) seen.add(key);
        const parsed = parseAmazonReviewDate(r.review_date_raw);
        r.review_date = parsed.date;
        r.review_date_raw = parsed.raw || r.review_date_raw;
        r.author_location = parsed.country;

        if (r.format_raw) {
          const pv = parseVariant(r.format_raw);
          r.size = pv.size;
          r.color = pv.color;
          r.variant = pv.variant;
        } else {
          r.size = null;
          r.color = null;
          r.variant = null;
        }

        r.dedupe_key = buildDedupeKey(code, r);
        r.marketplace = 'amazon';
        r.identifier = code;
        r.review_url = buildProductUrl(code);
        const ts = parsed.date ? Date.parse(parsed.date) : null;
        if (ts != null && !Number.isNaN(ts) && ts >= cutoffMs) inWindow += 1;
        reviews.push(r);
      }
      logger.info(
        { asin: code, collected: reviews.length, inWindow, totalRatings, avgRating },
        'Amazon DP page parsed (top reviews only — all-reviews endpoints are signin-walled)'
      );
    }
  }

  if (blocked) {
    return {
      product: { title, brand, total_ratings: totalRatings, total_reviews: totalReviews, average_rating: avgRating, ...histogram },
      reviews: [],
      blocked: true,
      blockedReason: blockedReason || 'captcha_or_signin_wall',
      notFound: false,
      stopReason: 'blocked',
    };
  }
  if (notFound) {
    return {
      product: { title, brand, total_ratings: null, total_reviews: null, average_rating: null, ...histogram },
      reviews: [],
      blocked: false,
      blockedReason: null,
      notFound: true,
      stopReason: 'not_found',
    };
  }
  const empty = reviews.length === 0 && totalRatings == null && avgRating == null;
  return {
    product: {
      title, brand,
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
    stopReason: empty ? 'empty' : (reviews.length > 0 ? 'dp_top_reviews_only' : 'dp_ratings_only'),
  };
}

module.exports = {
  buildReviewUrl,
  buildProductUrl,
  parseAmazonReviewDate,
  buildDedupeKey,
  extractReviewsAndHistogram,
  detectBlockedState,
};
