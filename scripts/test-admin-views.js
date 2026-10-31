'use strict';

const assert = require('assert');
const path = require('path');
const ejs = require('ejs');

process.env.DATABASE_URL ||= 'postgresql://test:test@127.0.0.1:5432/test';
process.env.FLIPKART_EMAIL ||= 'test@example.com';
process.env.FLIPKART_PASSWORD ||= 'test-password';
process.env.SESSION_SECRET = 'test-session-secret-with-more-than-32-characters';

const access = require('../src/utils/access');
const nav = require('../src/config/marketplaces');
const auth = require('../src/utils/auth');
const { extractProviderMessage } = require('../src/utils/emailActivity');

const views = path.join(__dirname, '..', 'src', 'views');
const user = {
  id: 1,
  name: 'Admin User',
  email: 'admin@example.com',
  role: 'admin',
  neon_user_id: 'neon-1',
  access: access.adminAccess(),
  created_at: new Date(),
  last_login_at: new Date(),
};

const base = {
  title: 'Test',
  isAuthenticated: true,
  currentUser: user,
  currentPath: '/',
  hideSidebar: false,
  flipkartEmail: 'seller@example.com',
  platform: nav.PLATFORM,
  marketplaces: nav.MARKETPLACES,
  globalNav: nav.GLOBAL_NAV,
  pathMatches: nav.pathMatches,
  isNavActive: nav.isNavActive,
  marketplaceOpenByDefault: nav.marketplaceOpenByDefault,
};

function render(view, locals) {
  return ejs.renderFile(path.join(views, `${view}.ejs`), { ...base, ...locals });
}

async function main() {
  const fmtDate = (date) => (date ? new Date(date).toISOString() : '—');
  const usersHtml = await render('admin-users', {
    title: 'User access',
    currentPath: '/admin/users',
    users: [user],
    notice: null,
    error: null,
    allMarketplaces: access.ALL_MARKETPLACES,
    marketplaceLabels: access.MARKETPLACE_LABELS,
    allPanels: Object.keys(access.ALL_PANELS),
    panelLabels: access.PANEL_LABELS,
    panelGroups: access.PANEL_GROUPS,
    roleMeta: access.ROLE_META,
    roleDefaults: {
      admin: access.adminAccess(),
      member: access.memberAccess(),
      viewer: access.viewerAccess(),
    },
    fmtDate,
  });
  assert.match(usersHtml, /Users &amp; access/);
  assert.match(usersHtml, /Email Activity/);

  const healthHtml = await render('health', {
    title: 'Health',
    currentPath: '/health',
    fmtDate,
    health: {
      overallStatus: 'attention',
      warnings: ['Test warning'],
      resources: { availableMb: 6200, totalMb: 8192, usedMb: 1992, diskFreeMb: 32000, loadAvg: [0.3] },
      server: { ramUsedPercent: 24, uptimeSeconds: 7200, nodeVersion: 'v20.0.0', environment: 'test' },
      databases: { app: 'ok', office: 'not_configured', offerDb: 'local', priceDb: 'local' },
      schedules: { offers: '0 9 * * *', prices: '0 11 * * *', recalls: '0 23 * * *', myntra: '30 7 * * *', priceWorkers: '4', tz: 'Asia/Kolkata' },
      seller: { email: 'seller@example.com', updatedAt: new Date() },
      today: { offer: null, price: null, recall: null, myntra: null, uniqueListings: 100, pricedToday: 90, problemJobs: 0 },
      recentAlerts: [],
      email: { provider: { effective: 'mailgun' }, stats: { total_24h: 2, delivered_24h: 1, failed_24h: 1 } },
    },
  });
  assert.match(healthHtml, /System health/);
  assert.match(healthHtml, /Flipkart recall files/);
  assert.doesNotMatch(healthHtml, /postgresql:\/\//);

  const emailHtml = await render('email-activity', {
    title: 'Email activity',
    currentPath: '/admin/email-activity',
    fmtDate,
    filters: { provider: '', status: '', search: '' },
    provider: { effective: 'mailgun', mailerSendConfigured: true, from: 'sender@example.com', note: '' },
    report: {
      schemaReady: true,
      items: [{ id: 1, provider: 'mailgun', message_id: 'message-1', kind: 'TEST', subject: 'Test mail', recipients: ['one@example.com'], attachment_names: [], status: 'accepted', created_at: new Date(), provider_created_at: null, error_message: null }],
      stats: { total_24h: 1, in_progress_24h: 1, delivered_24h: 0, failed_24h: 0 },
      total: 1,
      page: 1,
      pages: 1,
      lastSyncAt: null,
    },
    notice: null,
    error: null,
  });
  assert.match(emailHtml, /Delivery history/);

  const recallHtml = await render('recalls-live', {
    title: 'Recall Files',
    currentPath: '/recalls/live',
    fmtDate,
    isAdmin: true,
    jobs: [{
      id: 1,
      status: 'success',
      processed: 1,
      total_recalls: 1,
      skipped: 0,
      appended_rows: 11,
      triggered_by: 'test',
      started_at: new Date(),
    }],
    activeRecallJob: null,
    stats: { total_candidates: 1, appended_recalls: 1, detail_rows: 11, seen_today: 1 },
    candidates: [{
      recall_id: 'SP_3583863',
      warehouse_id: 'sanpka 01',
      current_status: 'COMPLETED',
      action_date: new Date('2026-02-17T12:00:00'),
      detail_rows: 11,
      appended_rows: 11,
      sheet_appended_at: new Date(),
      skip_reason: null,
      error_message: null,
    }],
    details: [{
      recall_id: 'SP_3583863',
      warehouse_id: 'sanpka 01',
      product_name: 'Youthnic Women Kurta',
      fsn: 'ETHGMWCHWPEQVQ7D',
      sku_id: 'SKU-1',
      requested_quantity: 1,
      dispatched_quantity: 1,
      delivered_quantity: 0,
      order_id: 'OD1',
      return_id: '3583863',
      appended_at: new Date(),
    }],
    sheet: {
      enabled: true,
      spreadsheetId: 'sheet-1',
      sheetName: 'Flipkart',
      clientEmail: 'service@example.iam.gserviceaccount.com',
      cronExpr: '0 23 * * *',
      tz: 'Asia/Kolkata',
      statuses: ['PL_DISPATCHED', 'READY_FOR_PICK_UP', 'COMPLETED'],
    },
  });
  assert.match(recallHtml, /Flipkart recall files/);
  assert.match(recallHtml, /SP_3583863/);

  const myntraScrapeHtml = await render('myntra-scrape', {
    title: 'Myntra Scrape',
    currentPath: '/myntra/scrape',
    categories: [{
      id: 'kurta-set',
      label: 'Kurta Set',
      listing_url: 'https://www.myntra.com/kurta-set-for-woman',
      enabled: true,
      max_pages: 10,
      max_products: 500,
      delay_ms: 1000,
      sort_order: 1,
    }],
    activeJob: null,
    jobs: [{
      id: 1,
      status: 'completed',
      category_ids: ['kurta-set'],
      category_id: 'kurta-set',
      mode: 'category',
      processed: 3,
      total: 3,
      ok_count: 3,
      fail_count: 0,
      max_pages: 1,
      started_at: new Date(),
    }],
    products: [{
      product_id: 39187946,
      brand: 'Sangria',
      product_name: 'Sangria Embroidered Round Neck Kurta & Palazzos',
      price: 1722,
      mrp: 6399,
      rating: 4.3,
      rating_count: 871,
      seller_name: 'K V S FAB',
      product_url: 'https://www.myntra.com/kurta-sets/sangria/sample/39187946/buy',
      last_scraped_at: new Date(),
      scrape_status: 'ok',
      category_label: 'Kurta Set',
      category_id: 'kurta-set',
      rank: 1,
    }],
    weeklyTo: 'Nidhi@vbexports.co.in, vaibhav@vbexports.co.in',
    weeklyCc: 'returnorders@vbexports.co.in, listings@vbexports.co.in',
    cronExpr: '30 7 * * *',
    retentionDays: 90,
    fmtDate,
  });
  assert.match(myntraScrapeHtml, /Myntra selected-category scrape/);
  assert.match(myntraScrapeHtml, /39187946/);

  const analysis = {
    reportDate: '2026-08-10',
    previousDate: '2026-08-09',
    periodStart: '2026-08-04',
    periodEnd: '2026-08-10',
    summary: {
      currentProducts: 1,
      previousProducts: 1,
      rankImproved: 1,
      rankReduced: 0,
      priceReduced: 0,
      priceIncreased: 0,
      ratingImproved: 0,
      ratingReduced: 0,
      newProducts: 0,
      missingProducts: 0,
      previousDate: '2026-08-09',
    },
    rankImproved: [{
      product_code: '39187946',
      brand: 'Sangria',
      rank_previous: 7,
      rank_today: 3,
      rank_delta: 4,
    }],
    rankReduced: [],
    priceReduced: [],
    priceIncreased: [],
  };
  const myntraReportsHtml = await render('myntra-reports', {
    title: 'Myntra Reports',
    currentPath: '/myntra/reports',
    search: '',
    date: '2026-08-10',
    categoryId: '',
    categories: [{ id: 'kurta-set', label: 'Kurta Set' }],
    summary: analysis.summary,
    analysis,
    reportHistory: [],
    rows: [{
      category_id: 'kurta-set',
      category_label: 'Kurta Set',
      rank: 3,
      product_id: 39187946,
      product_code: '39187946',
      brand: 'Sangria',
      product_name: 'Sangria Embroidered Round Neck Kurta & Palazzos',
      description: 'Red Kurta Round neck',
      material_care: 'Top Fabric: Georgette',
      size_fit: 'The model is wearing size S',
      price: 1722,
      mrp: 6399,
      discount_percent: 73,
      discount_label: '(73% OFF)',
      rating: 4.3,
      rating_count: 871,
      reviews_count: 137,
      seller_name: 'K V S FAB',
      manufacturer: 'Kvsfab',
      country_of_origin: 'India',
      gender: 'Women',
      master_category: 'Apparel',
      sub_category: 'Indian Wear',
      article_type: 'Kurta Sets',
      base_colour: 'Orange',
      primary_colour: 'Orange',
      images: ['https://assets.myntassets.com/assets/images/sample.jpg'],
      specifications: { Neck: 'Round Neck', 'Top Fabric': 'Georgette' },
      product_url: 'https://www.myntra.com/kurta-sets/sangria/sample/39187946/buy',
      last_scraped_at: new Date(),
      scrape_status: 'ok',
      scrape_error: null,
    }],
    fmtDate,
  });
  assert.match(myntraReportsHtml, /Myntra product movement reports/);
  assert.match(myntraReportsHtml, /K V S FAB/);

  const myntraSettingsHtml = await render('myntra-settings', {
    title: 'Myntra Category URLs',
    currentPath: '/myntra/settings',
    categories: [{
      id: 'kurta-set',
      label: 'Kurta Set',
      listing_url: 'https://www.myntra.com/kurta-set-for-woman',
      enabled: true,
      max_pages: 10,
      max_products: 500,
      delay_ms: 1000,
      sort_order: 1,
      updated_at: new Date(),
    }],
    notice: null,
    error: null,
    weeklyTo: 'Nidhi@vbexports.co.in, vaibhav@vbexports.co.in',
    weeklyCc: 'returnorders@vbexports.co.in, listings@vbexports.co.in',
    cronExpr: '30 7 * * *',
    retentionDays: 90,
    fmtDate,
  });
  assert.match(myntraSettingsHtml, /Myntra category URLs/);

  let cookieValue = '';
  auth.setSessionCookie({ cookie: (_name, value) => { cookieValue = value; } }, user, { headers: { 'x-forwarded-proto': 'https' }, secure: true });
  assert.ok(cookieValue.includes('.'));
  assert.strictEqual(auth.readSession({ cookies: { fk_session: cookieValue } }).uid, user.id);
  assert.strictEqual(auth.readSession({ cookies: { fk_session: `${cookieValue}x` } }), null);

  const providerMessage = extractProviderMessage({
    data: {
      id: 'mailersend-1',
      created_at: new Date().toISOString(),
      domain: { id: 'domain-1', name: 'example.com' },
      emails: [{
        id: 'email-1',
        from: 'sender@example.com',
        subject: 'Sanitized provider message',
        text: 'must not be persisted',
        html: '<strong>must not be persisted</strong>',
        status: 'sent',
        recipient: { email: 'recipient@example.com' },
      }],
    },
  });
  assert.strictEqual(providerMessage.messageId, 'mailersend-1');
  assert.deepStrictEqual(providerMessage.to, ['recipient@example.com']);
  assert.ok(!JSON.stringify(providerMessage).includes('must not be persisted'));

  console.log('Admin views + signed session cookie: OK');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
