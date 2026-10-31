'use strict';
/**
 * Raw Flipkart fetch probe — no rate gate retries looping forever.
 */
(async () => {
  const sample = process.argv[2] || 'ETHGMWCF7URVUCZE';
  const lid = process.argv[3] || 'LSTETHGMWCF7URVUCZESYLKOI';
  const url =
    `https://www.flipkart.com/a/p/itm549a14de9f0a5?pid=${encodeURIComponent(sample)}` +
    `&marketplace=FLIPKART&lid=${encodeURIComponent(lid)}`;

  const ua =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

  // 1) homepage
  const home = await fetch('https://www.flipkart.com/', {
    headers: { 'User-Agent': ua, Accept: 'text/html', 'Accept-Language': 'en-IN,en;q=0.9' },
    redirect: 'follow',
  });
  const cookies =
    typeof home.headers.getSetCookie === 'function'
      ? home.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
      : '';
  console.log('HOME', home.status, 'cookie_len', cookies.length, 'body_len', (await home.text()).length);

  // 2) product
  const res = await fetch(url, {
    headers: {
      'User-Agent': ua,
      Accept: 'text/html,application/xhtml+xml',
      'Accept-Language': 'en-IN,en;q=0.9',
      Cookie: cookies,
      Referer: 'https://www.flipkart.com/',
    },
    redirect: 'follow',
  });
  const body = await res.text();
  console.log('PRODUCT', res.status, 'len', body.length, 'url', url);

  const fsp = body.match(/"fsp"\s*:\s*(\d+)/);
  const finalPrice = body.match(/"finalPrice"\s*:\s*(\d+)/);
  const selling = body.match(/"sellingPrice"\s*:\s*\{[^}]*"value"\s*:\s*(\d+)/);
  const priceVal = body.match(/"price"\s*:\s*(\d{2,7})/);
  console.log('MATCH', {
    fsp: fsp && fsp[1],
    finalPrice: finalPrice && finalPrice[1],
    selling: selling && selling[1],
    priceVal: priceVal && priceVal[1],
  });

  const low = body.toLowerCase();
  console.log('FLAGS', {
    robot: low.includes('are you a robot'),
    captcha: low.includes('recaptcha'),
    unavailable: low.includes('currently unavailable'),
    short: body.length < 5000,
    snippet: body.slice(0, 200).replace(/\s+/g, ' '),
  });
})().catch((e) => {
  console.error('ERR', e.message);
  process.exit(1);
});
