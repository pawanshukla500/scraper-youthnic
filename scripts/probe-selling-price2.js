'use strict';

const samples = [
  ['TOPH7PCYFWZGZEGG', 'LSTTOPH7PCYFWZGZEGGK1UPVD'],
  ['TOPHEPDCGXZNZ9KK', 'LSTTOPHEPDCGXZNZ9KK9SECWH'],
  ['DREHEGUYBZMNVKSP', 'LSTDREHEGUYBZMNVKSPPPLGPT'],
];

const PRICE_BLOCK_RE =
  /"fsp"\s*:\s*(?<fsp>\d+)\s*,\s*"finalPrice"\s*:\s*(?<final>\d+)\s*,\s*"mrp"\s*:\s*(?<mrp>\d+)/;
const FSP_ONLY_RE = /"fsp"\s*:\s*(\d+)/;

const jar = new Map();

function cookieHeader() {
  return Array.from(jar.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function mergeSetCookie(res) {
  const list =
    typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : res.headers.get('set-cookie')
        ? [res.headers.get('set-cookie')]
        : [];
  for (const raw of list) {
    const part = String(raw).split(';')[0];
    const eq = part.indexOf('=');
    if (eq > 0) jar.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
  }
}

async function one(fsn, lid) {
  const url =
    'https://www.flipkart.com/youthnic-women-kurta-pant-dupatta-set/p/itm549a14de9f0a5' +
    `?pid=${encodeURIComponent(fsn)}&marketplace=FLIPKART&lid=${encodeURIComponent(lid)}`;
  const headers = {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-IN,en;q=0.9',
    'Accept-Encoding': 'gzip, deflate',
    Connection: 'keep-alive',
    Referer: 'https://www.flipkart.com/',
  };
  const c = cookieHeader();
  if (c) headers.Cookie = c;

  const r = await fetch(url, { headers, redirect: 'follow' });
  mergeSetCookie(r);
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
  if (price == null && (r.status === 403 || body.length < 5000)) how = `BLOCKED ${r.status}`;
  console.log({ fsn, status: r.status, bytes: body.length, price, how, cookies: jar.size });
}

(async () => {
  // warm homepage
  const home = await fetch('https://www.flipkart.com/', {
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      Accept: 'text/html',
      'Accept-Language': 'en-IN,en;q=0.9',
    },
  });
  mergeSetCookie(home);
  console.log('home', home.status, 'cookies', jar.size);
  await new Promise((r) => setTimeout(r, 1500));
  for (const [fsn, lid] of samples) {
    await one(fsn, lid);
    await new Promise((r) => setTimeout(r, 1200));
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
