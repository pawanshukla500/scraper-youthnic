'use strict';

const samples = [
  ['TOPH7PCYFWZGZEGG', 'LSTTOPH7PCYFWZGZEGGK1UPVD'],
  ['TOPHEPDCGXZNZ9KK', 'LSTTOPHEPDCGXZNZ9KK9SECWH'],
  ['DREHEGUYBZMNVKSP', 'LSTDREHEGUYBZMNVKSPPPLGPT'],
  ['DREHEGUYZCCNETZE', 'LSTDREHEGUYZCCNETZELYR2SQ'],
  ['DREHEGUYBRAD35HS', 'LSTDREHEGUYBRAD35HSVZ0PRL'],
];

const PRICE_BLOCK_RE =
  /"fsp"\s*:\s*(?<fsp>\d+)\s*,\s*"finalPrice"\s*:\s*(?<final>\d+)\s*,\s*"mrp"\s*:\s*(?<mrp>\d+)/;
const FSP_ONLY_RE = /"fsp"\s*:\s*(\d+)/;

const HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
  'Accept-Encoding': 'gzip, deflate',
  Connection: 'keep-alive',
};

async function one(fsn, lid) {
  const url =
    'https://www.flipkart.com/youthnic-women-kurta-pant-dupatta-set/p/itm549a14de9f0a5' +
    `?pid=${fsn}&marketplace=FLIPKART&lid=${lid}`;
  const r = await fetch(url, { headers: HEADERS });
  const body = await r.text();
  let price = null;
  let how = 'none';
  const m = PRICE_BLOCK_RE.exec(body);
  if (m) {
    price = Number(m.groups.fsp);
    how = 'fsp_block';
  } else {
    const m2 = FSP_ONLY_RE.exec(body);
    if (m2) {
      price = Number(m2[1]);
      how = 'fsp_only';
    }
  }
  const low = body.toLowerCase();
  if (price == null) {
    if (low.includes('are you a robot') || body.length < 5000) how = `BLOCKED len=${body.length}`;
    else if (low.includes('currently unavailable') || low.includes('sold out')) how = 'UNAVAILABLE';
  }
  const title = (body.match(/<title>([^<]+)/) || [])[1] || '';
  console.log(JSON.stringify({ fsn, lid, status: r.status, bytes: body.length, price, how, title: title.slice(0, 80) }));
}

(async () => {
  for (const [fsn, lid] of samples) {
    await one(fsn, lid);
    await new Promise((r) => setTimeout(r, 1000));
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
