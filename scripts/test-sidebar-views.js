'use strict';
/** Compile-check new EJS views without DB */
const path = require('path');
const ejs = require('ejs');
const fs = require('fs');

const views = path.join(__dirname, '../src/views');
const files = [
  'overview.ejs',
  'prices.ejs',
  'price-changes.ejs',
  'monitor-activity.ejs',
  'monitor-failures.ejs',
  'monitor-exports.ejs',
  'monitor-logs.ejs',
  'dashboard.ejs',
  'selling-prices.ejs',
  'login.ejs',
];

const {
  PLATFORM,
  MARKETPLACES,
  GLOBAL_NAV,
  pathMatches,
  isNavActive,
  marketplaceOpenByDefault,
} = require('../src/config/marketplaces');

const base = {
  title: 'Test',
  currentPath: '/',
  isAuthenticated: true,
  currentUser: { name: 'Admin', role: 'admin' },
  hideSidebar: false,
  platform: PLATFORM,
  marketplaces: MARKETPLACES,
  globalNav: GLOBAL_NAV,
  pathMatches,
  isNavActive,
  marketplaceOpenByDefault,
  flipkartEmail: 'test@example.com',
  fmtDate: (d) => (d ? String(d) : '—'),
  stats: {
    offer_count: 1,
    ongoing_count: 1,
    listings_today: 0,
    priced_today: 0,
    price_pending: 0,
    skus_today: 0,
    new_listings_today: 0,
    unique: 0,
    pending_today: 0,
    price_days: 0,
  },
  offerJob: null,
  priceJob: null,
  jobs: [],
  activeJob: null,
  activePriceJob: null,
  byDiscount: [],
  headless: true,
  isAdmin: true,
  rows: [],
  page: 1,
  pages: 1,
  total: 0,
  date: '2026-07-20',
  status: '',
  q: '',
  minRs: 2,
  drops: [],
  increases: [],
  offerJobs: [],
  priceJobs: [],
  offerFails: [],
  priceFails: [],
  fromDefault: '2026-07-20',
  toDefault: '2026-07-20',
  kind: 'offers',
  jobId: null,
  selectedJob: null,
  logs: [],
  alerts: [],
  sampleHeader: '20-Jul-2026',
  error: null,
  notice: null,
  email: '',
};

(async () => {
  for (const f of files) {
    const locals = { ...base };
    if (f === 'login.ejs') {
      locals.hideSidebar = true;
      locals.isAuthenticated = false;
    }
    const html = await ejs.renderFile(path.join(views, f), locals, { async: false });
    const hasSidebar = /id="sidebar"/.test(html);
    const hasHam = /btn-sidebar/.test(html);
    console.log(
      `${f}: ok len=${html.length} sidebar=${hasSidebar} ham=${hasHam}`
    );
  }
  // header alone with sidebar
  const headerAuth = await ejs.renderFile(path.join(views, 'partials/header.ejs'), {
    ...base,
    hideSidebar: false,
    currentPath: '/prices/live',
  });
  if (!/id="sidebar"/.test(headerAuth)) throw new Error('sidebar missing when auth');
  if (!/hamburger/.test(headerAuth)) throw new Error('hamburger missing');
  if (!/Offer Scraping/.test(headerAuth)) throw new Error('nav labels missing');
  if (!/Scraper/.test(headerAuth)) throw new Error('platform brand missing');
  if (!/Flipkart/.test(headerAuth)) throw new Error('marketplace section missing');
  if (/flipkart-logo\.png/.test(headerAuth)) throw new Error('old Flipkart logo still referenced');
  console.log('header sidebar shell: ok');
  console.log('ALL_EJS_OK');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
