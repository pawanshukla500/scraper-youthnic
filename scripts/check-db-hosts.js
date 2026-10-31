'use strict';
require('dotenv').config();
const u = process.env.DATABASE_URL || '';
const p = process.env.PRICE_DATABASE_URL || process.env.NEON_DATABASE_URL || '';
const o = process.env.OFFICE_DATABASE_URL || '';
const offer = process.env.OFFER_DATABASE_URL || '';
function host(url) {
  const m = String(url).match(/@([^/:?]+)/);
  return m ? m[1] : '(unset)';
}
function isNeon(url) {
  return /neon\.tech/i.test(url || '');
}
console.log(JSON.stringify({
  DATABASE_URL: { host: host(u), neon: isNeon(u) },
  PRICE_DATABASE_URL: { host: host(p), neon: isNeon(p), set: Boolean(p) },
  OFFER_DATABASE_URL: { host: host(offer), neon: isNeon(offer), set: Boolean(offer) },
  OFFICE_DATABASE_URL: { host: host(o), neon: isNeon(o), set: Boolean(o) },
}, null, 2));
