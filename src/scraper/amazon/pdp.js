'use strict';

/**
 * Amazon.in PDP field extractor aligned to RankReady Field Extraction Matrix
 * (Amazon Saree / Amazon Kurta Direct fields).
 */

const ATTR_LABEL_MAP = [
  [/brand/i, 'brand_name'],
  [/manufacturer/i, 'manufacturer'],
  [/item\s*part\s*number|part\s*number|model\s*number/i, 'part_number'],
  [/model\s*name/i, 'model_name'],
  [/^model$/i, 'model'],
  [/care\s*instructions|wash\s*care/i, 'care_instructions'],
  [/closure/i, 'closure_type'],
  [/^colour$|^color$|colour\s*name|color\s*name/i, 'color_name'],
  [/material\s*composition/i, 'fabric_type'],
  [/material\s*type/i, 'material_type'],
  [/^material$/i, 'material_type'],
  [/fabric\s*type|^fabric$/i, 'fabric_type'],
  [/pattern\s*type|^pattern$/i, 'pattern_type'],
  [/pattern\s*name/i, 'pattern_name'],
  [/weave/i, 'weave_type'],
  [/embroidery/i, 'embroidery_type'],
  [/style\s*name|^style$/i, 'style_name'],
  [/department|gender/i, 'department_name'],
  [/age\s*range/i, 'age_range_description'],
  [/target\s*gender/i, 'target_gender'],
  [/season/i, 'seasons'],
  [/occasion/i, 'occasion_type1'],
  [/special\s*size/i, 'special_size_type'],
  [/^size$|size\s*name/i, 'size_name'],
  [/number\s*of\s*items|pack\s*of|net\s*quantity/i, 'number_of_items'],
  [/included\s*components|what.?s in the box/i, 'included_components1'],
  [/item\s*type|generic\s*name/i, 'item_type_name'],
  [/item\s*weight|^weight$/i, 'item_weight'],
  [/country\s*of\s*origin/i, 'country_of_origin'],
  [/length$/i, 'item_length_description'],
  [/fit\s*type/i, '_fit_type'],
  [/product\s*material|material\s*composition/i, 'fabric_type'],
  [/sleeve\s*(type|length)/i, '_sleeve_length'],
  [/bottom\s*type|^bottom$/i, '_bottom_type'],
  [/listing\s*keyword|^keyword$/i, '_keyword'],
  [/neck\s*style/i, 'closure_type'],
];

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function mapLabelToKey(label) {
  const l = String(label || '').trim();
  for (const [re, key] of ATTR_LABEL_MAP) {
    if (re.test(l)) return key;
  }
  return null;
}

function parsePrice(text) {
  if (text == null) return null;
  const s = String(text).replace(/[^\d.]/g, '');
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/**
 * Prefer subcategory BSR (e.g. Women's Kurtas & Kurtis #1), not Clothing & Accessories.
 * Returns { rank, rankLabel: '#1', category }.
 */
function pickSubcategoryBsr(entries, opts = {}) {
  const list = Array.isArray(entries) ? entries.slice() : [];
  if (!list.length) return null;

  const parentRe = /clothing\s*&\s*accessories|clothing and accessories|^apparel$/i;
  const nonParent = list.filter((e) => !parentRe.test(e.category || ''));
  const pool = nonParent.length ? nonParent : list;

  const hint =
    opts.categoryHint ||
    (opts.feedProductType === 'saree'
      ? /saree|sari/i
      : opts.feedProductType === 'kurta'
        ? /kurta|kurti/i
        : null);

  if (hint) {
    const hit = pool.find((e) => hint.test(e.category || '') || hint.test(e.href || ''));
    if (hit) return hit;
  }

  if (opts.browseNode) {
    const node = String(opts.browseNode);
    const hit = pool.find((e) => String(e.href || '').includes(node));
    if (hit) return hit;
  }

  return pool[pool.length - 1] || list[0];
}

/**
 * @param {import('puppeteer').Page} page
 * @param {string} asin
 * @param {{ feedProductType?: string, browseNode?: string, categoryHint?: RegExp }} [opts]
 */
async function scrapeAsinDetails(page, asin, opts = {}) {
  const url = `https://www.amazon.in/dp/${asin}`;
  await page.setUserAgent(
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
  );
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 90_000 });
  await sleep(1500);
  // Softlines layout loads facts/bullets after scroll
  await page.evaluate(async () => {
    for (let i = 0; i < 6; i++) {
      window.scrollBy(0, 700);
      await new Promise((r) => setTimeout(r, 180));
    }
  });
  await sleep(800);

  const raw = await page.evaluate(() => {
    const text = (sel) => {
      const el = document.querySelector(sel);
      return el ? String(el.textContent || '').replace(/\s+/g, ' ').trim() : '';
    };
    const attr = (sel, name) => document.querySelector(sel)?.getAttribute(name) || '';

    const item_name = text('#productTitle') || text('#title');
    let brand_name =
      text('#bylineInfo') ||
      text('a#brand') ||
      text('#brand') ||
      '';
    brand_name = brand_name
      .replace(/^Brand\s*:\s*/i, '')
      .replace(/^Visit the\s+/i, '')
      .replace(/\s+Store$/i, '')
      .trim();

    const bullets = [];
    const bulletSels = [
      '#pqv-feature-bullets ul li span.a-list-item',
      '#pqv-feature-bullets li',
      '#feature-bullets ul li span.a-list-item',
      '#feature-bullets li',
      '#featurebullets_feature_div li span.a-list-item',
      '#productFactsDesktopExpander ul li span.a-list-item',
      '#productFactsDesktopExpander ul li',
      'ul.a-unordered-list.a-vertical.a-spacing-mini li span.a-list-item',
    ];
    for (const sel of bulletSels) {
      document.querySelectorAll(sel).forEach((el) => {
        const t = String(el.textContent || '').replace(/\s+/g, ' ').trim();
        if (!t || /about this item/i.test(t) || t.length < 8) return;
        if (!bullets.includes(t)) bullets.push(t);
      });
      if (bullets.length >= 5) break;
    }

    let product_description =
      text('#productDescription p') ||
      text('#productDescription') ||
      text('#aplus_feature_div') ||
      '';

    // Detail bullets / tech specs / softlines product facts
    const facts = {};
    const pushFact = (k, v) => {
      const key = String(k || '')
        .replace(/[:\u200e\u200f]/g, '')
        .replace(/\u200e|\u200f/g, '')
        .trim();
      if (/^asin$/i.test(key)) return;
      const val = String(v || '')
        .replace(/\s+/g, ' ')
        .replace(/^[-–—:\s]+/, '')
        .trim();
      if (key && val) facts[key] = val;
    };

    document
      .querySelectorAll(
        '#productDetails_techSpec_section_1 tr, #productDetails_detailBullets_sections1 tr, #productFactsDesktopExpander .a-fixed-left-grid, #productFactsDesktop_feature_div .a-fixed-left-grid'
      )
      .forEach((tr) => {
        const label =
          tr.querySelector('.a-col-left, th, .a-text-bold')?.textContent ||
          tr.querySelector('td:first-child')?.textContent;
        const value =
          tr.querySelector('.a-col-right, td:last-child')?.textContent ||
          tr.querySelector('span.a-color-base')?.textContent;
        pushFact(label, value);
      });

    // Softlines fact pairs (Material composition / Length / Style …)
    document
      .querySelectorAll(
        '#productFactsDesktopExpander .product-facts-detail, #productFactsDesktopExpander .a-spacing-small'
      )
      .forEach((row) => {
        const label = row.querySelector('.a-color-secondary, .a-text-bold')?.textContent;
        const value = row.querySelector('.a-color-base:not(.a-text-bold), span[class*="a-size"]')?.textContent;
        if (label && value) pushFact(label, value);
      });

    document.querySelectorAll('#detailBullets_feature_div li, #detailBulletsWrapper_feature_div li').forEach((li) => {
      const bold = li.querySelector('span.a-text-bold');
      if (!bold) return;
      const label = bold.textContent;
      const clone = li.cloneNode(true);
      clone.querySelector('span.a-text-bold')?.remove();
      pushFact(label, clone.textContent);
    });
    document.querySelectorAll('table.a-normal.a-spacing-micro tr, #productOverview_feature_div tr').forEach((tr) => {
      const cells = tr.querySelectorAll('td, th');
      if (cells.length >= 2) pushFact(cells[0].textContent, cells[1].textContent);
    });

    // Twister selections (color / size)
    const twisterColor =
      text('#inline-twister-expanded-dimension-text-color_name') ||
      text('#variation_color_name .selection');
    const twisterSize =
      text('#inline-twister-expanded-dimension-text-size_name') ||
      text('#variation_size_name .selection');
    if (twisterColor) pushFact('Color', twisterColor);
    if (twisterSize) pushFact('Size', twisterSize);

    // Style attribute table (Colour / Style Name / Sleeve / Fit / Pattern / Occasion / Bottom)
    document
      .querySelectorAll(
        '#productOverview_feature_div tr, #technicalSpecifications_section_1 tr, #productDetails_techSpec_section_1 tr, table.prodDetTable tr'
      )
      .forEach((tr) => {
        const cells = tr.querySelectorAll('td, th');
        if (cells.length >= 2) pushFact(cells[0].textContent, cells[1].textContent);
      });

    // Parse bullet lines: Fit Type, pipe "Key :- Value", keyword after Fit Type;
    for (const b of bullets) {
      const parts = b.split('|');
      for (const part of parts) {
        const m = part.match(/([A-Za-z ]+?)\s*[:-]\s*([^|;]+)/);
        if (m) pushFact(m[1].trim(), m[2].trim());
      }

      const fitM = b.match(/Fit\s*Type\s*:\s*([^;|.]+)/i);
      if (fitM) pushFact('Fit Type', fitM[1].trim());
      const kwM = b.match(/Fit\s*Type\s*:[^;]+;\s*(.+)$/i);
      if (kwM) pushFact('Listing Keyword', kwM[1].trim());

      const bottomM = b.match(/Bottom\s*[:-]\s*(.+)/i);
      if (bottomM) {
        const rawBottom = bottomM[1].trim();
        const short = rawBottom.split(/\s+Includes\s+/i)[0].trim();
        pushFact('Bottom Type', short || rawBottom);
        if (/Includes/i.test(rawBottom)) pushFact('Bottom Description', rawBottom);
      }
    }

    // Brand story / A+ text snippet for competitor research
    const brandStory =
      text('#aplus_feature_div') ||
      text('#aplus') ||
      text('[data-cel-widget*="aplus"]') ||
      '';
    const brandStoryShort = brandStory.replace(/\s+/g, ' ').trim().slice(0, 1200);

    // Prices
    const priceText =
      text('span.a-price.priceToPay span.a-offscreen') ||
      text('#corePrice_feature_div span.a-offscreen') ||
      text('#priceblock_ourprice') ||
      text('#priceblock_dealprice') ||
      text('.a-price .a-offscreen');
    const mrpText =
      text('span.a-price.a-text-price span.a-offscreen') ||
      text('#priceblock_listprice') ||
      text('.basisPrice .a-offscreen') ||
      text('#corePriceDisplay_desktop_feature_div .a-text-price .a-offscreen');

    // Images — prefer colorImages from scripts
    const imageUrls = [];
    const scripts = Array.from(document.scripts).map((s) => s.textContent || '');
    for (const src of scripts) {
      if (!src.includes('colorImages') && !src.includes('ImageBlockATF')) continue;
      const hiRes = [...src.matchAll(/"hiRes"\s*:\s*"(https:[^"]+)"/g)];
      const large = [...src.matchAll(/"large"\s*:\s*"(https:[^"]+)"/g)];
      for (const m of [...hiRes, ...large]) {
        const u = m[1].replace(/\\u002F/g, '/');
        if (u && !imageUrls.includes(u)) imageUrls.push(u);
      }
      if (imageUrls.length) break;
    }
    if (!imageUrls.length) {
      document.querySelectorAll('#altImages img, #imageBlock img, #landingImage').forEach((img) => {
        let u = img.getAttribute('data-old-hires') || img.getAttribute('data-src') || img.getAttribute('src') || '';
        if (u.startsWith('data:')) return;
        u = u.replace(/\._[^.]+_\./, '.');
        if (u && !imageUrls.includes(u)) imageUrls.push(u);
      });
    }

    const rating =
      text('#acrPopover .a-icon-alt') ||
      text('span[data-hook="rating-out-of-text"]') ||
      attr('#acrPopover', 'title');
    const reviewCount =
      text('#acrCustomerReviewText') || text('span[data-hook="total-review-count"]');

    // Best Sellers Rank — collect subcategory ranks like "#1 in Women's Kurtas & Kurtis"
    // (ignore parent "Clothing & Accessories" for the numeric rank we store)
    const bsrEntries = [];
    const pushBsr = (rankNum, categoryName, href) => {
      const n = Number(rankNum);
      if (!Number.isFinite(n) || n < 1) return;
      const cat = String(categoryName || '')
        .replace(/\s+/g, ' ')
        .replace(/\(see top.*$/i, '')
        .trim();
      if (!cat) return;
      bsrEntries.push({
        rank: n,
        rankLabel: `#${n}`,
        category: cat,
        href: href || '',
      });
    };

    const bsrRoot =
      document.querySelector('#detailBulletsWrapper_feature_div') ||
      document.querySelector('#productDetails_detailBullets_sections1') ||
      document.querySelector('#detailBullets_feature_div');

    if (bsrRoot) {
      bsrRoot.querySelectorAll('a[href*="/gp/bestsellers/"], a[href*="/bestsellers/"]').forEach((a) => {
        const t = String(a.textContent || '').replace(/\s+/g, ' ').trim();
        // "#1 in Women's Kurtas & Kurtis" OR just the category name with rank nearby
        let m = t.match(/#\s*(\d+)\s+in\s+(.+)/i);
        if (m) {
          pushBsr(m[1], m[2], a.getAttribute('href') || '');
          return;
        }
        // Link text is only category; rank is in parent text e.g. "#1 in Women's Kurtas & Kurtis"
        const parentText = String(a.closest('li, tr, span, div')?.textContent || '').replace(
          /\s+/g,
          ' '
        );
        const m2 = parentText.match(/#\s*(\d+)\s+in\s+([^#]+)/i);
        if (m2) {
          const catFromLink = t.replace(/^#\s*\d+\s+in\s+/i, '').trim();
          pushBsr(m2[1], catFromLink || m2[2], a.getAttribute('href') || '');
        }
      });

      if (!bsrEntries.length) {
        const block = String(bsrRoot.textContent || '').replace(/\s+/g, ' ');
        const re = /#\s*(\d+)\s+in\s+([^#]+?)(?=\s*#\s*\d+\s+in\s+|$)/gi;
        let m;
        while ((m = re.exec(block))) {
          pushBsr(m[1], m[2]);
        }
      }
    }

    // Fallback from facts map
    if (!bsrEntries.length) {
      for (const [k, v] of Object.entries(facts)) {
        if (!/best.?sellers?\s*rank/i.test(k) && !/best.?sellers?\s*rank/i.test(v)) continue;
        const re = /#\s*(\d+)\s+in\s+([^#]+?)(?=\s*#\s*\d+\s+in\s+|$)/gi;
        let m;
        while ((m = re.exec(String(v)))) pushBsr(m[1], m[2]);
      }
    }

    const badges = [];
    document.querySelectorAll('#zeitgeistBadge_feature_div, #acBadge_feature_div, .badge-link').forEach((el) => {
      const t = String(el.textContent || '').replace(/\s+/g, ' ').trim();
      if (t) badges.push(t);
    });

    const aplus = Boolean(
      document.querySelector('#aplus_feature_div, #aplus, .aplus-v2')
    );

    const competitorIds = [];
    document.querySelectorAll('#sp_detail a[href*="/dp/"], #sims-consolidated-1_feature_div a[href*="/dp/"]').forEach((a) => {
      const m = (a.getAttribute('href') || '').match(/\/dp\/([A-Z0-9]{10})/i);
      if (m && !competitorIds.includes(m[1].toUpperCase())) competitorIds.push(m[1].toUpperCase());
    });

    return {
      item_name,
      brand_name: brand_name?.startsWith('/') ? '' : brand_name,
      product_description,
      bullets,
      facts,
      priceText,
      mrpText,
      imageUrls: imageUrls.slice(0, 12),
      rating,
      reviewCount,
      bsrEntries,
      brandStoryShort,
      badges,
      aplus,
      competitorIds: competitorIds.slice(0, 20),
      blocked: Boolean(
        document.body?.innerText?.includes('Enter the characters you see') ||
          document.title?.includes('Robot Check') ||
          document.body?.innerText?.includes('Sorry, we just need to make sure you')
      ),
    };
  });

  if (raw.blocked) {
    const err = new Error('Amazon bot check / captcha page');
    err.code = 'BOT_CHECK';
    throw err;
  }

  const attributes = {
    feed_product_type: opts.feedProductType || null,
    currency: 'INR',
    condition_type: 'New',
    update_delete: 'Update',
    external_product_id_type: 'EAN',
    batteries_required: 'No',
  };

  for (const [label, value] of Object.entries(raw.facts || {})) {
    const key = mapLabelToKey(label);
    if (key && !attributes[key]) attributes[key] = value;
  }

  const bullets = raw.bullets || [];
  for (let i = 0; i < 5; i++) {
    attributes[`bullet_point${i + 1}`] = bullets[i] || null;
  }

  const images = raw.imageUrls || [];
  attributes.main_image_url = images[0] || null;
  for (let i = 0; i < 8; i++) {
    attributes[`other_image_url${i + 1}`] = images[i + 1] || null;
  }

  attributes.item_name = raw.item_name || null;
  attributes.brand_name = attributes.brand_name || raw.brand_name || null;
  attributes.product_description = raw.product_description || null;
  attributes.standard_price = parsePrice(raw.priceText);
  attributes.maximum_retail_price = parsePrice(raw.mrpText);
  attributes.list_price_with_tax = attributes.maximum_retail_price;
  attributes._rating = raw.rating || null;
  attributes._review_count = raw.reviewCount || null;
  attributes._badges = raw.badges || [];
  attributes._aplus = raw.aplus;
  attributes._competitor_ids = raw.competitorIds || [];
  attributes._facts = raw.facts || {};

  // Store only subcategory BSR like "#1" (not "Clothing & Accessories" vertical path)
  const bsrPick = pickSubcategoryBsr(raw.bsrEntries || [], opts);
  attributes._bsr = bsrPick?.rankLabel || null;
  attributes._bsr_rank = bsrPick?.rank ?? null;
  attributes._bsr_category = bsrPick?.category || null;
  attributes._bsr_raw = (raw.bsrEntries || [])
    .map((e) => `${e.rankLabel} in ${e.category}`)
    .join(' | ');

  // Explicit competitive fields from Style table / bullets
  const facts = raw.facts || {};
  const pickFact = (...keys) => {
    for (const k of keys) {
      if (facts[k]) return facts[k];
      const hit = Object.entries(facts).find(([fk]) => new RegExp(`^${k}$`, 'i').test(fk));
      if (hit) return hit[1];
    }
    return null;
  };

  if (!attributes._fit_type) {
    attributes._fit_type = pickFact('Fit Type') || attributes._fit_type;
  }
  if (!attributes._sleeve_length) {
    attributes._sleeve_length =
      pickFact('Sleeve Type', 'Sleeve Length') || attributes._sleeve_length;
  }
  if (!attributes._bottom_type) {
    attributes._bottom_type = pickFact('Bottom Type', 'Bottom') || attributes._bottom_type;
  }
  if (!attributes._bottom_description) {
    attributes._bottom_description = pickFact('Bottom Description') || null;
  }
  if (!attributes._keyword) {
    attributes._keyword = pickFact('Listing Keyword') || null;
  }
  if (attributes._keyword && !attributes.generic_keywords) {
    attributes.generic_keywords = String(attributes._keyword).slice(0, 250);
  }
  if (!attributes.fabric_type) {
    attributes.fabric_type =
      pickFact('Product Material', 'Material composition', 'Fabric Type') || attributes.fabric_type;
  }
  if (!attributes.color_name) {
    attributes.color_name = pickFact('Colour', 'Color', 'Color Name') || attributes.color_name;
  }
  if (!attributes.pattern_type) {
    attributes.pattern_type = pickFact('Pattern', 'Pattern Type') || attributes.pattern_type;
  }
  if (!attributes.style_name) {
    attributes.style_name =
      pickFact('Style Name', 'Style') || attributes._fit_type || attributes.style_name;
  }
  if (!attributes.occasion_type1) {
    attributes.occasion_type1 = pickFact('Occasion', 'Occasion Type') || attributes.occasion_type1;
  }
  if (!attributes.closure_type) {
    attributes.closure_type =
      pickFact('Closure Type', 'Neck style') || attributes.closure_type;
  }
  if (raw.brandStoryShort) {
    attributes._brand_story_snippet = raw.brandStoryShort;
  }

  const { buildCompetitorInsights } = require('./insights');
  attributes._listing_improvement_notes = buildCompetitorInsights(attributes, {
    rank: attributes._bsr_rank,
  });

  // Softlines extras into RankReady keys when present in facts
  if (facts.Length && !attributes.item_length_description) {
    attributes.item_length_description = facts.Length;
  }
  if (!attributes.generic_keywords && raw.item_name) {
    attributes.generic_keywords = String(raw.item_name)
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 250);
  }
  if (!attributes.country_of_origin && /india|made in india/i.test(JSON.stringify(raw.facts || {}))) {
    attributes.country_of_origin = 'India';
  }

  return {
    asin: String(asin).toUpperCase(),
    item_name: attributes.item_name,
    brand_name: attributes.brand_name,
    product_description: attributes.product_description,
    bullet_points: bullets.slice(0, 5),
    part_number: attributes.part_number || null,
    manufacturer: attributes.manufacturer || null,
    color_name: attributes.color_name || null,
    material_type: attributes.material_type || null,
    fabric_type: attributes.fabric_type || null,
    pattern_type: attributes.pattern_type || null,
    style_name: attributes.style_name || null,
    department_name: attributes.department_name || null,
    care_instructions: attributes.care_instructions || null,
    standard_price: attributes.standard_price,
    maximum_retail_price: attributes.maximum_retail_price,
    image_urls: images,
    attributes,
  };
}

module.exports = { scrapeAsinDetails, parsePrice, mapLabelToKey, pickSubcategoryBsr };
