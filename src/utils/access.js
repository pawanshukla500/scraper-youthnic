'use strict';

/** Panel / marketplace access defaults stored on Hostinger Postgres */

const ALL_MARKETPLACES = ['flipkart', 'amazon', 'myntra', 'ajio', 'meesho'];

const MARKETPLACE_LABELS = {
  flipkart: 'Flipkart',
  amazon: 'Amazon',
  myntra: 'Myntra',
  ajio: 'AJIO',
  meesho: 'Meesho',
};

const ALL_PANELS = {
  dashboard: true,
  offer_scrape: true,
  offer_reports: true,
  price_scrape: true,
  price_reports: true,
  recall_files: true,
  active_listings: true,
  amazon_top50: true,
  amazon_reports: true,
  amazon_settings: true,
  amazon_asin_scraper: true,
  myntra_scrape: true,
  myntra_reports: true,
  myntra_settings: true,
  review_scrape: true,
  review_reports: true,
  job_history: true,
  settings: true,
  admin_users: true,
  email_activity: true,
  health: true,
  help: true,
  desktop: true,
};

const PANEL_LABELS = {
  dashboard: 'Dashboard',
  offer_scrape: 'Offer Scraping',
  offer_reports: 'Offer Reports',
  price_scrape: 'Price Scraping',
  price_reports: 'Price Reports',
  recall_files: 'Recall Files',
  active_listings: 'Active Listings',
  amazon_asin_scraper: 'Amazon ASIN Scraper',
  amazon_top50: 'Amazon Top 50',
  amazon_reports: 'Amazon Reports',
  amazon_settings: 'Amazon Settings',
  myntra_scrape: 'Myntra Scrape',
  myntra_reports: 'Myntra Reports',
  myntra_settings: 'Myntra Settings',
  review_scrape: 'Review Scraping',
  review_reports: 'Review Reports',
  job_history: 'Job History',
  settings: 'Settings',
  admin_users: 'Users & Access',
  email_activity: 'Email Activity',
  health: 'Health',
  help: 'Help',
  desktop: 'Desktop Agent',
};

/** Grouped for admin UI */
const PANEL_GROUPS = [
  {
    id: 'general',
    label: 'General',
    panels: ['dashboard', 'job_history', 'health', 'help'],
  },
  {
    id: 'flipkart',
    label: 'Flipkart',
    panels: ['offer_scrape', 'offer_reports', 'price_scrape', 'price_reports', 'recall_files', 'active_listings'],
  },
  {
    id: 'amazon',
    label: 'Amazon',
    panels: ['amazon_asin_scraper', 'amazon_top50', 'amazon_reports', 'amazon_settings'],
  },
  {
    id: 'myntra',
    label: 'Myntra',
    panels: ['myntra_scrape', 'myntra_reports', 'myntra_settings'],
  },
  {
    id: 'reviews',
    label: 'Reviews',
    panels: ['review_scrape', 'review_reports'],
  },
  {
    id: 'admin',
    label: 'Admin',
    panels: ['settings', 'admin_users', 'email_activity', 'desktop'],
  },
];

const ROLE_META = {
  admin: { label: 'Admin', hint: 'Full access' },
  member: { label: 'Member', hint: 'Scrape + reports' },
  viewer: { label: 'Viewer', hint: 'Reports only' },
};

function adminAccess() {
  return {
    marketplaces: [...ALL_MARKETPLACES],
    panels: { ...ALL_PANELS },
    can_scrape: true,
    can_download: true,
    report_only: false,
  };
}

/** Self-signup state (Protocol §7): no marketplaces/panels until an admin approves. */
function pendingAccess() {
  const panels = {};
  for (const panel of Object.keys(ALL_PANELS)) panels[panel] = false;
  return {
    marketplaces: [],
    panels,
    can_scrape: false,
    can_download: false,
    report_only: false,
    approved: false,
  };
}

function viewerAccess() {
  return {
    marketplaces: ['flipkart'],
    panels: {
      dashboard: true,
      offer_scrape: false,
      offer_reports: true,
      price_scrape: false,
      price_reports: true,
      recall_files: false,
      active_listings: true,
      review_scrape: false,
      review_reports: true,
      job_history: true,
      settings: false,
      admin_users: false,
      email_activity: false,
      health: true,
      help: true,
      desktop: false,
    },
    can_scrape: false,
    can_download: true,
    report_only: true,
  };
}

function memberAccess() {
  return {
    marketplaces: ['flipkart'],
    panels: {
      dashboard: true,
      offer_scrape: true,
      offer_reports: true,
      price_scrape: true,
      price_reports: true,
      recall_files: true,
      active_listings: true,
      review_scrape: true,
      review_reports: true,
      job_history: true,
      settings: false,
      admin_users: false,
      email_activity: false,
      health: true,
      help: true,
      desktop: false,
    },
    can_scrape: true,
    can_download: true,
    report_only: false,
  };
}

function normalizeAccess(raw, role = 'member') {
  const base =
    role === 'admin' ? adminAccess() : role === 'viewer' ? viewerAccess() : memberAccess();
  if (!raw || typeof raw !== 'object') return base;
  return {
    marketplaces: Array.isArray(raw.marketplaces) ? raw.marketplaces : base.marketplaces,
    panels: { ...base.panels, ...(raw.panels || {}) },
    can_scrape: raw.can_scrape != null ? Boolean(raw.can_scrape) : base.can_scrape,
    can_download: raw.can_download != null ? Boolean(raw.can_download) : base.can_download,
    report_only: raw.report_only != null ? Boolean(raw.report_only) : base.report_only,
    // Legacy accounts predate the flag and are approved by definition;
    // only an explicit approved:false (self-signup) is pending.
    approved: raw.approved != null ? Boolean(raw.approved) : true,
  };
}

/** Map request path → required panel key */
function panelForPath(path) {
  if (path === '/' || path === '') return 'dashboard';
  if (path.startsWith('/offers/live')) return 'offer_scrape';
  if (path.startsWith('/listings/active')) return 'active_listings';
  if (path.startsWith('/offers') || path.startsWith('/listings') || path.startsWith('/analysis')) {
    return 'offer_reports';
  }
  if (path.startsWith('/prices/live')) return 'price_scrape';
  if (path.startsWith('/prices')) return 'price_reports';
  if (path.startsWith('/recalls')) return 'recall_files';
  if (path.startsWith('/amazon/asin-scraper')) return 'amazon_asin_scraper';
  if (path.startsWith('/amazon/top50')) return 'amazon_top50';
  if (path.startsWith('/amazon/bsr-report')) return 'amazon_reports';
  if (path.startsWith('/amazon/reports')) return 'amazon_reports';
  if (path.startsWith('/amazon/settings')) return 'amazon_settings';
  if (path.startsWith('/amazon')) return 'amazon_top50';
  if (path.startsWith('/myntra/scrape')) return 'myntra_scrape';
  if (path.startsWith('/myntra/reports')) return 'myntra_reports';
  if (path.startsWith('/myntra/settings')) return 'myntra_settings';
  if (path.startsWith('/myntra')) return 'myntra_reports';
  if (path.startsWith('/reviews/scrape') || path === '/reviews/start') return 'review_scrape';
  if (path.startsWith('/reviews')) return 'review_reports';
  if (path.startsWith('/monitor')) return 'job_history';
  if (path.startsWith('/settings')) return 'settings';
  if (path.startsWith('/admin/email-activity')) return 'email_activity';
  if (path.startsWith('/admin')) return 'admin_users';
  if (path.startsWith('/health')) return 'health';
  if (path.startsWith('/help')) return 'help';
  if (path.startsWith('/desktop')) return 'desktop';
  return null;
}

function isPendingUser(user) {
  if (!user || user.role === 'admin') return false;
  return normalizeAccess(user.access, user.role).approved === false;
}

function canAccessPath(user, path) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  const access = normalizeAccess(user.access, user.role);
  // Pending self-signups (Protocol §7) may only see the waiting page.
  if (access.approved === false) return path === '/pending';
  const panel = panelForPath(path);
  if (!panel) return true;
  return Boolean(access.panels?.[panel]);
}

function canUseMarketplace(user, marketplaceId) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  const access = normalizeAccess(user.access, user.role);
  return access.marketplaces.includes(marketplaceId);
}

module.exports = {
  ALL_MARKETPLACES,
  MARKETPLACE_LABELS,
  ALL_PANELS,
  PANEL_LABELS,
  PANEL_GROUPS,
  ROLE_META,
  adminAccess,
  viewerAccess,
  memberAccess,
  pendingAccess,
  normalizeAccess,
  panelForPath,
  canAccessPath,
  canUseMarketplace,
  isPendingUser,
};
