'use strict';

/**
 * Daily Amazon Top-50 competitive analysis + own-brand watch emails.
 */

const amazonDb = require('../../db/amazonDb');
const logger = require('../../utils/logger');
const {
  sendEmail,
  getAmazonAnalysisRecipients,
  getAmazonBrandRecipients,
} = require('../../utils/notify');
const settings = require('../../utils/settings');
const { buildAmazonTop50Workbook } = require('../../utils/xlsx');
const { isOwnBrand, OWN_BRANDS } = require('./insights');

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

async function loadDayRows(scrapeDate) {
  const { rows } = await amazonDb.query(
    `SELECT
       r.scrape_date, r.category_id, r.rank, r.asin, r.title, r.product_url,
       c.label AS category_label,
       p.brand_name, p.item_name,
       COALESCE(d.standard_price, p.standard_price) AS standard_price,
       COALESCE(d.attributes, p.attributes) AS attributes,
       p.scrape_status
     FROM amazon_top50_ranks r
     JOIN amazon_categories c ON c.id = r.category_id
     LEFT JOIN amazon_products p ON p.asin = r.asin
     LEFT JOIN amazon_product_daily d
       ON d.asin = r.asin AND d.category_id = r.category_id AND d.scrape_date = r.scrape_date
     WHERE r.scrape_date = $1
     ORDER BY c.sort_order, r.rank`,
    [scrapeDate]
  );
  return rows.map((r) => {
    const attrs =
      typeof r.attributes === 'string' ? JSON.parse(r.attributes || '{}') : r.attributes || {};
    return {
      ...r,
      brand_name: r.brand_name || attrs.brand_name || '',
      item_name: r.item_name || r.title || '',
      rating: parseRating(attrs._rating),
      review_count: parseReviews(attrs._review_count),
      bsr: attrs._bsr || null,
      fit_type: attrs._fit_type || null,
      insights: attrs._listing_improvement_notes || [],
      attrs,
    };
  });
}

function prevDate(isoDate) {
  const d = new Date(`${isoDate}T12:00:00+05:30`);
  d.setDate(d.getDate() - 1);
  return d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

/**
 * Build day-over-day competitive analysis.
 */
async function buildDailyAnalysis(scrapeDate) {
  const today = await loadDayRows(scrapeDate);
  const yesterday = await loadDayRows(prevDate(scrapeDate));
  const yMap = new Map(yesterday.map((r) => [`${r.category_id}|${r.asin}`, r]));

  const rankImproved = [];
  const rankDropped = [];
  const ratingImproved = [];
  const ratingDropped = [];
  const newEntrants = [];
  const exited = [];
  const ownBrandsInTop50 = [];
  const strongPerformers = [];

  for (const row of today) {
    const key = `${row.category_id}|${row.asin}`;
    const prev = yMap.get(key);
    if (isOwnBrand(row.brand_name)) {
      ownBrandsInTop50.push(row);
    }
    if (row.rank <= 10) strongPerformers.push(row);

    if (!prev) {
      newEntrants.push(row);
      continue;
    }
    if (prev.rank != null && row.rank != null && row.rank < prev.rank) {
      rankImproved.push({ ...row, prev_rank: prev.rank, delta: prev.rank - row.rank });
    }
    if (prev.rank != null && row.rank != null && row.rank > prev.rank) {
      rankDropped.push({ ...row, prev_rank: prev.rank, delta: row.rank - prev.rank });
    }
    if (prev.rating != null && row.rating != null && row.rating > prev.rating + 0.05) {
      ratingImproved.push({ ...row, prev_rating: prev.rating });
    }
    if (prev.rating != null && row.rating != null && row.rating < prev.rating - 0.05) {
      ratingDropped.push({ ...row, prev_rating: prev.rating });
    }
  }

  const todayKeys = new Set(today.map((r) => `${r.category_id}|${r.asin}`));
  for (const row of yesterday) {
    if (!todayKeys.has(`${row.category_id}|${row.asin}`)) exited.push(row);
  }

  rankImproved.sort((a, b) => b.delta - a.delta);
  rankDropped.sort((a, b) => b.delta - a.delta);

  return {
    scrapeDate,
    prevDate: prevDate(scrapeDate),
    totals: {
      today: today.length,
      yesterday: yesterday.length,
      rankImproved: rankImproved.length,
      rankDropped: rankDropped.length,
      ratingImproved: ratingImproved.length,
      ratingDropped: ratingDropped.length,
      newEntrants: newEntrants.length,
      exited: exited.length,
      ownBrands: ownBrandsInTop50.length,
    },
    rankImproved: rankImproved.slice(0, 25),
    rankDropped: rankDropped.slice(0, 25),
    ratingImproved: ratingImproved.slice(0, 25),
    ratingDropped: ratingDropped.slice(0, 25),
    newEntrants: newEntrants.slice(0, 40),
    exited: exited.slice(0, 40),
    ownBrandsInTop50,
    strongPerformers: strongPerformers.slice(0, 30),
    rows: today,
  };
}

async function brandAlertRecipients() {
  const r = await getAmazonBrandRecipients();
  return r.to;
}

async function analysisRecipients() {
  const r = await getAmazonAnalysisRecipients();
  return r.to;
}

function line(r, extra = '') {
  return `#${r.rank} ${r.asin} | ${r.brand_name || '—'} | ${(r.item_name || '').slice(0, 60)}${extra}`;
}

function buildAnalysisHtml(analysis) {
  const t = analysis.totals;
  const section = (title, rows, fmt) => {
    if (!rows.length) return `<h3>${title}</h3><p>None</p>`;
    return `<h3>${title} (${rows.length})</h3><ul>${rows
      .map((r) => `<li>${fmt(r)}</li>`)
      .join('')}</ul>`;
  };
  return `
  <div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px;color:#111">
    <h2>Amazon Top-50 Competitive Analysis — ${analysis.scrapeDate}</h2>
    <p>Compared vs ${analysis.prevDate}. Own brands watched: ${OWN_BRANDS.join(', ')}</p>
    <p>
      Rank↑ ${t.rankImproved} · Rank↓ ${t.rankDropped} · Rating↑ ${t.ratingImproved} ·
      Rating↓ ${t.ratingDropped} · New ${t.newEntrants} · Exited ${t.exited} ·
      Own brands in Top-50: <strong>${t.ownBrands}</strong>
    </p>
    ${section('Our brands in Top-50', analysis.ownBrandsInTop50, (r) => line(r, ` | ${r.category_label}`))}
    ${section('Rank improved', analysis.rankImproved, (r) => line(r, ` | was #${r.prev_rank} (↑${r.delta})`))}
    ${section('Rank dropped', analysis.rankDropped, (r) => line(r, ` | was #${r.prev_rank} (↓${r.delta})`))}
    ${section('Rating improved', analysis.ratingImproved, (r) => line(r, ` | ${r.prev_rating} → ${r.rating}`))}
    ${section('Rating reduced', analysis.ratingDropped, (r) => line(r, ` | ${r.prev_rating} → ${r.rating}`))}
    ${section('New entrants', analysis.newEntrants, (r) => line(r))}
    ${section('Exited Top-50', analysis.exited, (r) => line(r))}
    <p style="color:#666">Full RankReady Excel attached. Use competitor Fit Type / Material / Style / Sleeve / Bottom fields to upgrade our listings.</p>
  </div>`;
}

async function persistAnalysis(analysis) {
  await amazonDb.query(
    `INSERT INTO amazon_daily_analysis (scrape_date, summary, payload, created_at)
     VALUES ($1, $2::jsonb, $3::jsonb, now())
     ON CONFLICT (scrape_date) DO UPDATE SET
       summary = EXCLUDED.summary,
       payload = EXCLUDED.payload,
       created_at = now()`,
    [
      analysis.scrapeDate,
      JSON.stringify(analysis.totals),
      JSON.stringify({
        rankImproved: analysis.rankImproved,
        rankDropped: analysis.rankDropped,
        ratingImproved: analysis.ratingImproved,
        ratingDropped: analysis.ratingDropped,
        newEntrants: analysis.newEntrants.map((r) => ({
          asin: r.asin,
          rank: r.rank,
          brand: r.brand_name,
          category_id: r.category_id,
        })),
        exited: analysis.exited.map((r) => ({
          asin: r.asin,
          rank: r.rank,
          brand: r.brand_name,
          category_id: r.category_id,
        })),
        ownBrandsInTop50: analysis.ownBrandsInTop50.map((r) => ({
          asin: r.asin,
          rank: r.rank,
          brand: r.brand_name,
          category_id: r.category_id,
          title: r.item_name,
        })),
      }),
    ]
  );
}

async function sendBrandWatchEmail(ownHits, scrapeDate) {
  const enabled = (await settings.getSetting('amazon_brand_alerts_enabled')) !== 'false';
  if (!enabled) {
    logger.info('Amazon own-brand alert skipped (disabled in settings)');
    return { sent: false, reason: 'disabled' };
  }
  if (!ownHits.length) return { sent: false, reason: 'none' };
  const recipients = await getAmazonBrandRecipients();
  const to = recipients.to;
  if (!to.length) {
    logger.warn('Amazon own-brand alert skipped (no recipients)');
    return { sent: false, reason: 'no_recipients' };
  }
  const lines = ownHits.map(
    (r) =>
      `• #${r.rank} ${r.brand_name} — ${r.asin} — ${r.category_label}\n  ${(r.item_name || '').slice(0, 100)}\n  https://www.amazon.in/dp/${r.asin}`
  );
  const subject = `[Amazon Top-50] Our brand(s) in ranking — ${scrapeDate} (${ownHits.length})`;
  const text = `Good news — our brand(s) appear in Amazon Top-50 for ${scrapeDate}.\n\nWatched brands: ${OWN_BRANDS.join(', ')}\n\n${lines.join('\n\n')}\n`;
  const html = `<h2>Our brand(s) in Amazon Top-50</h2><p>${scrapeDate}</p><pre style="font-family:inherit">${lines.join('\n\n')}</pre>`;
  const sent = await sendEmail({
    kind: 'AMAZON_BRAND_WATCH',
    to,
    cc: recipients.cc,
    bcc: recipients.bcc,
    subject,
    text,
    html,
  });
  logger.info({ sent, count: ownHits.length, to }, 'Amazon own-brand alert emailed');
  return { sent, count: ownHits.length };
}

async function sendAnalysisEmail(analysis) {
  const enabled = (await settings.getSetting('amazon_analysis_alerts_enabled')) !== 'false';
  if (!enabled) {
    logger.info('Amazon daily analysis alert skipped (disabled in settings)');
    return { sent: false, reason: 'disabled' };
  }
  const recipients = await getAmazonAnalysisRecipients();
  const to = recipients.to;
  if (!to.length) {
    logger.warn('Amazon daily analysis alert skipped (no recipients)');
    return { sent: false, reason: 'no_recipients' };
  }
  let attachments = [];
  try {
    const buffer = await buildAmazonTop50Workbook({
      scrapeDate: analysis.scrapeDate,
      rows: analysis.rows,
      title: `Amazon Top-50 RankReady — ${analysis.scrapeDate}`,
    });
    attachments = [
      {
        filename: `amazon-top50-analysis-${analysis.scrapeDate}.xlsx`,
        content: Buffer.from(buffer),
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      },
    ];
  } catch (err) {
    logger.warn({ err: err.message }, 'Amazon analysis Excel attach failed');
  }

  const subject = `[Amazon Top-50] Daily competitive analysis — ${analysis.scrapeDate}`;
  const text = `Amazon Top-50 analysis ${analysis.scrapeDate} vs ${analysis.prevDate}
Totals: ${JSON.stringify(analysis.totals)}
Own brands in Top-50: ${analysis.ownBrandsInTop50.map((r) => `${r.brand_name}#${r.rank}`).join(', ') || 'none'}
`;
  const sent = await sendEmail({
    kind: 'AMAZON_DAILY_ANALYSIS',
    to,
    cc: recipients.cc,
    bcc: recipients.bcc,
    subject,
    text,
    html: buildAnalysisHtml(analysis),
    attachments,
  });
  logger.info({ sent, to }, 'Amazon daily analysis emailed');
  return { sent };
}

/**
 * Run after a successful Top-50 scrape.
 */
async function runPostScrapeAnalysis(scrapeDate) {
  await amazonDb.ensureSchema();
  const analysis = await buildDailyAnalysis(scrapeDate);
  await persistAnalysis(analysis);

  const brandMail = await sendBrandWatchEmail(analysis.ownBrandsInTop50, scrapeDate);
  const analysisMail = await sendAnalysisEmail(analysis);

  return {
    totals: analysis.totals,
    brandMail,
    analysisMail,
    ownBrands: analysis.ownBrandsInTop50.length,
  };
}

module.exports = {
  buildDailyAnalysis,
  runPostScrapeAnalysis,
  brandAlertRecipients,
  OWN_BRANDS,
  loadDayRows,
  prevDate,
};
