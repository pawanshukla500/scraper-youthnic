'use strict';

const assert = require('assert');
const {
  extractMyx,
  extractProductsFromSearchData,
  parseListingProduct,
  parsePdpData,
  normalizeImageUrl,
  decodeHtml,
} = require('../src/scraper/myntra/parser');

const listingProduct = {
  productId: 39187946,
  landingPageUrl: 'kurta-sets/sangria/sample/39187946/buy',
  productName: 'Sangria Embroidered Round Neck Kurta & Palazzos',
  brand: 'Sangria',
  rating: 4.39,
  ratingCount: 871,
  mrp: 6399,
  price: 1722,
  discountDisplayLabel: '(73% OFF)',
  searchImage: 'http://assets.myntassets.com/assets/images/sample.jpg',
  images: [{ view: 'front', src: 'http://assets.myntassets.com/assets/images/front.jpg' }],
  gender: 'Women',
  primaryColour: 'Orange',
  articleType: 'Kurta Sets',
  subCategory: 'Indian Wear',
  masterCategory: 'Apparel',
  sizes: 'XS,S,M,L',
  inventoryInfo: [{ skuId: 1, label: 'S', available: true }],
};

const pdpData = {
  id: 39187946,
  name: 'Sangria Embroidered Round Neck Kurta & Palazzos',
  mrp: 6399,
  manufacturer: 'Kvsfab, Surat',
  countryOfOrigin: 'India',
  baseColour: 'Orange',
  brand: { name: 'Sangria' },
  media: {
    albums: [
      {
        name: 'default',
        images: [
          {
            secureSrc:
              'https://assets.myntassets.com/h_($height),q_($qualityPercentage),w_($width)/v1/assets/images/main.jpg',
          },
        ],
      },
    ],
  },
  productDetails: [
    {
      title: 'Product Details',
      description: '<p>Red Kurta<br><b>Kurta Design</b><br>Round neck</p>',
    },
    {
      title: 'MATERIAL & CARE',
      description: '<p>Top Fabric: Georgette<br>Dry Clean</p>',
    },
  ],
  descriptors: [{ title: 'size_fit_desc', description: '<p>The model is wearing size S</p>' }],
  articleAttributes: {
    Neck: 'Round Neck',
    'Top Fabric': 'Georgette',
    'Bottom Type': 'Palazzos',
  },
  ratings: { averageRating: 4.39, totalCount: 871, reviewInfo: { reviewsCount: '137' } },
  selectedSeller: { sellerPartnerId: 10992, sellerName: 'K V S FAB', discountedPrice: 1722 },
  sellers: [{ sellerPartnerId: 10992, sellerName: 'K V S FAB' }],
  sizes: [{ skuId: 125, styleId: 39187946, label: 'S', available: true, measurements: [] }],
  discounts: [{ label: '(73% OFF)', discountPercent: 73 }],
  price: { mrp: 6399, discounted: 1722 },
  landingPageUrl: 'kurta-sets/sangria/sample/39187946/buy',
};

const html = `<html><script>window.__myx = ${JSON.stringify({
  searchData: {
    results: {
      products: [listingProduct],
      plaProducts: [{ ...listingProduct, productId: 45044265, brand: 'TARA-C-TARA' }],
      listPageOrdering: [{ type: 'PRODUCT' }, { type: 'PLA' }],
    },
  },
})}</script></html>`;

const myx = extractMyx(html);
const products = extractProductsFromSearchData(myx);
assert.strictEqual(products.length, 2);
assert.strictEqual(products[1].productId, 45044265);
assert.strictEqual(products[1].isPLA, true);

const listing = parseListingProduct(products[0], { pageNo: 1, rank: 1 });
assert.strictEqual(listing.productId, 39187946);
assert.strictEqual(listing.productUrl, 'https://www.myntra.com/kurta-sets/sangria/sample/39187946/buy');
assert.strictEqual(listing.imageUrls[0], 'https://assets.myntassets.com/assets/images/sample.jpg');

const detail = parsePdpData(pdpData, listing);
assert.strictEqual(detail.productCode, '39187946');
assert.strictEqual(detail.brand, 'Sangria');
assert.strictEqual(detail.price, 1722);
assert.strictEqual(detail.mrp, 6399);
assert.strictEqual(detail.discountPercent, 73);
assert.strictEqual(detail.ratingCount, 871);
assert.strictEqual(detail.reviewsCount, 137);
assert.strictEqual(detail.sellerName, 'K V S FAB');
assert.strictEqual(detail.specifications.Neck, 'Round Neck');
assert.ok(detail.description.includes('Red Kurta'));
assert.ok(detail.materialCare.includes('Georgette'));
assert.strictEqual(detail.images[0], 'https://assets.myntassets.com/h_1440,q_90,w_1080/v1/assets/images/main.jpg');
assert.strictEqual(normalizeImageUrl('http://example.com/a.jpg'), 'https://example.com/a.jpg');
assert.strictEqual(decodeHtml('<p>A<br><b>B</b></p>'), 'A\nB');

console.log('Myntra parser: OK');
