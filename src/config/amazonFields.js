'use strict';

/**
 * RankReady Field Extraction Matrix — Amazon Saree / Kurta columns.
 * Order matches RankReady_Field_Extraction_Matrix.xlsx sheets.
 */

/** @type {{ key: string, label: string, extractable: string, defaultValue?: string|number|boolean|null }[]} */
const AMAZON_MATRIX_FIELDS = [
  { key: 'feed_product_type', label: 'Product Sub-type', extractable: 'Defaulted' },
  { key: 'item_sku', label: 'Seller SKU', extractable: 'Onboarding' },
  { key: 'brand_name', label: 'Brand Name', extractable: 'Direct' },
  { key: 'update_delete', label: 'Update / Delete', extractable: 'Defaulted', defaultValue: 'Update' },
  { key: 'part_number', label: 'Manufacturer Part Number', extractable: 'Direct' },
  { key: 'external_product_id', label: 'Product ID (EAN/UPC/Barcode)', extractable: 'Never' },
  {
    key: 'external_product_id_type',
    label: 'Product ID Type',
    extractable: 'Defaulted',
    defaultValue: 'EAN',
  },
  { key: 'item_name', label: 'Title', extractable: 'Direct' },
  { key: 'product_description', label: 'Product Description', extractable: 'Direct' },
  { key: 'bullet_point1', label: 'Bullet Point 1', extractable: 'Direct' },
  { key: 'bullet_point2', label: 'Bullet Point 2', extractable: 'Direct' },
  { key: 'bullet_point3', label: 'Bullet Point 3', extractable: 'Direct' },
  { key: 'bullet_point4', label: 'Bullet Point 4', extractable: 'Direct' },
  { key: 'bullet_point5', label: 'Bullet Point 5', extractable: 'Direct' },
  { key: 'generic_keywords', label: 'Search Terms (Backend Keywords)', extractable: 'Direct' },
  { key: 'manufacturer', label: 'Manufacturer', extractable: 'Direct' },
  { key: 'packer_contact_information', label: 'Packer Contact', extractable: 'Onboarding' },
  {
    key: 'manufacturer_contact_information',
    label: 'Manufacturer Contact',
    extractable: 'Onboarding',
  },
  { key: 'importer_contact_information', label: 'Importer Contact', extractable: 'Onboarding' },
  { key: 'model_name', label: 'Model Name', extractable: 'Direct' },
  { key: 'model', label: 'Model Number', extractable: 'Direct' },
  { key: 'care_instructions', label: 'Care Instructions', extractable: 'Direct' },
  { key: 'closure_type', label: 'Closure Type', extractable: 'Direct' },
  { key: 'color_name', label: 'Color', extractable: 'Direct' },
  { key: 'color_map', label: 'Color Map (Normalized)', extractable: 'Inferred' },
  { key: 'material_type', label: 'Material Type', extractable: 'Direct' },
  { key: 'fabric_type', label: 'Fabric Type', extractable: 'Direct' },
  { key: 'pattern_type', label: 'Pattern', extractable: 'Direct' },
  { key: 'pattern_name', label: 'Pattern Name', extractable: 'Direct' },
  { key: 'weave_type', label: 'Weave Type', extractable: 'Direct' },
  { key: 'embroidery_type', label: 'Embroidery Type', extractable: 'Direct' },
  { key: 'style_name', label: 'Style', extractable: 'Direct' },
  { key: 'department_name', label: 'Gender / Department', extractable: 'Direct' },
  { key: 'age_range_description', label: 'Age Range', extractable: 'Direct' },
  { key: 'target_gender', label: 'Target Gender', extractable: 'Direct' },
  { key: 'seasons', label: 'Season', extractable: 'Direct' },
  { key: 'occasion_type1', label: 'Occasion 1', extractable: 'Direct' },
  { key: 'occasion_type2', label: 'Occasion 2', extractable: 'Inferred' },
  { key: 'occasion_type3', label: 'Occasion 3', extractable: 'Inferred' },
  { key: 'occasion_type4', label: 'Occasion 4', extractable: 'Inferred' },
  { key: 'occasion_type5', label: 'Occasion 5', extractable: 'Inferred' },
  {
    key: 'lifecycle_supply_type',
    label: 'Product Lifecycle Supply Type',
    extractable: 'Defaulted',
    defaultValue: 'NewArrival',
  },
  { key: 'special_size_type', label: 'Special Sizes', extractable: 'Direct' },
  { key: 'size_name', label: 'Size', extractable: 'Direct' },
  { key: 'number_of_items', label: 'Number of Items', extractable: 'Direct' },
  { key: 'included_components1', label: 'Included Components', extractable: 'Direct' },
  { key: 'item_type_name', label: 'Item Type Name', extractable: 'Direct' },
  { key: 'recommended_browse_nodes', label: 'Recommended Browse Nodes', extractable: 'Never' },
  { key: 'main_image_url', label: 'Main Image URL', extractable: 'Direct' },
  { key: 'other_image_url1', label: 'Additional Image 1', extractable: 'Direct' },
  { key: 'other_image_url2', label: 'Additional Image 2', extractable: 'Direct' },
  { key: 'other_image_url3', label: 'Additional Image 3', extractable: 'Direct' },
  { key: 'other_image_url4', label: 'Additional Image 4', extractable: 'Direct' },
  { key: 'other_image_url5', label: 'Additional Image 5', extractable: 'Direct' },
  { key: 'other_image_url6', label: 'Additional Image 6', extractable: 'Direct' },
  { key: 'other_image_url7', label: 'Additional Image 7', extractable: 'Direct' },
  { key: 'other_image_url8', label: 'Additional Image 8', extractable: 'Direct' },
  { key: 'swatch_image_url', label: 'Swatch Image URL', extractable: 'Direct' },
  { key: 'standard_price', label: 'Selling Price (Your Price)', extractable: 'Direct' },
  { key: 'maximum_retail_price', label: 'MRP (Maximum Retail Price)', extractable: 'Direct' },
  { key: 'list_price_with_tax', label: 'List Price', extractable: 'Direct' },
  { key: 'sale_price', label: 'Sale Price', extractable: 'Never' },
  { key: 'quantity', label: 'Inventory Quantity', extractable: 'Never' },
  { key: 'parent_child', label: 'Parentage', extractable: 'Inferred' },
  { key: 'parent_sku', label: 'Parent SKU', extractable: 'Never' },
  {
    key: 'relationship_type',
    label: 'Relationship Type',
    extractable: 'Defaulted',
    defaultValue: 'Variation',
  },
  { key: 'variation_theme', label: 'Variation Theme', extractable: 'Inferred' },
  { key: 'package_weight', label: 'Package Weight', extractable: 'Never' },
  {
    key: 'package_weight_unit_of_measure',
    label: 'Package Weight Unit',
    extractable: 'Defaulted',
    defaultValue: 'GR',
  },
  { key: 'package_height', label: 'Package Height', extractable: 'Never' },
  {
    key: 'package_height_unit_of_measure',
    label: 'Package Height Unit',
    extractable: 'Defaulted',
    defaultValue: 'CM',
  },
  { key: 'package_length', label: 'Package Length', extractable: 'Never' },
  {
    key: 'package_length_unit_of_measure',
    label: 'Package Length Unit',
    extractable: 'Defaulted',
    defaultValue: 'CM',
  },
  { key: 'package_width', label: 'Package Width', extractable: 'Never' },
  {
    key: 'package_width_unit_of_measure',
    label: 'Package Width Unit',
    extractable: 'Defaulted',
    defaultValue: 'CM',
  },
  { key: 'item_weight', label: 'Item Weight', extractable: 'Direct' },
  {
    key: 'item_weight_unit_of_measure',
    label: 'Item Weight Unit',
    extractable: 'Defaulted',
    defaultValue: 'GR',
  },
  { key: 'item_width', label: 'Item Width (folded)', extractable: 'Never' },
  { key: 'item_height', label: 'Item Height (folded)', extractable: 'Never' },
  { key: 'item_length', label: 'Item Length (folded)', extractable: 'Never' },
  { key: 'item_length_numeric', label: 'Item Length (actual product)', extractable: 'Inferred' },
  {
    key: 'item_length_numeric_unit_of_measure',
    label: 'Item Length Unit',
    extractable: 'Defaulted',
    defaultValue: 'IN',
  },
  { key: 'item_length_description', label: 'Item Length Description', extractable: 'Inferred' },
  { key: 'country_of_origin', label: 'Country of Origin', extractable: 'Direct' },
  {
    key: 'batteries_required',
    label: 'Batteries Required?',
    extractable: 'Defaulted',
    defaultValue: 'No',
  },
  {
    key: 'supplier_declared_dg_hz_regulation1',
    label: 'Dangerous Goods Regulation 1',
    extractable: 'Defaulted',
    defaultValue: 'not_applicable',
  },
  {
    key: 'supplier_declared_dg_hz_regulation2',
    label: 'Dangerous Goods Regulation 2',
    extractable: 'Defaulted',
    defaultValue: 'not_applicable',
  },
  {
    key: 'supplier_declared_dg_hz_regulation3',
    label: 'Dangerous Goods Regulation 3',
    extractable: 'Defaulted',
    defaultValue: 'not_applicable',
  },
  {
    key: 'supplier_declared_dg_hz_regulation4',
    label: 'Dangerous Goods Regulation 4',
    extractable: 'Defaulted',
    defaultValue: 'not_applicable',
  },
  {
    key: 'supplier_declared_dg_hz_regulation5',
    label: 'Dangerous Goods Regulation 5',
    extractable: 'Defaulted',
    defaultValue: 'not_applicable',
  },
  {
    key: 'hazmat_united_nations_regulatory_id',
    label: 'UN Number (Hazmat)',
    extractable: 'Defaulted',
  },
  { key: 'safety_data_sheet_url', label: 'Safety Data Sheet URL', extractable: 'Defaulted' },
  {
    key: 'supplier_declared_material_regulation1',
    label: 'Material/Fabric Regulations 1',
    extractable: 'Defaulted',
    defaultValue: 'not_applicable',
  },
  {
    key: 'supplier_declared_material_regulation2',
    label: 'Material/Fabric Regulations 2',
    extractable: 'Defaulted',
    defaultValue: 'not_applicable',
  },
  {
    key: 'supplier_declared_material_regulation3',
    label: 'Material/Fabric Regulations 3',
    extractable: 'Defaulted',
    defaultValue: 'not_applicable',
  },
  { key: 'external_product_information', label: 'HSN Code', extractable: 'Never' },
  { key: 'ghs_classification_class', label: 'GHS Pictograms', extractable: 'Defaulted' },
  { key: 'flash_point', label: 'Flash Point', extractable: 'Defaulted' },
  { key: 'flash_point_unit_of_measure', label: 'Flash Point Unit', extractable: 'Defaulted' },
  { key: 'fabric_wash', label: 'Fabric Wash Code', extractable: 'Inferred' },
  { key: 'condition_type', label: 'Condition', extractable: 'Defaulted', defaultValue: 'New' },
  { key: 'fulfillment_latency', label: 'Handling Time', extractable: 'Never' },
  { key: 'merchant_release_date', label: 'Release Date', extractable: 'Never' },
  { key: 'restock_date', label: 'Restock Date', extractable: 'Never' },
  { key: 'product_tax_code', label: 'Product Tax Code', extractable: 'Never' },
  { key: 'sale_from_date', label: 'Sale Start Date', extractable: 'Never' },
  { key: 'sale_end_date', label: 'Sale End Date', extractable: 'Never' },
  { key: 'max_order_quantity', label: 'Max Order Quantity', extractable: 'Never' },
  {
    key: 'offering_can_be_gift_messaged',
    label: 'Gift Messaging',
    extractable: 'Defaulted',
    defaultValue: 'false',
  },
  {
    key: 'offering_can_be_giftwrapped',
    label: 'Gift Wrap',
    extractable: 'Defaulted',
    defaultValue: 'false',
  },
  { key: 'merchant_shipping_group_name', label: 'Shipping Template', extractable: 'Never' },
  { key: 'item_booking_date', label: 'Item Booking Date', extractable: 'Never' },
  { key: 'map_price', label: 'Minimum Advertised Price', extractable: 'Never' },
  { key: 'business_price', label: 'Business Price', extractable: 'Never' },
  { key: 'currency', label: 'Currency', extractable: 'Defaulted', defaultValue: 'INR' },
  { key: 'offering_end_date', label: 'Offer End Date', extractable: 'Never' },
  { key: 'offering_start_date', label: 'Offer Start Date', extractable: 'Never' },
  { key: '_rating', label: 'Rating (Intelligence)', extractable: 'Direct' },
  { key: '_review_count', label: 'Review Count (Intelligence)', extractable: 'Direct' },
  { key: '_bsr', label: 'Best Seller Rank # (subcategory)', extractable: 'Direct' },
  { key: '_fit_type', label: 'Fit Type (competitor)', extractable: 'Direct' },
  { key: '_keyword', label: 'Listing Keyword Phrase (competitor)', extractable: 'Direct' },
  { key: '_sleeve_length', label: 'Sleeve Length (competitor)', extractable: 'Direct' },
  { key: '_bottom_type', label: 'Bottom Type (competitor)', extractable: 'Direct' },
  { key: '_bottom_description', label: 'Bottom / Set Description (competitor)', extractable: 'Direct' },
  {
    key: '_listing_improvement_notes',
    label: 'Listing Improvement Notes (for our catalog)',
    extractable: 'Inferred',
  },
  { key: '_brand_story_snippet', label: 'Brand Story Snippet (competitor)', extractable: 'Direct' },
  { key: '_badges', label: 'Badges (Intelligence)', extractable: 'Direct' },
  { key: '_aplus', label: 'A+ Content Present', extractable: 'Direct' },
  { key: '_competitor_ids', label: 'Competitor ASINs', extractable: 'Direct' },
];

/** Ranking / scrape meta columns prepended to every export sheet */
const RANK_META_COLUMNS = [
  { key: 'scrape_date', header: 'Scrape Date', width: 14 },
  { key: 'category_id', header: 'Category ID', width: 22 },
  { key: 'category_label', header: 'Category', width: 28 },
  { key: 'rank', header: 'Top50 Rank', width: 12 },
  { key: 'asin', header: 'ASIN', width: 14 },
  { key: 'product_url', header: 'Product URL', width: 42 },
  { key: 'firebase_main_image', header: 'Firebase Main Image', width: 42 },
  { key: 'firebase_image_count', header: 'Firebase Image Count', width: 16 },
  { key: 'scrape_status', header: 'Scrape Status', width: 14 },
];

const FEED_PRODUCT_TYPE = {
  'womens-kurtas-kurtis': 'kurta',
  'womens-sarees': 'saree',
};

const COLOR_MAP = [
  [/teal|turquoise|cyan/i, 'Blue'],
  [/navy|blue/i, 'Blue'],
  [/green|olive|mint/i, 'Green'],
  [/red|maroon|burgundy|wine/i, 'Red'],
  [/pink|rose|magenta|fuchsia/i, 'Pink'],
  [/purple|violet|lavender|lilac/i, 'Purple'],
  [/yellow|mustard|gold/i, 'Yellow'],
  [/orange|peach|coral/i, 'Orange'],
  [/brown|beige|tan|khaki|coffee/i, 'Brown'],
  [/black|charcoal/i, 'Black'],
  [/white|off.?white|cream|ivory/i, 'White'],
  [/grey|gray|silver/i, 'Grey'],
  [/multi|printed/i, 'Multicolour'],
];

function inferColorMap(colorName) {
  if (!colorName) return null;
  for (const [re, map] of COLOR_MAP) {
    if (re.test(String(colorName))) return map;
  }
  return String(colorName).split(/[\/,&]/)[0].trim() || null;
}

function cellValue(v) {
  if (v == null) return '';
  if (Array.isArray(v)) return v.filter(Boolean).join(' | ');
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'object') return JSON.stringify(v);
  return v;
}

/**
 * Flatten a DB row (rank + product + daily attributes) into RankReady export fields.
 */
function flattenAmazonRow(row) {
  const attrs =
    typeof row.attributes === 'string'
      ? JSON.parse(row.attributes || '{}')
      : row.attributes || {};
  const bullets = Array.isArray(row.bullet_points)
    ? row.bullet_points
    : typeof row.bullet_points === 'string'
      ? JSON.parse(row.bullet_points || '[]')
      : [];
  const imageUrls = Array.isArray(row.image_urls)
    ? row.image_urls
    : typeof row.image_urls === 'string'
      ? JSON.parse(row.image_urls || '[]')
      : [];
  const firebaseImages = Array.isArray(row.firebase_images)
    ? row.firebase_images
    : typeof row.firebase_images === 'string'
      ? JSON.parse(row.firebase_images || '[]')
      : [];

  const feed =
    row.feed_product_type ||
    attrs.feed_product_type ||
    FEED_PRODUCT_TYPE[row.category_id] ||
    null;

  const out = {
    scrape_date: row.scrape_date,
    category_id: row.category_id,
    category_label: row.category_label,
    rank: row.rank,
    asin: row.asin,
    product_url: row.product_url || `https://www.amazon.in/dp/${row.asin}`,
    firebase_main_image: firebaseImages[0]?.url || '',
    firebase_image_count: firebaseImages.length,
    scrape_status: row.scrape_status || '',
  };

  // Seed from attributes JSON first
  for (const f of AMAZON_MATRIX_FIELDS) {
    if (attrs[f.key] != null && attrs[f.key] !== '') {
      out[f.key] = attrs[f.key];
    }
  }

  // Prefer typed product columns
  const typed = {
    feed_product_type: feed,
    brand_name: row.brand_name,
    item_name: row.item_name,
    product_description: row.product_description,
    part_number: row.part_number,
    manufacturer: row.manufacturer,
    color_name: row.color_name,
    material_type: row.material_type,
    fabric_type: row.fabric_type,
    pattern_type: row.pattern_type,
    style_name: row.style_name,
    department_name: row.department_name,
    care_instructions: row.care_instructions,
    standard_price: row.standard_price,
    maximum_retail_price: row.maximum_retail_price,
  };
  for (const [k, v] of Object.entries(typed)) {
    if (v != null && v !== '') out[k] = v;
  }

  for (let i = 0; i < 5; i++) {
    if (bullets[i]) out[`bullet_point${i + 1}`] = bullets[i];
  }

  // Images: Firebase preferred for main/other when available, else Amazon CDN
  const fbUrls = firebaseImages.map((x) => x.url).filter(Boolean);
  const imgs = fbUrls.length ? fbUrls : imageUrls;
  if (imgs[0]) out.main_image_url = imgs[0];
  for (let i = 0; i < 8; i++) {
    if (imgs[i + 1]) out[`other_image_url${i + 1}`] = imgs[i + 1];
  }
  if (!out.main_image_url && attrs.main_image_url) out.main_image_url = attrs.main_image_url;

  if (!out.list_price_with_tax && out.maximum_retail_price) {
    out.list_price_with_tax = out.maximum_retail_price;
  }
  if (!out.color_map && out.color_name) out.color_map = inferColorMap(out.color_name);

  // Normalize legacy full BSR text → "#1" only
  if (out._bsr && !/^#\d+$/.test(String(out._bsr).trim())) {
    const parentRe = /clothing\s*&\s*accessories/i;
    const matches = [...String(out._bsr).matchAll(/#\s*(\d+)\s+in\s+([^#]+)/gi)];
    const preferred =
      matches.find((m) => !parentRe.test(m[2])) || matches[matches.length - 1] || matches[0];
    if (preferred) out._bsr = `#${preferred[1]}`;
  }
  if (attrs._bsr_rank != null && !out._bsr) out._bsr = `#${attrs._bsr_rank}`;
  if (!out.target_gender && out.department_name) {
    if (/women/i.test(out.department_name)) out.target_gender = 'female';
    else if (/men/i.test(out.department_name)) out.target_gender = 'male';
  }
  if (!out.age_range_description) out.age_range_description = 'Adult';
  if (!out.parent_child) out.parent_child = 'Child';
  if (!out.variation_theme && (out.color_name || out.size_name)) {
    out.variation_theme =
      out.color_name && out.size_name ? 'ColorName/SizeName' : out.color_name ? 'ColorName' : 'SizeName';
  }
  if (!out.item_length_description && attrs._facts?.Length) {
    out.item_length_description = attrs._facts.Length;
  }

  // Apply defaults for empty Defaulted fields
  for (const f of AMAZON_MATRIX_FIELDS) {
    if (
      f.extractable === 'Defaulted' &&
      f.defaultValue != null &&
      (out[f.key] == null || out[f.key] === '')
    ) {
      out[f.key] = f.defaultValue;
    }
  }

  return out;
}

module.exports = {
  AMAZON_MATRIX_FIELDS,
  RANK_META_COLUMNS,
  FEED_PRODUCT_TYPE,
  flattenAmazonRow,
  inferColorMap,
  cellValue,
};
