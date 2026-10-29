'use strict';

/**
 * Helium10 / Jungle Scout–inspired BSR momentum reporting (simple).
 *
 * Core idea (industry tools):
 * - Lower BSR # = better (more sales velocity vs category peers)
 * - BSR moves mainly from recent sales velocity (last 24–72h), not reviews alone
 * - We explain day-over-day Top-50 moves with correlated listing signals
 *   (price, rating, reviews) + plain-English “likely why”
 */

function parseRating(v) {
  if (v == null) return null;
  const m = String(v).match(/(\d+(?:\.\d+)?)/);
  return m ? Number(m[1]) : null;
}

function parseReviews(v) {
  if (v == null) return null;
  const n = Number(String(v).replace(/[^\d]/g, ''));
  return Number.isFinite(n) ? n : null;
}

function num(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * @returns {{ momentum: string, why: string, signals: string[] }}
 */
function explainRankMove({ today, yesterday, delta }) {
  const signals = [];
  const tPrice = num(today.standard_price);
  const yPrice = num(yesterday?.standard_price);
  const tRating = today.rating;
  const yRating = yesterday?.rating;
  const tReviews = today.review_count;
  const yReviews = yesterday?.review_count;

  if (tPrice != null && yPrice != null) {
    if (tPrice < yPrice - 1) signals.push(`Price cut ₹${yPrice} → ₹${tPrice}`);
    if (tPrice > yPrice + 1) signals.push(`Price up ₹${yPrice} → ₹${tPrice}`);
  }
  if (tRating != null && yRating != null) {
    if (tRating > yRating + 0.05) signals.push(`Rating ↑ ${yRating} → ${tRating}`);
    if (tRating < yRating - 0.05) signals.push(`Rating ↓ ${yRating} → ${tRating}`);
  }
  if (tReviews != null && yReviews != null && tReviews > yReviews) {
    signals.push(`Reviews +${tReviews - yReviews}`);
  }

  // New / exited
  if (!yesterday) {
    return {
      momentum: 'NEW',
      why: 'New in Top-50 — sales velocity entered the chart (H10/JS: recent sales drive BSR). Watch price + listing quality to hold rank.',
      signals,
    };
  }

  if (delta == null) {
    return { momentum: 'STABLE', why: 'Same Top-50 position as yesterday.', signals };
  }

  if (delta === 0) {
    return {
      momentum: 'STABLE',
      why: 'Held position — sales velocity roughly matched peers.',
      signals,
    };
  }

  const big = Math.abs(delta) >= 10;
  const improved = delta > 0; // lower rank number = better; we define delta = prev - today

  if (improved) {
    let why;
    if (signals.some((s) => /Price cut/i.test(s))) {
      why = big
        ? 'Strong rise — price cut likely boosted sales velocity (classic BSR lever).'
        : 'Rank improved — price cut may have increased conversion/velocity.';
    } else if (signals.some((s) => /Rating ↑/i.test(s))) {
      why = 'Rank improved with better rating — conversion lift can raise velocity vs peers.';
    } else if (signals.some((s) => /Reviews \+/i.test(s))) {
      why = 'Rank improved with more reviews — social proof helping conversion & velocity.';
    } else {
      why = big
        ? 'Strong velocity spike (ads/deal/organic surge). BSR reacts fast to last 24–72h sales.'
        : 'Sales velocity edged ahead of peers — keep price, images, and bullets competitive.';
    }
    return { momentum: big ? 'RISING_FAST' : 'RISING', why, signals };
  }

  // dropped
  let why;
  if (signals.some((s) => /Price up/i.test(s))) {
    why = 'Rank fell after price increase — velocity likely slowed vs cheaper competitors.';
  } else if (signals.some((s) => /Rating ↓/i.test(s))) {
    why = 'Rank fell with rating drop — conversion damage slows sales velocity.';
  } else {
    why = big
      ? 'Sharp drop — peers outsold this ASIN recently (promo/PPC/stock). Check price & Buy Box.'
      : 'Slight drop — peers gained velocity; review listing vs top movers.';
  }
  return { momentum: big ? 'FALLING_FAST' : 'FALLING', why, signals };
}

/**
 * Build per-ASIN BSR momentum rows for one vertical (or all).
 */
function buildBsrMomentumRows(todayRows, yesterdayRows) {
  const yMap = new Map(yesterdayRows.map((r) => [`${r.category_id}|${r.asin}`, r]));
  const todayKeys = new Set();

  const rows = [];
  for (const t of todayRows) {
    const key = `${t.category_id}|${t.asin}`;
    todayKeys.add(key);
    const y = yMap.get(key) || null;
    const prevRank = y?.rank ?? null;
    const delta = prevRank != null && t.rank != null ? prevRank - t.rank : null; // + = improved
    const explained = explainRankMove({ today: t, yesterday: y, delta });

    rows.push({
      scrape_date: t.scrape_date,
      category_id: t.category_id,
      category_label: t.category_label,
      asin: t.asin,
      brand_name: t.brand_name,
      item_name: t.item_name,
      product_url: t.product_url || `https://www.amazon.in/dp/${t.asin}`,
      rank_today: t.rank,
      rank_yesterday: prevRank,
      rank_delta: delta,
      momentum: explained.momentum,
      why: explained.why,
      signals: explained.signals,
      price_today: num(t.standard_price),
      price_yesterday: num(y?.standard_price),
      rating_today: t.rating,
      rating_yesterday: y?.rating ?? null,
      reviews_today: t.review_count,
      reviews_yesterday: y?.review_count ?? null,
      bsr_badge: t.bsr,
      fit_type: t.fit_type,
    });
  }

  // Exited Top-50
  for (const y of yesterdayRows) {
    const key = `${y.category_id}|${y.asin}`;
    if (todayKeys.has(key)) continue;
    rows.push({
      scrape_date: y.scrape_date,
      category_id: y.category_id,
      category_label: y.category_label,
      asin: y.asin,
      brand_name: y.brand_name,
      item_name: y.item_name,
      product_url: y.product_url || `https://www.amazon.in/dp/${y.asin}`,
      rank_today: null,
      rank_yesterday: y.rank,
      rank_delta: null,
      momentum: 'EXITED',
      why: 'Left Top-50 — velocity fell below chart peers. Re-check price, stock, ads.',
      signals: [],
      price_today: null,
      price_yesterday: num(y.standard_price),
      rating_today: null,
      rating_yesterday: y.rating,
      reviews_today: null,
      reviews_yesterday: y.review_count,
      bsr_badge: y.bsr,
      fit_type: y.fit_type,
    });
  }

  const order = {
    RISING_FAST: 0,
    RISING: 1,
    NEW: 2,
    STABLE: 3,
    FALLING: 4,
    FALLING_FAST: 5,
    EXITED: 6,
  };
  rows.sort((a, b) => {
    const c = String(a.category_label || '').localeCompare(String(b.category_label || ''));
    if (c) return c;
    const mo = (order[a.momentum] ?? 9) - (order[b.momentum] ?? 9);
    if (mo) return mo;
    return (a.rank_today || 999) - (b.rank_today || 999);
  });

  return rows;
}

function summarizeMomentum(rows) {
  const s = {
    rising: 0,
    falling: 0,
    new: 0,
    exited: 0,
    stable: 0,
    bigMovers: 0,
  };
  for (const r of rows) {
    if (r.momentum === 'RISING' || r.momentum === 'RISING_FAST') s.rising += 1;
    else if (r.momentum === 'FALLING' || r.momentum === 'FALLING_FAST') s.falling += 1;
    else if (r.momentum === 'NEW') s.new += 1;
    else if (r.momentum === 'EXITED') s.exited += 1;
    else s.stable += 1;
    if (r.momentum === 'RISING_FAST' || r.momentum === 'FALLING_FAST') s.bigMovers += 1;
  }
  return s;
}

module.exports = {
  buildBsrMomentumRows,
  summarizeMomentum,
  explainRankMove,
  parseRating,
  parseReviews,
};
