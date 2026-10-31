'use strict';

/**
 * Smoke-test: scrape 5 sample Listing/FSN into console (no DB required).
 */
const {
  CookieJar,
  warmSession,
  fetchSellingPrice,
  workerPauseMs,
  sleep,
} = require('../src/scraper/selling-price');

const samples = [
  ['TOPH7PCYFWZGZEGG', 'LSTTOPH7PCYFWZGZEGGK1UPVD'],
  ['TOPHEPDCGXZNZ9KK', 'LSTTOPHEPDCGXZNZ9KK9SECWH'],
  ['DREHEGUYBZMNVKSP', 'LSTDREHEGUYBZMNVKSPPPLGPT'],
  ['DREHEGUYZCCNETZE', 'LSTDREHEGUYZCCNETZELYR2SQ'],
  ['DREHEGUYBRAD35HS', 'LSTDREHEGUYBRAD35HSVZ0PRL'],
];

(async () => {
  const jar = new CookieJar();
  await warmSession(jar);
  await sleep(1000);
  for (const [fsn, lid] of samples) {
    const r = await fetchSellingPrice(fsn, lid, jar);
    console.log(lid, fsn, r);
    await sleep(workerPauseMs());
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
