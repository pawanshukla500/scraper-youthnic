'use strict';

/**
 * Marketplace registry — drives sidebar navigation.
 */

const PLATFORM = {
  name: 'Scraper',
  tagline: '',
  logoUrl: '/brand-mark.svg',
};

/**
 * @typedef {{ id: string, label: string, href: string, match?: RegExp|string|Function, icon?: string }} NavItem
 * @typedef {{ id: string, label: string, icon?: string, enabled?: boolean, comingSoon?: boolean, children: NavItem[] }} Marketplace
 */

/** @type {Marketplace[]} */
const MARKETPLACES = [
  {
    id: 'flipkart',
    label: 'Flipkart',
    icon: 'FK',
    enabled: true,
    children: [
      {
        id: 'fk-offer-scrape',
        label: 'Offer Scraping',
        href: '/offers/live',
        match: '/offers/live',
        icon: 'OS',
      },
      {
        id: 'fk-offer-reports',
        label: 'Offer Reports',
        href: '/offers',
        match: (p) =>
          p === '/offers' ||
          (p.startsWith('/offers/') && p !== '/offers/live') ||
          p.startsWith('/listings') ||
          p.startsWith('/analysis'),
        icon: 'OR',
      },
      {
        id: 'fk-price-scrape',
        label: 'Price Scraping',
        href: '/prices/live',
        match: '/prices/live',
        icon: 'PS',
      },
      {
        id: 'fk-recall-files',
        label: 'Recall Files',
        href: '/recalls/live',
        match: (p) => p === '/recalls' || p.startsWith('/recalls/live'),
        icon: 'RF',
      },
      {
        id: 'fk-active-listings',
        label: 'Active Listings',
        href: '/listings/active',
        match: (p) => p === '/listings/active',
        icon: 'AL',
      },
      {
        id: 'fk-price-reports',
        label: 'Price Reports',
        href: '/prices',
        match: (p) => p === '/prices' || p.startsWith('/prices/changes'),
        icon: 'PR',
      },
    ],
  },
  {
    id: 'amazon',
    label: 'Amazon',
    icon: 'AM',
    enabled: true,
    children: [
      {
        id: 'amz-asin-scraper',
        label: 'ASIN Scraper',
        href: '/amazon/asin-scraper',
        match: (p) => p === '/amazon/asin-scraper' || p.startsWith('/amazon/asin-scraper'),
        icon: 'AU',
      },
      {
        id: 'amz-dotd',
        label: 'DOTD Price Scraping',
        href: '/amazon/dotd',
        match: (p) => p === '/amazon/dotd' || p.startsWith('/amazon/dotd'),
        icon: 'DP',
      },
      {
        id: 'amz-reports',
        label: 'Daily Reports',
        href: '/amazon/reports',
        match: (p) => p === '/amazon/reports' || p.startsWith('/amazon/reports'),
        icon: 'AR',
      },
      {
        id: 'amz-top50',
        label: 'Top 50 Verticals',
        href: '/amazon/top50',
        match: (p) => p === '/amazon/top50' || p.startsWith('/amazon/top50/'),
        icon: 'T5',
      },
      {
        id: 'amz-bsr',
        label: 'BSR Momentum Report',
        href: '/amazon/bsr-report',
        match: '/amazon/bsr-report',
        icon: 'BM',
      },
      {
        id: 'amz-settings',
        label: 'Category URLs',
        href: '/amazon/settings',
        match: '/amazon/settings',
        icon: 'AS',
      },
    ],
  },
  {
    id: 'myntra',
    label: 'Myntra',
    icon: 'MY',
    enabled: true,
    children: [
      {
        id: 'my-scrape',
        label: '10 Page Scrape',
        href: '/myntra/scrape',
        match: '/myntra/scrape',
        icon: '10',
      },
      {
        id: 'my-reports',
        label: 'Product Reports',
        href: '/myntra/reports',
        match: '/myntra/reports',
        icon: 'MR',
      },
      {
        id: 'my-settings',
        label: 'Category URLs',
        href: '/myntra/settings',
        match: '/myntra/settings',
        icon: 'MS',
      },
    ],
  },
  {
    id: 'reviews',
    label: 'Reviews',
    icon: 'RV',
    enabled: true,
    children: [
      {
        id: 'rv-hub',
        label: 'Reviews Hub',
        href: '/reviews',
        match: (p) => p === '/reviews',
        icon: 'RH',
      },
      {
        id: 'rv-amazon',
        label: 'Amazon ASINs',
        href: '/reviews?marketplace=amazon',
        match: (p) => p.startsWith('/reviews/amazon'),
        icon: 'AM',
      },
      {
        id: 'rv-flipkart',
        label: 'Flipkart FSNs',
        href: '/reviews?marketplace=flipkart',
        match: (p) => p.startsWith('/reviews/flipkart'),
        icon: 'FK',
      },
    ],
  },
];

/** Top-level links (not under a marketplace) */
const GLOBAL_NAV = [
  { id: 'dashboard', label: 'Dashboard', href: '/', match: '/', icon: 'DB' },
  {
    id: 'jobs',
    label: 'Job History',
    href: '/monitor/activity',
    match: (p) => p.startsWith('/monitor'),
    icon: 'JH',
    children: [
      { id: 'jobs-activity', label: 'Activity', href: '/monitor/activity', match: '/monitor/activity' },
      { id: 'jobs-failures', label: 'Failures', href: '/monitor/failures', match: '/monitor/failures' },
      { id: 'jobs-exports', label: 'Exports', href: '/monitor/exports', match: '/monitor/exports' },
      { id: 'jobs-logs', label: 'Logs', href: '/monitor/logs', match: '/monitor/logs' },
    ],
  },
  { id: 'desktop', label: 'Desktop Agent', href: '/desktop', match: '/desktop', icon: 'DA', adminOnly: true },
  { id: 'settings', label: 'Settings', href: '/settings', match: '/settings', icon: 'SE', adminOnly: true },
];

function pathMatches(match, pathNow) {
  if (!match) return false;
  if (typeof match === 'function') return Boolean(match(pathNow));
  if (match instanceof RegExp) return match.test(pathNow);
  // Exact root only — avoid matching every path under "/"
  if (match === '/') return pathNow === '/';
  return pathNow === match || pathNow.startsWith(String(match) + '/');
}

function isNavActive(item, pathNow) {
  if (item.children?.length) {
    return item.children.some((c) => pathMatches(c.match || c.href, pathNow));
  }
  return pathMatches(item.match || item.href, pathNow);
}

function marketplaceOpenByDefault(mp, pathNow) {
  if (!mp.enabled) return false;
  return mp.children.some((c) => pathMatches(c.match || c.href, pathNow));
}

module.exports = {
  PLATFORM,
  MARKETPLACES,
  GLOBAL_NAV,
  pathMatches,
  isNavActive,
  marketplaceOpenByDefault,
};
