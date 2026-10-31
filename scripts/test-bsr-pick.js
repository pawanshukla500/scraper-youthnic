'use strict';
const { pickSubcategoryBsr } = require('../src/scraper/amazon/pdp');

const entries = [
  { rank: 5, rankLabel: '#5', category: 'Clothing & Accessories', href: '' },
  {
    rank: 1,
    rankLabel: '#1',
    category: "Women's Kurtas & Kurtis",
    href: '/gp/bestsellers/apparel/1968255031',
  },
];

console.log('kurta', pickSubcategoryBsr(entries, { feedProductType: 'kurta', browseNode: '1968255031' }));
console.log('saree-fallback', pickSubcategoryBsr(entries, { feedProductType: 'saree' }));
