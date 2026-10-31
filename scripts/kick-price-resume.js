'use strict';
/**
 * Kick off resume price scrape inside the running Node app by calling the
 * in-process manager via a tiny helper loaded with the same env.
 * Prefer HTTP with session — this script uses DB+manager directly but must
 * run UNDER systemd's node process. Instead: curl with API key.
 */
const fs = require('fs');
const path = require('path');
const http = require('http');

const env = {};
for (const line of fs.readFileSync(path.join(__dirname, '../.env'), 'utf8').split(/\r?\n/)) {
  const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
  if (m) env[m[1]] = m[2];
}

const key = env.SCRAPER_API_KEY || '';
const port = env.PORT || 8080;

const req = http.request(
  {
    hostname: '127.0.0.1',
    port,
    path: '/api/price-scrape',
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-API-Key': key,
      Authorization: `Bearer ${key}`,
    },
  },
  (res) => {
    let body = '';
    res.on('data', (c) => (body += c));
    res.on('end', () => {
      console.log(res.statusCode, body);
    });
  }
);
req.on('error', (e) => {
  console.error(e);
  process.exit(1);
});
req.end(JSON.stringify({ triggeredBy: 'cli:resume' }));
