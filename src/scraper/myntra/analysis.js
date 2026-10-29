'use strict';

const myntraDb = require('../../db/myntraDb');
const logger = require('../../utils/logger');
const {
  sendEmail,
  parseEmailList,
  escapeHtml,
  getMyntraReportRecipients,
} = require('../../utils/notify');
const settings = require('../../utils/settings');
const { buildMyntraReportWorkbook } = require('../../utils/xlsx');

const DEFAULT_WEEKLY_TO = ['Nidhi@vbexports.co.in', 'vaibhav@vbexports.co.in'];
const DEFAULT_WEEKLY_CC = ['returnorders@vbexports.co.in', 'listings@vbexports.co.in'];

function todayIst() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

function addDays(isoDate, days) {
  const d = new Date(`${isoDate}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function dateOnly(value) {
  if (!value) return null;
  if (typeof value === 'string') return value.slice(0, 10);
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

function numberOrNull(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function keyOf(row) {
  return `${row.category_id || 'manual'}:${row.product_id}`;
}

function movementRow(current, previous, extras = {}) {
  const priceToday = numberOrNull(current.price);
  const pricePrevious = previous ? numberOrNull(previous.price) : null;
  const rankToday = numberOrNull(current.rank);
  const rankPrevious = previous ? numberOrNull(previous.rank) : null;
  const ratingToday = numberOrNull(current.rating);
  const ratingPrevious = previous ? numberOrNull(previous.rating) : null;
  const ratingCountToday = numberOrNull(current.rating_count);
  const ratingCountPrevious = previous ? numberOrNull(previous.rating_count) : null;
  return {
    category_id: current.category_id || previous?.category_id || 'manual',
    category_label: current.category_label || previous?.category_label || current.category_id || 'manual',
    product_id: current.product_id || previous?.product_id,
    product_code: current.product_code || previous?.product_code || String(current.product_id || previous?.product_id || ''),
    brand: current.brand || previous?.brand || '',
    product_name: current.product_name || previous?.product_name || '',
    product_url: current.product_url || previous?.product_url || '',
    seller_name: current.seller_name || previous?.seller_name || '',
    image_url: current.image_url || previous?.image_url || '',
    rank_today: rankToday,
    rank_previous: rankPrevious,
    rank_delta: rankPrevious != null && rankToday != null ? rankPrevious - rankToday : null,
    price_today: priceToday,
    price_previous: pricePrevious,
    price_delta: priceToday != null && pricePrevious != null ? priceToday - pricePrevious : null,
    rating_today: ratingToday,
    rating_previous: ratingPrevious,
    rating_delta: ratingToday != null && ratingPrevious != null ? ratingToday - ratingPrevious : null,
    rating_count_today: ratingCountToday,
    rating_count_previous: ratingCountPrevious,
    rating_count_delta:
      ratingCountToday != null && ratingCountPrevious != null ? ratingCountToday - ratingCountPrevious : null,
    ...extras,
  };
}

async function resolveReportDate(reportDate, categoryId) {
  const requested = dateOnly(reportDate) || todayIst();
  const params = [requested];
  let where = `scrape_date <= $1::date`;
  if (categoryId) {
    params.push(categoryId);
    where += ` AND category_id = $${params.length}`;
  }
  const { rows } = await myntraDb.query(
    `SELECT MAX(scrape_date)::text AS d FROM myntra_product_daily WHERE ${where}`,
    params
  );
  return rows[0]?.d || requested;
}

async function previousDate(reportDate, categoryId) {
  const params = [reportDate];
  let where = `scrape_date < $1::date`;
  if (categoryId) {
    params.push(categoryId);
    where += ` AND category_id = $${params.length}`;
  }
  const { rows } = await myntraDb.query(
    `SELECT MAX(scrape_date)::text AS d FROM myntra_product_daily WHERE ${where}`,
    params
  );
  return rows[0]?.d || null;
}

async function loadDayRows(reportDate, categoryId = '') {
  const params = [reportDate];
  let where = `d.scrape_date = $1::date`;
  if (categoryId) {
    params.push(categoryId);
    where += ` AND d.category_id = $${params.length}`;
  }
  const { rows } = await myntraDb.query(
    `SELECT
       d.scrape_date::text AS scrape_date,
       d.category_id,
       COALESCE(c.label, d.category_id) AS category_label,
       d.page_no,
       d.rank,
       d.price,
       d.mrp,
       d.rating,
       d.rating_count,
       d.attributes,
       d.scraped_at,
       p.product_id,
       p.product_code,
       p.brand,
       p.product_name,
       p.description,
       p.material_care,
       p.size_fit,
       p.discount_percent,
       p.discount_label,
       p.reviews_count,
       p.seller_name,
       p.manufacturer,
       p.country_of_origin,
       p.gender,
       p.master_category,
       p.sub_category,
       p.article_type,
       p.base_colour,
       p.primary_colour,
       p.images,
       p.search_image,
       p.specifications,
       p.product_details,
       p.sizes,
       p.colours,
       p.product_url,
       p.scrape_status,
       p.scrape_error,
       CASE
         WHEN jsonb_typeof(p.images) = 'array' AND jsonb_array_length(p.images) > 0 THEN p.images->>0
         ELSE p.search_image
       END AS image_url
     FROM myntra_product_daily d
     LEFT JOIN myntra_categories c ON c.id = d.category_id
     LEFT JOIN myntra_products p ON p.product_id = d.product_id
     WHERE ${where}
     ORDER BY c.sort_order NULLS LAST, d.category_id, d.rank NULLS LAST, d.product_id`,
    params
  );
  return rows;
}

async function loadWeeklyTrend({ reportDate, periodStart, categoryId = '' }) {
  const params = [periodStart, reportDate];
  let where = `d.scrape_date BETWEEN $1::date AND $2::date`;
  if (categoryId) {
    params.push(categoryId);
    where += ` AND d.category_id = $${params.length}`;
  }
  const { rows } = await myntraDb.query(
    `SELECT
       d.scrape_date::text AS scrape_date,
       d.category_id,
       COALESCE(c.label, d.category_id) AS category_label,
       COUNT(DISTINCT d.product_id)::int AS products,
       ROUND(AVG(d.price), 2) AS avg_price,
       ROUND(AVG(d.rating), 2) AS avg_rating,
       ROUND(AVG(d.rating_count), 2) AS avg_rating_count,
       MIN(d.rank)::int AS best_rank,
       MAX(d.scraped_at) AS last_scraped_at
     FROM myntra_product_daily d
     LEFT JOIN myntra_categories c ON c.id = d.category_id
     WHERE ${where}
     GROUP BY d.scrape_date, d.category_id, c.label, c.sort_order
     ORDER BY d.scrape_date DESC, c.sort_order NULLS LAST, d.category_id`,
    params
  );
  return rows;
}

function summarizeCategories(rows) {
  const map = new Map();
  for (const row of rows) {
    const id = row.category_id || 'manual';
    if (!map.has(id)) {
      map.set(id, {
        category_id: id,
        category_label: row.category_label || id,
        products: 0,
        avg_price: 0,
        avg_rating: 0,
        rating_rows: 0,
      });
    }
    const entry = map.get(id);
    entry.products += 1;
    const price = numberOrNull(row.price);
    if (price != null) entry.avg_price += price;
    const rating = numberOrNull(row.rating);
    if (rating != null) {
      entry.avg_rating += rating;
      entry.rating_rows += 1;
    }
  }
  return Array.from(map.values()).map((entry) => ({
    ...entry,
    avg_price: entry.products ? Number((entry.avg_price / entry.products).toFixed(2)) : null,
    avg_rating: entry.rating_rows ? Number((entry.avg_rating / entry.rating_rows).toFixed(2)) : null,
  }));
}

function buildMovements(currentRows, previousRows) {
  const prevMap = new Map(previousRows.map((row) => [keyOf(row), row]));
  const currMap = new Map(currentRows.map((row) => [keyOf(row), row]));

  const rankImproved = [];
  const rankReduced = [];
  const priceReduced = [];
  const priceIncreased = [];
  const ratingImproved = [];
  const ratingReduced = [];
  const newProducts = [];
  const missingProducts = [];

  for (const current of currentRows) {
    const prev = prevMap.get(keyOf(current));
    if (!prev) {
      newProducts.push(movementRow(current, null, { movement: 'NEW' }));
      continue;
    }

    const row = movementRow(current, prev);
    if (row.rank_delta != null && row.rank_delta > 0) {
      rankImproved.push({ ...row, movement: 'RANK_IMPROVED' });
    } else if (row.rank_delta != null && row.rank_delta < 0) {
      rankReduced.push({ ...row, movement: 'RANK_REDUCED' });
    }

    if (row.price_delta != null && row.price_delta < 0) {
      priceReduced.push({ ...row, movement: 'PRICE_REDUCED' });
    } else if (row.price_delta != null && row.price_delta > 0) {
      priceIncreased.push({ ...row, movement: 'PRICE_INCREASED' });
    }

    if (row.rating_delta != null && row.rating_delta >= 0.05) {
      ratingImproved.push({ ...row, movement: 'RATING_IMPROVED' });
    } else if (row.rating_delta != null && row.rating_delta <= -0.05) {
      ratingReduced.push({ ...row, movement: 'RATING_REDUCED' });
    }
  }

  for (const previous of previousRows) {
    if (!currMap.has(keyOf(previous))) {
      missingProducts.push(movementRow({}, previous, { movement: 'MISSING_TODAY' }));
    }
  }

  rankImproved.sort((a, b) => (b.rank_delta || 0) - (a.rank_delta || 0));
  rankReduced.sort((a, b) => (a.rank_delta || 0) - (b.rank_delta || 0));
  priceReduced.sort((a, b) => (a.price_delta || 0) - (b.price_delta || 0));
  priceIncreased.sort((a, b) => (b.price_delta || 0) - (a.price_delta || 0));
  ratingImproved.sort((a, b) => (b.rating_delta || 0) - (a.rating_delta || 0));
  ratingReduced.sort((a, b) => (a.rating_delta || 0) - (b.rating_delta || 0));

  return {
    rankImproved,
    rankReduced,
    priceReduced,
    priceIncreased,
    ratingImproved,
    ratingReduced,
    newProducts,
    missingProducts,
  };
}

async function buildMyntraAnalysis({ reportDate = null, categoryId = '' } = {}) {
  await myntraDb.ensureSchema();
  const date = await resolveReportDate(reportDate, categoryId);
  const prev = await previousDate(date, categoryId);
  const periodStart = addDays(date, -6);
  const [currentRows, previousRows, trendRows] = await Promise.all([
    loadDayRows(date, categoryId),
    prev ? loadDayRows(prev, categoryId) : Promise.resolve([]),
    loadWeeklyTrend({ reportDate: date, periodStart, categoryId }),
  ]);
  const movements = buildMovements(currentRows, previousRows);
  const categorySummary = summarizeCategories(currentRows);
  const summary = {
    reportDate: date,
    previousDate: prev,
    periodStart,
    periodEnd: date,
    categoryId: categoryId || '',
    categories: categorySummary.length,
    currentProducts: currentRows.length,
    previousProducts: previousRows.length,
    rankImproved: movements.rankImproved.length,
    rankReduced: movements.rankReduced.length,
    priceReduced: movements.priceReduced.length,
    priceIncreased: movements.priceIncreased.length,
    ratingImproved: movements.ratingImproved.length,
    ratingReduced: movements.ratingReduced.length,
    newProducts: movements.newProducts.length,
    missingProducts: movements.missingProducts.length,
  };

  return {
    reportDate: date,
    previousDate: prev,
    periodStart,
    periodEnd: date,
    categoryId: categoryId || '',
    summary,
    categorySummary,
    trendRows,
    currentRows,
    previousRows,
    ...movements,
  };
}

async function myntraReportRecipients() {
  const r = await getMyntraReportRecipients();
  return { to: r.to, cc: r.cc, bcc: r.bcc };
}

function isMondayIst(now = new Date()) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Kolkata',
    weekday: 'short',
  }).format(now) === 'Mon';
}

function formatInr(value) {
  if (value == null || Number.isNaN(Number(value))) return '-';
  return `Rs ${Number(value).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
}

function topRowsHtml(title, rows, valueLabel, valueFn) {
  if (!rows.length) {
    return `<p style="margin:8px 0;color:#64748B">${escapeHtml(title)}: no movement detected.</p>`;
  }
  const body = rows
    .slice(0, 12)
    .map(
      (r) => `<tr>
        <td style="padding:8px;border-bottom:1px solid #E2E8F0">${escapeHtml(r.category_label)}</td>
        <td style="padding:8px;border-bottom:1px solid #E2E8F0;font-family:Consolas,monospace">${escapeHtml(r.product_code)}</td>
        <td style="padding:8px;border-bottom:1px solid #E2E8F0">${escapeHtml(r.brand || '')}</td>
        <td style="padding:8px;border-bottom:1px solid #E2E8F0">${escapeHtml(String(r.product_name || '').slice(0, 80))}</td>
        <td style="padding:8px;border-bottom:1px solid #E2E8F0;text-align:right;font-weight:700">${escapeHtml(valueFn(r))}</td>
      </tr>`
    )
    .join('');
  return `
    <h3 style="margin:18px 0 8px;font-size:15px;color:#0F172A">${escapeHtml(title)}</h3>
    <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;font-size:13px;border:1px solid #E2E8F0">
      <thead><tr style="background:#F8FAFC;text-align:left">
        <th style="padding:8px">Category</th><th style="padding:8px">Code</th><th style="padding:8px">Brand</th><th style="padding:8px">Product</th><th style="padding:8px;text-align:right">${escapeHtml(valueLabel)}</th>
      </tr></thead>
      <tbody>${body}</tbody>
    </table>`;
}

function buildMyntraReportHtml(analysis, filename) {
  const s = analysis.summary || {};
  const card = (label, value, color) => `
    <td style="width:25%;padding:5px">
      <div style="border:1px solid #E2E8F0;border-radius:10px;padding:12px;background:${color || '#FFFFFF'}">
        <div style="font-size:11px;color:#64748B;text-transform:uppercase;font-weight:700">${escapeHtml(label)}</div>
        <div style="font-size:24px;font-weight:800;color:#0F172A;margin-top:3px">${escapeHtml(String(value || 0))}</div>
      </div>
    </td>`;

  return `<!DOCTYPE html>
<html lang="en">
<body style="margin:0;background:#F1F5F9;padding:24px 12px">
  <div style="font-family:Segoe UI,Arial,sans-serif;max-width:920px;margin:0 auto;color:#0F172A">
    <div style="background:#fff;border:1px solid #E2E8F0;border-radius:14px;overflow:hidden">
      <div style="background:linear-gradient(135deg,#FF3F6C,#9333EA);padding:22px;color:#fff">
        <div style="font-size:12px;letter-spacing:.08em;text-transform:uppercase;font-weight:700">Scraper · Myntra</div>
        <h1 style="margin:6px 0 4px;font-size:22px">Weekly Product Movement Report</h1>
        <p style="margin:0;font-size:14px;opacity:.92">${escapeHtml(s.periodStart)} to ${escapeHtml(s.periodEnd)} · compared with ${escapeHtml(s.previousDate || 'previous scrape not available')}</p>
      </div>
      <div style="padding:20px 22px">
        <p style="margin:0 0 14px;line-height:1.5;color:#475569">
          Hello team,<br />
          Myntra selected-category scrape is complete. Please find the movement summary below.
          Full downloadable workbook is attached as <strong>${escapeHtml(filename)}</strong>.
        </p>
        <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;margin-bottom:10px"><tr>
          ${card('Products today', s.currentProducts, '#F8FAFC')}
          ${card('Rank improved', s.rankImproved, '#ECFDF5')}
          ${card('Rank reduced', s.rankReduced, '#FEF2F2')}
          ${card('New products', s.newProducts, '#EFF6FF')}
        </tr></table>
        <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;margin-bottom:10px"><tr>
          ${card('Price reduced', s.priceReduced, '#F0FDFA')}
          ${card('Price increased', s.priceIncreased, '#FFF7ED')}
          ${card('Rating improved', s.ratingImproved, '#EEF2FF')}
          ${card('Missing today', s.missingProducts, '#F8FAFC')}
        </tr></table>
        ${topRowsHtml('Top rank improved product codes', analysis.rankImproved, 'Rank gain', (r) => `+${r.rank_delta}`)}
        ${topRowsHtml('Top rank reduced product codes', analysis.rankReduced, 'Rank loss', (r) => String(r.rank_delta))}
        ${topRowsHtml('Biggest price reductions', analysis.priceReduced, 'Price change', (r) => formatInr(r.price_delta))}
        ${topRowsHtml('Biggest price increases', analysis.priceIncreased, 'Price change', (r) => `+${formatInr(r.price_delta)}`)}
      </div>
      <div style="background:#F8FAFC;border-top:1px solid #E2E8F0;padding:14px 22px;color:#64748B;font-size:12px;line-height:1.45">
        This automated report is generated after the Myntra category scrape. Reports and raw products are kept for 90 days by default.
      </div>
    </div>
  </div>
</body>
</html>`;
}

async function storeAnalysisReport({
  analysis,
  reportType = 'weekly',
  subject,
  recipients = [],
  cc = [],
  emailStatus = 'generated',
}) {
  const { rows } = await myntraDb.query(
    `INSERT INTO myntra_analysis_reports (
       report_type, report_date, period_start, period_end, category_id, subject,
       recipients, cc, summary, payload, email_status, sent_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9::jsonb,$10::jsonb,$11,
       CASE WHEN $11 IN ('queued','sent','accepted') THEN now() ELSE NULL END)
     RETURNING id`,
    [
      reportType,
      analysis.reportDate,
      analysis.periodStart,
      analysis.periodEnd,
      analysis.categoryId || null,
      subject || null,
      JSON.stringify(recipients || []),
      JSON.stringify(cc || []),
      JSON.stringify(analysis.summary || {}),
      JSON.stringify({
        categorySummary: analysis.categorySummary || [],
        trendRows: analysis.trendRows || [],
        rankImproved: analysis.rankImproved || [],
        rankReduced: analysis.rankReduced || [],
        priceReduced: analysis.priceReduced || [],
        priceIncreased: analysis.priceIncreased || [],
        ratingImproved: analysis.ratingImproved || [],
        ratingReduced: analysis.ratingReduced || [],
        newProducts: analysis.newProducts || [],
        missingProducts: analysis.missingProducts || [],
      }),
      emailStatus,
    ]
  );
  return rows[0]?.id || null;
}

async function maybeSendMyntraWeeklyReport({ reportDate = null, categoryId = '', force = false, jobId = null } = {}) {
  await myntraDb.ensureSchema();
  const alertEnabled = await settings.getSetting('myntra_weekly_alerts_enabled');
  if (alertEnabled === 'false' || String(process.env.MYNTRA_WEEKLY_EMAIL_ENABLED || 'true').toLowerCase() === 'false') {
    return { sent: false, reason: 'myntra_weekly_alerts_enabled=false' };
  }
  if (!force && !isMondayIst()) {
    return { sent: false, reason: 'today is not Monday in IST' };
  }

  const analysis = await buildMyntraAnalysis({ reportDate, categoryId });
  if (!analysis.currentRows.length) return { sent: false, reason: 'no Myntra scrape rows available' };

  if (!force) {
    const { rows: existing } = await myntraDb.query(
      `SELECT id FROM myntra_analysis_reports
       WHERE report_type = 'weekly'
         AND report_date = $1::date
         AND COALESCE(category_id, '') = COALESCE($2, '')
         AND email_status IN ('queued','sent','accepted')
       LIMIT 1`,
      [analysis.reportDate, categoryId || null]
    );
    if (existing[0]) return { sent: false, reason: `weekly report already queued (#${existing[0].id})` };
  }

  const { to, cc, bcc } = await myntraReportRecipients();
  if (!to.length) return { sent: false, reason: 'no Myntra report recipients configured' };
  const filename = `myntra-weekly-report-${analysis.reportDate}.xlsx`;
  const workbook = await buildMyntraReportWorkbook(analysis);
  const subject = `Myntra weekly product movement report - ${analysis.reportDate}`;
  const html = buildMyntraReportHtml(analysis, filename);
  const text = [
    `Myntra Weekly Product Movement Report - ${analysis.reportDate}`,
    `Compared with: ${analysis.previousDate || 'previous scrape not available'}`,
    `Products today: ${analysis.summary.currentProducts}`,
    `Rank improved: ${analysis.summary.rankImproved}`,
    `Rank reduced: ${analysis.summary.rankReduced}`,
    `Price reduced: ${analysis.summary.priceReduced}`,
    `Price increased: ${analysis.summary.priceIncreased}`,
    `New products: ${analysis.summary.newProducts}`,
    `Missing today: ${analysis.summary.missingProducts}`,
    '',
    'Full workbook is attached.',
  ].join('\n');

  const sent = await sendEmail({
    kind: 'MYNTRA_WEEKLY_REPORT',
    to,
    cc,
    bcc,
    subject,
    text,
    html,
    attachments: [
      {
        filename,
        content: Buffer.from(workbook),
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      },
    ],
  });
  const reportId = await storeAnalysisReport({
    analysis,
    reportType: 'weekly',
    subject,
    recipients: to,
    cc,
    emailStatus: sent ? 'queued' : 'failed',
  });
  logger.info({ sent, reportId, jobId, to: to.length, cc: cc.length }, 'Myntra weekly report processed');
  return { sent, reportId, analysis };
}

module.exports = {
  DEFAULT_WEEKLY_TO,
  DEFAULT_WEEKLY_CC,
  addDays,
  buildMyntraAnalysis,
  buildMyntraReportHtml,
  isMondayIst,
  loadDayRows,
  maybeSendMyntraWeeklyReport,
  myntraReportRecipients,
  previousDate,
  storeAnalysisReport,
};
