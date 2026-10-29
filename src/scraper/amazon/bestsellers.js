'use strict';

/**
 * Amazon.in bestsellers → top 50 ASINs from page 1.
 * Some verticals lazy-load / use different DOM — we scroll, wait, and multi-pass extract.
 */

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function withPageParam(url, pageNum) {
  try {
    const u = new URL(url);
    u.searchParams.set('pg', String(pageNum));
    // Common bestsellers refs
    if (!u.searchParams.has('ie')) u.searchParams.set('ie', 'UTF8');
    return u.toString();
  } catch (_) {
    const base = String(url).replace(/([?&])pg=\d+/i, `$1pg=${pageNum}`);
    if (/[?&]pg=/i.test(base)) return base;
    return `${url}${url.includes('?') ? '&' : '?'}pg=${pageNum}`;
  }
}

async function extractAsinsFromPage(page) {
  return page.evaluate(() => {
    const out = [];
    const seen = new Set();

    function push(asin, title, href, rankHint) {
      if (!asin || !/^[A-Z0-9]{10}$/i.test(asin)) return;
      const a = asin.toUpperCase();
      if (seen.has(a)) return;
      seen.add(a);
      out.push({
        asin: a,
        title: (title || '').trim().slice(0, 500),
        productUrl: href
          ? href.startsWith('http')
            ? href.split('?')[0]
            : `https://www.amazon.in${href.split('?')[0]}`
          : `https://www.amazon.in/dp/${a}`,
        rankHint: rankHint || null,
      });
    }

    const cardSels = [
      '#gridItemRoot',
      'div.zg-grid-general-faceout',
      'div[id^="p13n-zg-list-style-"]',
      'div[id^="p13n-zg-list"]',
      '.zg-item-immersion',
      'li.zg-item-immersion',
      'ol#zg-ordered-list > li',
      'div.p13n-gridRow > div',
      '#zg-ordered-list li',
      '[data-client-recs-list] [data-asin]',
      '.p13n-desktop-grid [data-asin]',
    ];

    const cards = document.querySelectorAll(cardSels.join(', '));
    cards.forEach((card, idx) => {
      const link =
        card.querySelector('a[href*="/dp/"]') ||
        card.querySelector('a[href*="/gp/product/"]') ||
        card.querySelector('a.a-link-normal[href]');
      const href = link?.getAttribute('href') || '';
      const m = href.match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i);
      const asin =
        m?.[1] ||
        card.getAttribute('data-asin') ||
        card.querySelector('[data-asin]')?.getAttribute('data-asin');
      const titleEl =
        card.querySelector(
          '.p13n-sc-truncate, ._cDEzb_p13n-sc-css-line-clamp-3_g3dy1, ._cDEzb_p13n-sc-css-line-clamp-4_2q2cc, a span div, .a-link-normal span div'
        ) || card.querySelector('img[alt]');
      const title =
        titleEl?.getAttribute?.('alt') ||
        titleEl?.textContent ||
        link?.getAttribute('title') ||
        '';
      const rankEl = card.querySelector(
        '.zg-bdg-text, span.zg-badge-text, .zg-badge-text, .zg-badge .zg-bdg-text'
      );
      let rankHint = null;
      if (rankEl) {
        const rm = String(rankEl.textContent || '').match(/(\d+)/);
        if (rm) rankHint = Number(rm[1]);
      }
      if (!rankHint) rankHint = idx + 1;
      push(asin, title, href, rankHint);
    });

    // Ordered list by badge number when cards missed some
    document.querySelectorAll('a[href*="/dp/"]').forEach((a) => {
      const href = a.getAttribute('href') || '';
      const m = href.match(/\/dp\/([A-Z0-9]{10})/i);
      if (!m) return;
      const wrap = a.closest('#gridItemRoot, li, .zg-item-immersion, div.zg-grid-general-faceout') || a.parentElement;
      const rankEl = wrap?.querySelector?.('.zg-bdg-text, .zg-badge-text');
      let rankHint = null;
      if (rankEl) {
        const rm = String(rankEl.textContent || '').match(/(\d+)/);
        if (rm) rankHint = Number(rm[1]);
      }
      push(m[1], a.getAttribute('title') || a.textContent, href, rankHint || out.length + 1);
    });

    // data-asin sweep
    document.querySelectorAll('[data-asin]').forEach((el) => {
      const asin = el.getAttribute('data-asin');
      if (!asin || asin.length !== 10) return;
      const rankEl = el.querySelector?.('.zg-bdg-text') || el.closest('[id]')?.querySelector?.('.zg-bdg-text');
      let rankHint = null;
      if (rankEl) {
        const rm = String(rankEl.textContent || '').match(/(\d+)/);
        if (rm) rankHint = Number(rm[1]);
      }
      push(asin, '', '', rankHint);
    });

    return out;
  });
}

async function scrollBestsellers(page) {
  for (let i = 0; i < 16; i++) {
    await page.evaluate(() => window.scrollBy(0, 900));
    await sleep(280);
  }
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await sleep(1000);
  // Scroll back up then down once more (lazy grids sometimes skip)
  await page.evaluate(() => window.scrollTo(0, 0));
  await sleep(400);
  for (let i = 0; i < 10; i++) {
    await page.evaluate(() => window.scrollBy(0, 1000));
    await sleep(250);
  }
  await sleep(600);
}

/**
 * @param {import('puppeteer').Page} page
 * @param {string} bestsellersUrl
 * @returns {Promise<Array<{rank:number, asin:string, title:string, productUrl:string}>>}
 */
async function scrapeTop50Asins(page, bestsellersUrl) {
  await page.setUserAgent(
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
  );
  await page.setExtraHTTPHeaders({
    'Accept-Language': 'en-IN,en;q=0.9',
  });

  const page1Url = withPageParam(bestsellersUrl, 1);
  await page.goto(page1Url, { waitUntil: 'domcontentloaded', timeout: 90_000 });
  await sleep(2000);

  try {
    await page.waitForSelector(
      '#gridItemRoot, .zg-grid-general-faceout, .zg-item-immersion, ol#zg-ordered-list li, [data-asin]',
      { timeout: 15_000 }
    );
  } catch (_) {
    /* continue — still try extract */
  }

  await scrollBestsellers(page);
  let items = await extractAsinsFromPage(page);

  // Second pass after extra wait (Sarees sometimes late-load)
  if (items.length < 50) {
    await sleep(1500);
    await scrollBestsellers(page);
    const again = await extractAsinsFromPage(page);
    const map = new Map(items.map((x) => [x.asin, x]));
    for (const it of again) {
      if (!map.has(it.asin)) map.set(it.asin, it);
      else {
        const prev = map.get(it.asin);
        if ((!prev.rankHint || prev.rankHint > 50) && it.rankHint) map.set(it.asin, it);
        if (!prev.title && it.title) map.set(it.asin, { ...prev, title: it.title });
      }
    }
    items = [...map.values()];
  }

  // HTML regex fill if still short
  if (items.length < 50) {
    const html = await page.content();
    const seen = new Set(items.map((r) => r.asin));
    const re = /data-asin=["']([A-Z0-9]{10})["']/gi;
    let m;
    while ((m = re.exec(html)) && items.length < 50) {
      const asin = m[1].toUpperCase();
      if (seen.has(asin)) continue;
      seen.add(asin);
      items.push({
        asin,
        title: '',
        productUrl: `https://www.amazon.in/dp/${asin}`,
        rankHint: items.length + 1,
      });
    }
  }

  const ranked = items
    .filter((x) => x.asin)
    .sort((a, b) => (a.rankHint || 999) - (b.rankHint || 999))
    .slice(0, 50)
    .map((it, i) => ({
      rank: i + 1,
      asin: it.asin,
      title: it.title,
      productUrl: it.productUrl,
    }));

  return ranked;
}

module.exports = { scrapeTop50Asins, withPageParam };
