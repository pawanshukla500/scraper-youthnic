'use strict';

const MYNTRA_ORIGIN = 'https://www.myntra.com';

function numeric(value) {
  if (value == null || value === '') return null;
  const n = Number(String(value).replace(/[^\d.]/g, ''));
  return Number.isFinite(n) ? n : null;
}

function integer(value) {
  const n = numeric(value);
  return Number.isFinite(n) ? Math.round(n) : null;
}

function decodeHtml(value) {
  return String(value || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+\n/g, '\n')
    .replace(/\n\s+/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function absoluteMyntraUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  if (/^https?:\/\//i.test(raw)) return raw;
  return `${MYNTRA_ORIGIN}/${raw.replace(/^\/+/, '')}`;
}

function normalizeImageUrl(value) {
  const raw = String(value || '').trim();
  if (!raw || raw.startsWith('data:')) return null;
  return raw
    .replace(/^http:\/\//i, 'https://')
    .replace(/h_\(\$height\),q_\(\$qualityPercentage\),w_\(\$width\)/g, 'h_1440,q_90,w_1080');
}

function unique(values) {
  return [...new Set(values.filter(Boolean))];
}

function extractMyx(html) {
  const marker = 'window.__myx = ';
  const start = String(html || '').indexOf(marker);
  if (start < 0) {
    const err = new Error('Myntra page data not found');
    err.code = 'MYNTRA_DATA_MISSING';
    throw err;
  }
  const from = start + marker.length;
  const end = String(html).indexOf('</script>', from);
  if (end < 0) throw new Error('Myntra page data script did not terminate');
  return JSON.parse(String(html).slice(from, end).trim().replace(/;$/, ''));
}

function extractProductsFromSearchData(myx) {
  const results = myx?.searchData?.results || {};
  const products = Array.isArray(results.products) ? results.products : [];
  const plaProducts = Array.isArray(results.plaProducts) ? results.plaProducts : [];
  const ordering = Array.isArray(results.listPageOrdering) ? results.listPageOrdering : [];

  // Myntra renders visible listing cards from both arrays:
  // - products = organic listing cards
  // - plaProducts = sponsored/PLA listing cards
  // The page's 50-card grid can be 42+8, 34+16, etc. depending on the category.
  // listPageOrdering preserves the visible sequence while ignoring non-product cells
  // such as banner ads and inline filters.
  if (ordering.length && plaProducts.length) {
    let productIndex = 0;
    let plaIndex = 0;
    const merged = [];
    for (const cell of ordering) {
      const type = String(cell?.type || '').toUpperCase();
      if (type === 'PRODUCT') {
        if (products[productIndex]) merged.push(products[productIndex]);
        productIndex += 1;
      } else if (type === 'PLA') {
        if (plaProducts[plaIndex]) merged.push({ ...plaProducts[plaIndex], isPLA: true });
        plaIndex += 1;
      }
    }
    while (productIndex < products.length) {
      merged.push(products[productIndex]);
      productIndex += 1;
    }
    while (plaIndex < plaProducts.length) {
      merged.push({ ...plaProducts[plaIndex], isPLA: true });
      plaIndex += 1;
    }
    return merged;
  }

  if (plaProducts.length) {
    return [
      ...products,
      ...plaProducts.map((item) => ({ ...item, isPLA: true })),
    ];
  }
  return products;
}

function parseListingProduct(item, { pageNo = null, rank = null } = {}) {
  const productId = integer(item.productId);
  if (!productId) return null;
  const images = unique([
    normalizeImageUrl(item.searchImage),
    ...(Array.isArray(item.images) ? item.images.map((image) => normalizeImageUrl(image?.src)) : []),
  ]);
  const landingPageUrl = item.landingPageUrl || '';
  return {
    productId,
    productCode: String(productId),
    pageNo,
    rank,
    landingPageUrl,
    productUrl: absoluteMyntraUrl(landingPageUrl),
    productName: item.productName || item.product || null,
    brand: item.brand || null,
    price: numeric(item.price),
    mrp: numeric(item.mrp),
    discountAmount: numeric(item.discount),
    discountLabel: item.discountDisplayLabel || item.discountLabel || null,
    rating: numeric(item.rating),
    ratingCount: integer(item.ratingCount),
    searchImage: normalizeImageUrl(item.searchImage),
    imageUrls: images,
    gender: item.gender || null,
    primaryColour: item.primaryColour || null,
    articleType: item.articleType || item.category || null,
    subCategory: item.subCategory || null,
    masterCategory: item.masterCategory || null,
    sizesText: item.sizes || null,
    inventory: Array.isArray(item.inventoryInfo) ? item.inventoryInfo : [],
    raw: item,
  };
}

function detailSections(productDetails, descriptors) {
  const sections = [];
  for (const row of Array.isArray(productDetails) ? productDetails : Object.values(productDetails || {})) {
    const title = String(row?.title || '').trim();
    const text = decodeHtml(row?.description || row?.content || '');
    if (title || text) sections.push({ title, text });
  }
  for (const row of Array.isArray(descriptors) ? descriptors : []) {
    const title = String(row?.title || '').trim();
    const text = decodeHtml(row?.description || '');
    if (!text) continue;
    if (!sections.some((section) => section.title === title && section.text === text)) {
      sections.push({ title, text });
    }
  }
  return sections;
}

function simplifySizes(sizes) {
  return (Array.isArray(sizes) ? sizes : []).map((size) => ({
    skuId: size.skuId || null,
    styleId: size.styleId || null,
    label: size.label || null,
    available: Boolean(size.available),
    measurements: Array.isArray(size.measurements) ? size.measurements : [],
    sellers: Array.isArray(size.sizeSellerData)
      ? size.sizeSellerData.map((seller) => ({
          sellerPartnerId: seller.sellerPartnerId || null,
          availableCount: integer(seller.availableCount),
          sellableInventoryCount: integer(seller.sellableInventoryCount),
          discountedPrice: numeric(seller.discountedPrice),
          mrp: numeric(seller.mrp),
          warehouses: Array.isArray(seller.warehouses) ? seller.warehouses : [],
        }))
      : [],
  }));
}

function parsePdpData(pdpData, listing = {}) {
  if (!pdpData?.id) throw new Error('Myntra PDP data missing product id');
  const productId = integer(pdpData.id);
  const brand = pdpData.brand?.name || listing.brand || null;
  const sections = detailSections(pdpData.productDetails, pdpData.descriptors);
  const description =
    sections.find((section) => /product details|description/i.test(section.title))?.text ||
    sections[0]?.text ||
    pdpData.name ||
    listing.productName ||
    null;
  const materialCare =
    sections.find((section) => /material|care/i.test(section.title))?.text || null;
  const sizeFit = sections.find((section) => /size|fit/i.test(section.title))?.text || null;

  const albumImages = [];
  for (const album of pdpData.media?.albums || []) {
    for (const image of album.images || []) {
      albumImages.push(
        normalizeImageUrl(image.secureSrc) ||
          normalizeImageUrl(image.imageURL) ||
          normalizeImageUrl(image.src)
      );
    }
  }
  const images = unique([...(albumImages || []), ...(listing.imageUrls || [])]);

  const discount = Array.isArray(pdpData.discounts) ? pdpData.discounts[0] : null;
  const selectedSeller = pdpData.selectedSeller || null;
  const sellers = Array.isArray(pdpData.sellers) ? pdpData.sellers : [];
  const reviewsCount = integer(pdpData.ratings?.reviewInfo?.reviewsCount);

  return {
    productId,
    productCode: String(productId),
    landingPageUrl: pdpData.landingPageUrl || listing.landingPageUrl || null,
    productUrl: absoluteMyntraUrl(pdpData.landingPageUrl || listing.landingPageUrl),
    productName: pdpData.name || listing.productName || null,
    brand,
    description,
    materialCare,
    sizeFit,
    productDetails: sections,
    specifications: pdpData.articleAttributes || {},
    images,
    searchImage: listing.searchImage || images[0] || null,
    price: numeric(pdpData.price?.discounted ?? selectedSeller?.discountedPrice ?? listing.price),
    mrp: numeric(pdpData.price?.mrp ?? pdpData.mrp ?? listing.mrp),
    discountPercent: integer(discount?.discountPercent),
    discountLabel: discount?.label || listing.discountLabel || null,
    rating: numeric(pdpData.ratings?.averageRating ?? listing.rating),
    ratingCount: integer(pdpData.ratings?.totalCount ?? listing.ratingCount),
    reviewsCount,
    sellerName: selectedSeller?.sellerName || sellers[0]?.sellerName || sellers[0]?.displayName || null,
    selectedSeller,
    sellers,
    manufacturer: pdpData.manufacturer || null,
    countryOfOrigin: pdpData.countryOfOrigin || null,
    gender: listing.gender || pdpData.analytics?.gender || null,
    masterCategory: listing.masterCategory || null,
    subCategory: listing.subCategory || null,
    articleType: listing.articleType || pdpData.analytics?.articleType || null,
    baseColour: pdpData.baseColour || null,
    primaryColour: listing.primaryColour || pdpData.baseColour || null,
    sizes: simplifySizes(pdpData.sizes),
    inventory: listing.inventory || [],
    colours: Array.isArray(pdpData.colours) ? pdpData.colours : [],
    ratingsRaw: pdpData.ratings || {},
    raw: pdpData,
  };
}

module.exports = {
  MYNTRA_ORIGIN,
  extractMyx,
  extractProductsFromSearchData,
  parseListingProduct,
  parsePdpData,
  absoluteMyntraUrl,
  normalizeImageUrl,
  decodeHtml,
  numeric,
  integer,
};
