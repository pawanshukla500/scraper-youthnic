'use strict';

/**
 * Collect Opted-In offers from Flipkart Seller Hub.
 *
 * DOM only shows ~20 virtualized cards. Full list comes from:
 *   GET /napi/fkpromo/get-fk-promotions?pageNo=N&offset=20&viewType=OPTED_IN&...
 */

const config = require('../config');
const logger = require('../utils/logger');

const OFFER_BUTTON_PREFIX = 'offer-details-button-';

const PROMO_API_PATH = '/napi/fkpromo/get-fk-promotions';

async function navigateToOffersList(page) {
  const { humanPause, hasHeaderLoginButton, hasLoginModal } = require('./login');

  // Strip detail deep-link params so we land on the clean list
  const url = config.offersListUrl
    .replace(/&offerId=[^&]*/g, '')
    .replace(/&detailsView=[^&]*/g, '');

  await page.goto(url, { waitUntil: 'networkidle2', timeout: 90_000 }).catch(() =>
    page.goto(url, { waitUntil: 'domcontentloaded', timeout: 90_000 })
  );
  await humanPause();

  await dismissFlipkartOverlays(page);
  await humanPause();

  if ((await hasLoginModal(page)) || (await hasHeaderLoginButton(page))) {
    throw new Error('Not logged in — Seller Hub Login screen shown on offers page');
  }

  await page
    .waitForFunction(
      () =>
        document.querySelector('[data-testid^="offer-details-button-"]') ||
        /All Offers\s*\d+|Ongoing\s*\d+|Opted[- ]?In/i.test(document.body?.innerText || ''),
      { timeout: 90_000 }
    )
    .catch(() => null);

  await dismissFlipkartOverlays(page);
  await humanPause();

  if ((await hasLoginModal(page)) || (await hasHeaderLoginButton(page))) {
    throw new Error('Session expired while opening Opted-In offers list');
  }
}

/** Close Flipkart promo / notification banners that block clicks */
async function dismissFlipkartOverlays(page) {
  try {
    await page.evaluate(() => {
      const labels = /^(close|don't allow|dont allow|not now|skip|dismiss|got it|ok)$/i;
      const nodes = Array.from(
        document.querySelectorAll('button, a, [role="button"], [aria-label]')
      );
      for (const el of nodes) {
        const text = (el.innerText || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
        if (labels.test(text)) {
          try {
            el.click();
          } catch (_) {
            /* ignore */
          }
        }
      }
    });
  } catch (_) {
    /* ignore */
  }
}

function matchesStatusFilter(status) {
  const allowed = config.offerStatusFilter || [];
  if (!allowed.length) return true;
  if (!status) return false;
  const normalized = String(status)
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '_');
  return allowed.some((a) => normalized === a || normalized.includes(a) || a.includes(normalized));
}

async function detectSellerId(page) {
  const fromPage = await page.evaluate(() => {
    const text = document.body?.innerText || '';
    // seller id sometimes in scripts / links
    const href = Array.from(document.querySelectorAll('a[href*="sellerId="]'))
      .map((a) => a.href.match(/sellerId=([a-f0-9]+)/i))
      .find(Boolean);
    if (href) return href[1];

    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        const v = localStorage.getItem(k) || '';
        const m = v.match(/["']?sellerId["']?\s*[:=]\s*["']([a-f0-9]{16,})["']/i);
        if (m) return m[1];
      }
    } catch (_) {
      /* ignore */
    }

    const m2 = text.match(/\bsellerId[=:]\s*([a-f0-9]{16,})\b/i);
    return m2 ? m2[1] : null;
  });
  if (fromPage) return fromPage;

  // Fall back: listen once by reloading list and capturing API
  let captured = null;
  const onResp = (res) => {
    const u = res.url();
    const m = u.match(/sellerId=([a-f0-9]+)/i);
    if (m) captured = m[1];
  };
  page.on('response', onResp);
  await navigateToOffersList(page);
  await new Promise((r) => setTimeout(r, 2500));
  page.off('response', onResp);
  return captured;
}

function formatDiscountFromApi(item) {
  const v = item?.valueToBuyer;
  if (v?.tiers && Array.isArray(v.tiers) && v.tiers.length) {
    const t = v.tiers[0];
    if (t.discountPercent != null) {
      if (t.maxDiscountAmount != null) {
        return `${t.discountPercent}% up to ${t.maxDiscountAmount}`;
      }
      return `${t.discountPercent}% off`;
    }
    if (t.discountAmount != null) return `₹ ${t.discountAmount} off`;
  }
  // Fallback: title / description often has "Extra 7% Off" or "₹ 1 off"
  return item.offerDescription || item.sellerOfferTitle || null;
}

function parseDiscountPct(text) {
  if (!text) return null;
  const m = String(text).match(/(\d+(?:\.\d+)?)\s*%/);
  return m ? Number(m[1]) : null;
}

function mapApiOffer(item, rowIndex) {
  const offerId = item.offerId || item.promoId || item.id;
  const title = item.sellerOfferTitle || item.offerDescription || `Offer ${offerId}`;
  const discountText = formatDiscountFromApi(item);
  return {
    rowIndex,
    offerId,
    title,
    offerType: item.discountType || 'LISTING_DISCOUNT',
    status: item.offerStatus || item.status || item.state || null,
    discountText,
    discountPct: parseDiscountPct(discountText),
    startDate: item.startDate ? new Date(item.startDate).toISOString() : null,
    endDate: item.endDate ? new Date(item.endDate).toISOString() : null,
    startRaw: item.startDate ? new Date(item.startDate).toLocaleString() : null,
    endRaw: item.endDate ? new Date(item.endDate).toLocaleString() : null,
    rawMeta: {
      source: 'get-fk-promotions',
      participationStatus: item.participationStatus,
      burnShare: item.burnShare,
      promotionLabel: item.promotionLabel,
    },
  };
}

/**
 * Page through Flipkart promo API until hasMore=false.
 * offset is page size (always 20 on Seller Hub), pageNo increments.
 */
async function fetchAllOptedInViaApi(page, sellerId) {
  const pageSize = 20;
  const all = [];
  let pageNo = 1;

  while (pageNo <= 50) {
    const qs = new URLSearchParams({
      pageNo: String(pageNo),
      offset: String(pageSize),
      sellerId: String(sellerId),
      excludePrebookOffers: 'false',
      viewType: 'OPTED_IN',
      offerChannelType: 'ALL',
      uiBusinessTag: '',
      tagName: 'undefined',
    });
    const url = `${PROMO_API_PATH}?${qs.toString()}`;

    const payload = await page.evaluate(async (apiUrl) => {
      const res = await fetch(apiUrl, {
        credentials: 'include',
        headers: { Accept: 'application/json' },
      });
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch (_) {
        /* ignore */
      }
      return {
        ok: res.ok,
        status: res.status,
        json,
        head: text.slice(0, 200),
      };
    }, url);

    if (!payload.ok || !payload.json) {
      logger.warn(
        { status: payload.status, head: payload.head, pageNo },
        'get-fk-promotions failed'
      );
      break;
    }

    const list = payload.json?.result?.promotionDataList || [];
    const hasMore = Boolean(payload.json?.result?.hasMore);
    logger.info({ pageNo, batch: list.length, hasMore, totalSoFar: all.length + list.length }, 'Fetched promo page');

    for (const item of list) {
      all.push(item);
    }

    if (!list.length || !hasMore) break;
    pageNo += 1;
    await new Promise((r) => setTimeout(r, 200));
  }

  return all;
}

async function readUiOfferCount(page) {
  return page.evaluate(() => {
    const text = document.body?.innerText || '';
    const ongoing = text.match(/Ongoing\s*(\d+)/i);
    const all = text.match(/All Offers\s*(\d+)/i);
    const opted = text.match(/(\d+)\s*Opted-?in/i);
    // Prefer Ongoing when that filter is active
    if (ongoing) return Number(ongoing[1]);
    if (all) return Number(all[1]);
    if (opted) return Number(opted[1]);
    return null;
  });
}

async function collectOfferRows(page) {
  // Capture sellerId from live promo API while the list loads / scrolls
  let sellerId = null;
  const onResp = (res) => {
    const m = res.url().match(/get-fk-promotions[^?\s]*\?[^#]*sellerId=([a-f0-9]+)/i);
    if (m) sellerId = m[1];
  };
  page.on('response', onResp);

  await navigateToOffersList(page);
  await new Promise((r) => setTimeout(r, Math.max(1000, Number(process.env.OFFER_HUMAN_PAUSE_MS || 1000))));

  const expectedCount = await readUiOfferCount(page);
  logger.info({ expectedCount }, 'UI Opted-In / All Offers count');

  if (expectedCount === 0) {
    logger.warn('UI shows 0 Ongoing Opted-In offers — nothing to scrape');
  }

  if (!sellerId) {
    sellerId = await detectSellerId(page);
  }
  if (!sellerId) {
    // Scroll infinite box to trigger more API calls that include sellerId
    for (let i = 0; i < 8 && !sellerId; i++) {
      await scrollList(page, 'down');
      await new Promise((r) => setTimeout(r, 700));
    }
  }
  page.off('response', onResp);

  const byId = new Map();

  if (sellerId) {
    logger.info({ sellerId }, 'Collecting Opted-In offers via API (paginated), then filter Ongoing');
    const apiItems = await fetchAllOptedInViaApi(page, sellerId);
    for (const item of apiItems) {
      const id = item.offerId || item.promoId || item.id;
      if (!id || byId.has(id)) continue;
      const mapped = mapApiOffer(item, byId.size);
      if (!matchesStatusFilter(mapped.status)) continue;
      byId.set(id, mapped);
    }
  } else {
    logger.warn('sellerId not found — using DOM infinite-scroll only');
  }

  // Always scroll the grid as a second pass — merges any IDs API missed
  const needDom =
    !byId.size ||
    (expectedCount != null && byId.size < expectedCount) ||
    byId.size < 15;

  if (needDom) {
    logger.info(
      { have: byId.size, expectedCount },
      'Scrolling offer grid to collect / verify Ongoing Offer IDs'
    );
    const domRows = await collectOfferRowsFromDom(page, { mergeInto: byId, expectedCount });
    for (const row of domRows) {
      if (!row.offerId || byId.has(row.offerId)) continue;
      if (!matchesStatusFilter(row.status)) continue;
      byId.set(row.offerId, row);
    }
  }

  let unique = Array.from(byId.values())
    .filter((row) => matchesStatusFilter(row.status))
    .map((row, i) => ({ ...row, rowIndex: i }));

  logger.info(
    {
      collected: unique.length,
      expectedCount,
      sellerId,
      statusFilter: config.offerStatusFilter,
    },
    'Collected Ongoing offer ID list'
  );

  if (expectedCount != null && unique.length < expectedCount) {
    logger.warn(
      { collected: unique.length, expectedCount },
      'Collected fewer offers than UI Ongoing count — will still scrape what we have'
    );
  }

  return unique;
}

function extractRowsInPage() {
  const prefix = 'offer-details-button-';

  function findCard(el) {
    let cur = el;
    for (let i = 0; i < 14 && cur; i++) {
      const text = cur.innerText || '';
      if (/offer id\s*:/i.test(text) && /starts on/i.test(text)) return cur;
      cur = cur.parentElement;
    }
    return el.closest('[class*="card"], [class*="Card"], li, [role="row"]') || el.parentElement;
  }

  function parseFlipkartDate(str) {
    if (!str) return null;
    const cleaned = str.replace(/^[A-Za-z]{3},\s*/, '').replace(/[()]/g, '').trim();
    const d = new Date(cleaned);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }

  function parseCard(card, btn, rowIndex) {
    const text = card?.innerText || '';
    const lines = text
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);

    let offerId = null;
    const idLine = lines.find((l) => /offer\s*id\s*:/i.test(l));
    if (idLine) {
      const m = idLine.match(/offer\s*id\s*:\s*(.+)$/i);
      if (m) offerId = m[1].trim();
    }
    if (!offerId) {
      const m = text.match(/\b(nb:[a-z0-9]+:[a-z0-9]+)\b/i);
      if (m) offerId = m[1];
    }
    if (!offerId) offerId = `row-${rowIndex}`;
    if (/^nb-[a-z0-9]+-[a-z0-9]+$/i.test(offerId)) {
      offerId = offerId.replace(/-/g, ':');
    }

    const status =
      lines.find((l) => /^(ongoing|paused|upcoming|expired|ended|opted.?in|live)$/i.test(l)) ||
      'Ongoing';

    const title =
      lines.find(
        (l) =>
          l.length > 2 &&
          !/^(ongoing|paused|upcoming|expired|ended|opted.?in|live|offer details)$/i.test(l) &&
          !/^offer\s*id\s*:/i.test(l) &&
          !/^listing discount$/i.test(l) &&
          !/^(₹|rs\.?|inr)?\s*\d+(\.\d+)?\s*off$/i.test(l) &&
          !/^\d+(\.\d+)?%\s*(off|upto|up to)/i.test(l) &&
          !/^starts on/i.test(l) &&
          !/^ends on/i.test(l)
      ) || `Offer ${offerId}`;

    const discountLine =
      lines.find((l) => /^(₹|rs\.?|inr)?\s*\d+(\.\d+)?\s*off$/i.test(l.trim())) ||
      lines.find((l) => /^\d+(\.\d+)?%\s*off$/i.test(l.trim())) ||
      lines.find((l) => /^\d+(\.\d+)?%\s*up\s*to\s*\d+/i.test(l.trim())) ||
      lines.find((l) => /\d+(\.\d+)?%\s*(off|upto|up to)/i.test(l)) ||
      lines.find((l) => /(₹|rs\.?)\s*\d+(\.\d+)?\s*off/i.test(l)) ||
      null;

    let discountPct = null;
    if (discountLine) {
      const dm = discountLine.match(/(\d+(?:\.\d+)?)\s*%/);
      if (dm) discountPct = Number(dm[1]);
    }

    let startRaw = null;
    let endRaw = null;
    const startMatch = text.match(/Starts on\s*:?\s*([^\n]+)/i);
    const endMatch = text.match(/Ends on\s*:?\s*([^\n]+)/i);
    if (startMatch) startRaw = startMatch[1].trim();
    if (endMatch) endRaw = endMatch[1].trim();

    return {
      rowIndex,
      offerId,
      title,
      offerType: 'Listing Discount',
      status,
      discountText: discountLine,
      discountPct,
      startDate: parseFlipkartDate(startRaw),
      endDate: parseFlipkartDate(endRaw),
      startRaw,
      endRaw,
      rawMeta: { testId: btn.getAttribute('data-testid'), lines: lines.slice(0, 16) },
    };
  }

  const buttons = Array.from(document.querySelectorAll(`[data-testid^="${prefix}"]`));
  return buttons.map((btn) => {
    const testId = btn.getAttribute('data-testid') || '';
    const rowIndex = Number(testId.replace(prefix, '')) || 0;
    const card = findCard(btn);
    return parseCard(card, btn, rowIndex);
  });
}

async function scrollList(page, direction = 'down') {
  await page.evaluate((dir) => {
    const box =
      document.querySelector('[class*="infinite-scroll__ScrollBox"]') ||
      document.querySelector('[class*="ScrollBox"]') ||
      document.querySelector('[class*="virtual"]') ||
      document.querySelector('main') ||
      document.scrollingElement;

    if (!box) return;
    if (dir === 'down') {
      box.scrollTop = Math.min(box.scrollTop + Math.max(box.clientHeight * 0.9, 400), box.scrollHeight);
    } else if (dir === 'top') {
      box.scrollTop = 0;
    } else {
      box.scrollTop = box.scrollHeight;
    }
  }, direction);
}

/** Scroll infinite list; key by offerId (button indices recycle every ~20). */
async function collectOfferRowsFromDom(page, { mergeInto = null, expectedCount = null } = {}) {
  await navigateToOffersList(page);

  const byId = mergeInto || new Map();
  let stableRounds = 0;
  let prevSize = byId.size;

  await scrollList(page, 'top');
  await new Promise((r) => setTimeout(r, 800));

  const maxRounds = expectedCount ? Math.max(80, Math.ceil(expectedCount / 3) + 20) : 200;

  for (let round = 0; round < maxRounds; round++) {
    const batch = await page.evaluate(extractRowsInPage);
    for (const row of batch) {
      if (!row.offerId || String(row.offerId).startsWith('row-')) continue;
      if (!byId.has(row.offerId)) byId.set(row.offerId, row);
    }

    if (expectedCount != null && byId.size >= expectedCount) {
      logger.info({ collected: byId.size, round }, 'DOM scroll reached UI offer count');
      break;
    }

    if (byId.size === prevSize) {
      stableRounds += 1;
      // Nudge harder near the end
      if (stableRounds >= 3) {
        await page.evaluate(() => {
          const box = document.querySelector('[class*="infinite-scroll__ScrollBox"]');
          if (box) box.scrollTop = box.scrollHeight;
        });
        await new Promise((r) => setTimeout(r, 900));
      }
      if (stableRounds >= 10) break;
    } else {
      stableRounds = 0;
      prevSize = byId.size;
      if (round % 5 === 0) {
        logger.info({ collected: byId.size, round, expectedCount }, 'DOM scroll progress');
      }
    }

    await scrollList(page, 'down');
    await new Promise((r) => setTimeout(r, 550));
  }

  const unique = Array.from(byId.values()).map((row, i) => ({ ...row, rowIndex: i }));
  logger.info({ collected: unique.length, expectedCount }, 'Collected offer cards (DOM scroll)');
  return unique;
}

async function ensureOfferButtonVisible(page, rowIndex, { timeoutMs = 60_000 } = {}) {
  const selector = `[data-testid="${OFFER_BUTTON_PREFIX}${rowIndex}"]`;
  const start = Date.now();

  if (await page.$(selector)) {
    await page.$eval(selector, (el) => el.scrollIntoView({ block: 'center' })).catch(() => null);
    return selector;
  }

  await navigateToOffersList(page);
  await scrollList(page, 'top');
  await new Promise((r) => setTimeout(r, 500));

  while (Date.now() - start < timeoutMs) {
    if (await page.$(selector)) {
      await page.$eval(selector, (el) => el.scrollIntoView({ block: 'center' })).catch(() => null);
      await new Promise((r) => setTimeout(r, 200));
      return selector;
    }
    await scrollList(page, 'down');
    await new Promise((r) => setTimeout(r, 400));
  }

  throw new Error(`Offer button not found for row ${rowIndex} after scrolling`);
}

module.exports = {
  navigateToOffersList,
  collectOfferRows,
  ensureOfferButtonVisible,
  scrollList,
  dismissFlipkartOverlays,
  OFFER_BUTTON_PREFIX,
};
