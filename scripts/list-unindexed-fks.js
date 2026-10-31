'use strict';
const { Pool } = require('pg');
const pool = new Pool({ connectionString: 'process.env.DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/flipkart_scraper'' });

pool.query(`
  SELECT
    c.conrelid::regclass AS table_name,
    c.conname AS foreign_key_name,
    pg_get_constraintdef(c.oid) AS fk_definition
  FROM pg_constraint c
  WHERE c.contype = 'f'
    AND NOT EXISTS (
      SELECT 1
      FROM pg_index i
      WHERE i.indrelid = c.conrelid
        AND (i.indkey[0] = c.conkey[1] OR i.indkey::int2[] @> c.conkey::int2[])
    )
  ORDER BY table_name;
`).then(r => {
  console.log(JSON.stringify(r.rows, null, 2));
  pool.end();
}).catch(console.error);
