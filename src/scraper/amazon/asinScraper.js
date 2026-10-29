'use strict';

/**
 * Amazon ASIN Product Scraper Engine.
 * Supports high-throughput HTTP (Cheerio) parsing with automatic
 * Puppeteer Stealth fallback on bot check or dynamic content.
 */

const { request } = require('undici');
const cheerio = require('cheerio');
const logger = require('../../utils/logger');
const { launchBrowser, closeBrowser } = require('../browser');
const { scrapeAsinDetails } = require('./pdp');

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function parsePrice(text) {
  if (text == null) return null;
  const s = String(text).replace(/[^\d.]/g, '');
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function cleanText(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function extractAvailability($, rawText) {
  const t = rawText || cleanText($('#availability span, #availability').first().text());
  if (!t) return { availability: 'Available', inStock: true };
  
  if (/currently\s*unavailable/i.test(t)) {
    return { availability: 'Currently unavailable', inStock: false };
  }
  if (/out\s*of\s*stock/i.test(t)) {
    return { availability: 'Out of Stock', inStock: false };
  }
  if (/in\s*stock/i.test(t)) {
    const leftMatch = t.match(/only\s*\d+\s*left\s*in\s*stock/i);
    return { availability: leftMatch ? leftMatch[0] : 'In Stock', inStock: true };
  }
  if (/usually\s*dispatched/i.test(t) || /dispatched\s*in/i.test(t)) {
    return { availability: t.slice(0, 60), inStock: true };
  }
  return { availability: t.slice(0, 60), inStock: true };
}

/**
 * Scrape via HTTP / Cheerio
 */
async function scrapeViaCheerio(asin) {
  const url = `https://www.amazon.in/dp/${asin}`;
  const userAgents = [
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/127.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
  ];
  const ua = userAgents[Math.floor(Math.random() * userAgents.length)];

  const res = await request(url, {
    method: 'GET',
    headers: {
      'User-Agent': ua,
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
      'Accept-Language': 'en-IN,en-GB;q=0.9,en-US;q=0.8,en;q=0.7',
      'Cache-Control': 'no-cache',
      'Pragma': 'no-cache',
      'Sec-Ch-Ua': '"Chromium";v="128", "Not;A=Brand";v="24", "Google Chrome";v="128"',
      'Sec-Ch-Ua-Mobile': '?0',
      'Sec-Ch-Ua-Platform': '"Windows"',
      'Sec-Fetch-Dest': 'document',
      'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Site': 'none',
      'Sec-Fetch-User': '?1',
      'Upgrade-Insecure-Requests': '1',
    },
  });

  const html = await res.body.text();
  const isCaptcha =
    html.includes('Robot Check') ||
    html.includes('Enter the characters you see') ||
    html.includes('api-services-support@amazon.com') ||
    res.statusCode === 503;

  if (isCaptcha) {
    const err = new Error('CAPTCHA_OR_BOT_CHECK');
    err.code = 'BOT_CHECK';
    throw err;
  }

  const $ = cheerio.load(html);

  const title = cleanText($('#productTitle, #title').text());
  if (!title && res.statusCode === 404) {
    return {
      asin,
      title: null,
      status: 'failed',
      error_message: 'Product not found on Amazon.in (404)',
      scraped_at: new Date().toISOString(),
    };
  }

  let brand = cleanText($('#bylineInfo, a#brand, #brand').first().text())
    .replace(/^Brand:\s*/i, '')
    .replace(/^Visit the\s+/i, '')
    .replace(/\s+Store$/i, '')
    .trim();

  // Price & MRP
  const priceSel = [
    'span.a-price.priceToPay span.a-offscreen',
    '#corePrice_feature_div span.a-offscreen',
    '#corePriceDisplay_desktop_feature_div span.a-price.priceToPay span.a-offscreen',
    '#priceblock_ourprice',
    '#priceblock_dealprice',
    '.a-price .a-offscreen',
  ];
  let price = null;
  for (const s of priceSel) {
    const txt = $(s).first().text();
    price = parsePrice(txt);
    if (price != null) break;
  }

  const mrpSel = [
    'span.a-price.a-text-price span.a-offscreen',
    '#corePriceDisplay_desktop_feature_div .a-text-price .a-offscreen',
    '#priceblock_listprice',
    '.basisPrice .a-offscreen',
  ];
  let mrp = null;
  for (const s of mrpSel) {
    const txt = $(s).first().text();
    mrp = parsePrice(txt);
    if (mrp != null) break;
  }

  let discountAmount = null;
  let discountPercent = null;
  if (mrp != null && price != null && mrp > price) {
    discountAmount = Number((mrp - price).toFixed(2));
    discountPercent = Math.round(((mrp - price) / mrp) * 100);
  } else {
    const discText = cleanText($('.savingsPercentage, #corePriceDisplay_desktop_feature_div .savingsPercentage').first().text());
    if (discText) {
      discountPercent = parseInt(discText.replace(/[^\d]/g, ''), 10) || null;
    }
  }

  // Rating & Review count
  let rating = null;
  const ratingText = cleanText($('#acrPopover .a-icon-alt, #averageCustomerReviews .a-icon-alt, .a-icon-star .a-icon-alt').first().text());
  const rMatch = ratingText.match(/([\d.]+)\s*out of/i);
  if (rMatch) {
    rating = parseFloat(rMatch[1]);
  } else {
    rating = parsePrice(ratingText);
  }

  const reviewText = cleanText($('#acrCustomerReviewText, span[data-hook="total-review-count"]').first().text());
  const reviewCount = reviewText ? parseInt(reviewText.replace(/[^\d]/g, ''), 10) || null : null;

  // Availability
  const { availability, inStock } = extractAvailability($);

  // Best Sellers Rank
  let bsrRank = null;
  let bsrCategory = null;
  const bsrBlock = $('#detailBulletsWrapper_feature_div, #productDetails_detailBullets_sections1, #detailBullets_feature_div').text();
  const bsrMatch = bsrBlock.match(/#\s*([\d,]+)\s+in\s+([^\(\n\r]+)/i);
  if (bsrMatch) {
    bsrRank = parseInt(bsrMatch[1].replace(/,/g, ''), 10);
    bsrCategory = cleanText(bsrMatch[2]).replace(/\(see top.*$/i, '').trim();
  }

  // Badges
  const badges = [];
  $('#zeitgeistBadge_feature_div, #acBadge_feature_div, .badge-link').each((_, el) => {
    const t = cleanText($(el).text());
    if (t && !badges.includes(t)) badges.push(t);
  });

  // Bullets
  const bulletPoints = [];
  $('#feature-bullets ul li span.a-list-item, #featurebullets_feature_div li, #productFactsDesktopExpander ul li').each((_, el) => {
    const t = cleanText($(el).text());
    if (t && t.length > 5 && !/about this item/i.test(t)) {
      if (!bulletPoints.includes(t)) bulletPoints.push(t);
    }
  });

  // Color & Material from overview / facts
  let color = cleanText($('#inline-twister-expanded-dimension-text-color_name, #variation_color_name .selection').text()) || null;
  let material = null;
  let manufacturer = null;

  $('table.a-normal.a-spacing-micro tr, #productOverview_feature_div tr, #productDetails_techSpec_section_1 tr').each((_, tr) => {
    const label = cleanText($(tr).find('td:first-child, th:first-child, .a-col-left').text()).toLowerCase();
    const val = cleanText($(tr).find('td:last-child, .a-col-right').text());
    if (!val) return;
    if (!color && (label.includes('colour') || label.includes('color'))) color = val;
    if (!material && (label.includes('material') || label.includes('fabric'))) material = val;
    if (!manufacturer && (label.includes('manufacturer') || label.includes('brand'))) manufacturer = val;
  });

  // Main Image
  let imageUrl = $('#landingImage, #imgBlkFront').attr('data-old-hires') ||
                 $('#landingImage, #imgBlkFront').attr('src') ||
                 null;
  if (imageUrl && imageUrl.startsWith('data:')) imageUrl = null;

  return {
    asin,
    title: title || `Amazon Item (${asin})`,
    brand: brand || null,
    standard_price: price,
    maximum_retail_price: mrp,
    discount_amount: discountAmount,
    discount_percent: discountPercent,
    rating,
    review_count: reviewCount,
    availability,
    in_stock: inStock,
    bsr_rank: bsrRank,
    bsr_category: bsrCategory,
    badges,
    bullet_points: bulletPoints.slice(0, 5),
    color,
    material,
    manufacturer,
    product_url: `https://www.amazon.in/dp/${asin}`,
    image_url: imageUrl,
    status: 'ok',
    error_message: null,
    scraped_at: new Date().toISOString(),
  };
}

/**
 * Scrape via Puppeteer stealth browser page
 */
async function scrapeViaPuppeteer(page, asin) {
  const details = await scrapeAsinDetails(page, asin);
  const attrs = details.attributes || {};

  let discountAmount = null;
  let discountPercent = null;
  if (details.maximum_retail_price && details.standard_price && details.maximum_retail_price > details.standard_price) {
    discountAmount = Number((details.maximum_retail_price - details.standard_price).toFixed(2));
    discountPercent = Math.round(((details.maximum_retail_price - details.standard_price) / details.maximum_retail_price) * 100);
  }

  const rawRating = attrs._rating;
  const ratingMatch = rawRating ? String(rawRating).match(/([\d.]+)\s*out of/i) : null;
  const rating = ratingMatch ? parseFloat(ratingMatch[1]) : (parsePrice(rawRating) || null);

  const reviewCount = attrs._review_count ? parseInt(String(attrs._review_count).replace(/[^\d]/g, ''), 10) || null : null;

  return {
    asin: details.asin,
    title: details.item_name || `Amazon Item (${asin})`,
    brand: details.brand_name || null,
    standard_price: details.standard_price || null,
    maximum_retail_price: details.maximum_retail_price || null,
    discount_amount: discountAmount,
    discount_percent: discountPercent,
    rating,
    review_count: reviewCount,
    availability: details.standard_price != null ? 'In Stock' : 'Check Product Page',
    in_stock: details.standard_price != null,
    bsr_rank: attrs._bsr_rank || null,
    bsr_category: attrs._bsr_category || null,
    badges: attrs._badges || [],
    bullet_points: (details.bullet_points || []).slice(0, 5),
    color: details.color_name || null,
    material: details.material_type || details.fabric_type || null,
    manufacturer: details.manufacturer || details.part_number || null,
    product_url: `https://www.amazon.in/dp/${asin}`,
    image_url: (details.image_urls && details.image_urls[0]) || null,
    status: 'ok',
    error_message: null,
    scraped_at: new Date().toISOString(),
  };
}

/**
 * High-level ASIN scrape with smart fallback:
 * Try Fast HTTP first; if captcha or requested browser mode, use Puppeteer stealth.
 */
async function scrapeSingleAsin(asin, { mode = 'fast', sharedBrowser = null } = {}) {
  const cleanAsin = String(asin).toUpperCase().trim();
  
  if (mode !== 'browser') {
    try {
      const res = await scrapeViaCheerio(cleanAsin);
      return res;
    } catch (err) {
      if (err.code !== 'BOT_CHECK') {
        logger.warn({ asin: cleanAsin, err: err.message }, 'Cheerio scrape error, attempting stealth browser fallback');
      }
    }
  }

  // Fallback to Puppeteer stealth browser
  let browser = sharedBrowser;
  let ownBrowser = false;
  if (!browser) {
    browser = await launchBrowser();
    ownBrowser = true;
  }

  const page = await browser.newPage();
  try {
    await page.setViewport({ width: 1366, height: 900 });
    const res = await scrapeViaPuppeteer(page, cleanAsin);
    return res;
  } catch (err) {
    return {
      asin: cleanAsin,
      title: null,
      status: 'failed',
      error_message: err.message || 'Scrape failed',
      product_url: `https://www.amazon.in/dp/${cleanAsin}`,
      scraped_at: new Date().toISOString(),
    };
  } finally {
    try { await page.close(); } catch (_) { /* ignore */ }
    if (ownBrowser) {
      try { await closeBrowser(browser); } catch (_) { /* ignore */ }
    }
  }
}

module.exports = {
  scrapeSingleAsin,
  scrapeViaCheerio,
  scrapeViaPuppeteer,
  parsePrice,
};
