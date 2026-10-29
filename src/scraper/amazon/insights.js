'use strict';

/**
 * Competitor listing improvement notes — what we can learn from Top-50 ASINs
 * for our own brands (Youthnic / EthnicJunction).
 */

function buildCompetitorInsights(attrs = {}, { rank = null } = {}) {
  const notes = [];
  const fit = attrs._fit_type || attrs.style_name;
  const material = attrs.fabric_type || attrs.material_type;
  const pattern = attrs.pattern_type;
  const sleeve = attrs._sleeve_length;
  const bottom = attrs._bottom_type;
  const keyword = attrs._keyword || attrs.generic_keywords;
  const occasion = attrs.occasion_type1;
  const color = attrs.color_name;

  if (rank != null && rank <= 10) {
    notes.push(`Top-10 BSR (#${rank}) — study title/bullets/images closely for listing upgrades.`);
  }
  if (fit) {
    notes.push(`Fit Type highlighted: "${fit}" — mirror this silhouette wording in our titles & bullet 1.`);
  }
  if (keyword) {
    notes.push(`Keyword phrase used: "${String(keyword).slice(0, 160)}" — reuse similar long-tail in backend search terms.`);
  }
  if (material) {
    notes.push(`Material callout: ${material} — put fabric early in title + bullet (customers scan this).`);
  }
  if (color) {
    notes.push(`Colour named precisely: ${color} — use specific colour names, not only "Blue/Green".`);
  }
  if (pattern) {
    notes.push(`Pattern: ${pattern} — keep pattern word in title when it differentiates the listing.`);
  }
  if (sleeve) {
    notes.push(`Sleeve Length: ${sleeve} — include sleeve type in bullets (Style table attribute).`);
  }
  if (bottom) {
    notes.push(`Bottom/Set: ${bottom} — complete kurta+pant+dupatta sets outperform solo kurtas in this vertical.`);
  }
  if (occasion) {
    notes.push(`Occasion: ${occasion} — add festival/office/daily occasion tags for discovery.`);
  }
  if (attrs.care_instructions) {
    notes.push(`Care listed: ${attrs.care_instructions} — machine-washable claims help conversion.`);
  }
  if (attrs._aplus) {
    notes.push('A+ / brand story present — add richer brand module + lifestyle images on our ASINs.');
  }
  const reviews = String(attrs._review_count || '');
  const reviewN = Number(String(reviews).replace(/[^\d]/g, ''));
  if (Number.isFinite(reviewN) && reviewN >= 500) {
    notes.push(`Strong social proof (${reviewN} reviews) — push reviews/Q&A on our listings.`);
  }
  if (attrs._rating) {
    notes.push(`Rating shown: ${attrs._rating} — protect star rating; poor returns hurt rank.`);
  }
  if (!notes.length) {
    notes.push('Capture more Style-table attributes (Fit, Sleeve, Bottom, Occasion) to compare vs our catalog.');
  }
  return notes;
}

const OWN_BRANDS = (process.env.AMAZON_OWN_BRANDS || 'Youthnic,EthnicJunction,Ethnic Junction')
  .split(/[,;]+/)
  .map((s) => s.trim())
  .filter(Boolean);

function isOwnBrand(brandName) {
  const b = String(brandName || '')
    .toLowerCase()
    .replace(/\s+/g, '');
  return OWN_BRANDS.some((ob) => b.includes(ob.toLowerCase().replace(/\s+/g, '')));
}

module.exports = {
  buildCompetitorInsights,
  OWN_BRANDS,
  isOwnBrand,
};
