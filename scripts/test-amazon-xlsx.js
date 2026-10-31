'use strict';
require('dotenv').config();
const fs = require('fs');
const amazonDb = require('../src/db/amazonDb');
const { buildAmazonTop50Workbook } = require('../src/utils/xlsx');

(async () => {
  await amazonDb.ensureSchema();
  const { rows } = await amazonDb.query(`
    SELECT r.scrape_date, r.category_id, r.rank, r.asin, r.title, r.product_url,
      c.label AS category_label,
      p.feed_product_type, p.brand_name, p.item_name, p.product_description,
      p.bullet_points, p.part_number, p.manufacturer, p.color_name, p.material_type,
      p.fabric_type, p.pattern_type, p.style_name, p.department_name, p.care_instructions,
      COALESCE(d.standard_price, p.standard_price) AS standard_price,
      COALESCE(d.maximum_retail_price, p.maximum_retail_price) AS maximum_retail_price,
      COALESCE(d.attributes, p.attributes) AS attributes,
      p.image_urls, p.firebase_images, p.scrape_status
    FROM amazon_top50_ranks r
    JOIN amazon_categories c ON c.id = r.category_id
    LEFT JOIN amazon_products p ON p.asin = r.asin
    LEFT JOIN amazon_product_daily d
      ON d.asin = r.asin AND d.category_id = r.category_id AND d.scrape_date = r.scrape_date
    ORDER BY r.scrape_date DESC, c.sort_order, r.rank
    LIMIT 10`);

  const data =
    rows.length > 0
      ? rows
      : [
          {
            scrape_date: '2026-07-27',
            category_id: 'womens-kurtas-kurtis',
            category_label: "Women's Kurtas & Kurtis",
            rank: 1,
            asin: 'B0TESTASIN',
            brand_name: 'TestBrand',
            item_name: 'Sample Kurta Set',
            standard_price: 799,
            maximum_retail_price: 1999,
            attributes: {
              color_name: 'Teal Blue',
              fabric_type: 'Viscose',
              bullet_point1: 'Anarkali fit',
            },
            image_urls: ['https://example.com/a.jpg'],
            firebase_images: [],
            scrape_status: 'ok',
          },
        ];

  const buf = await buildAmazonTop50Workbook({
    scrapeDate: data[0].scrape_date,
    rows: data,
  });
  fs.writeFileSync('tmp-amazon-export.xlsx', Buffer.from(buf));
  console.log('rows', data.length, 'bytes', Buffer.from(buf).length);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
