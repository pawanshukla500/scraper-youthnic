'use strict';
require('dotenv').config();
const { launchBrowser, closeBrowser } = require('../src/scraper/browser');

(async () => {
  const b = await launchBrowser();
  const p = await b.newPage();
  await p.setUserAgent(
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
  );
  await p.goto('https://www.amazon.in/dp/B0FDW55HNT', {
    waitUntil: 'domcontentloaded',
    timeout: 120000,
  });
  await new Promise((r) => setTimeout(r, 4000));
  // scroll middle of page to load lazy content
  await p.evaluate(async () => {
    for (let i = 0; i < 8; i++) {
      window.scrollBy(0, 600);
      await new Promise((r) => setTimeout(r, 200));
    }
  });
  await new Promise((r) => setTimeout(r, 1500));

  const info = await p.evaluate(() => {
    const allIds = [...document.querySelectorAll('[id]')]
      .map((e) => e.id)
      .filter((id) => /fact|bullet|about|overview|detail|soft|attr|twister|po-|expand/i.test(id));
    const factEls = document.querySelectorAll(
      '#productFactsDesktop_feature_div, #productFactsDesktopExpander, #featurebullets_feature_div, #feature-bullets, #productOverview_feature_div, #important-information, [data-feature-name=\"productOverview\"], [data-feature-name=\"featurebullets\"]'
    );
    const blocks = [...factEls].map((el) => ({
      id: el.id,
      text: el.innerText.replace(/\s+/g, ' ').slice(0, 400),
    }));
    // any h2 containing About
    const h2s = [...document.querySelectorAll('h1,h2,h3')].filter((h) =>
      /about this item|product details|product information/i.test(h.innerText)
    ).map((h) => ({
      tag: h.tagName,
      text: h.innerText.trim(),
      parentId: h.parentElement?.id,
      next: h.parentElement?.innerText?.replace(/\s+/g, ' ').slice(0, 500),
    }));
    // twister color
    const color =
      document.querySelector('#inline-twister-expanded-dimension-text-color_name')?.innerText ||
      document.querySelector('.selection')?.innerText ||
      null;
    return { allIds: allIds.slice(0, 40), blocks, h2s, color };
  });
  console.log(JSON.stringify(info, null, 2));
  await closeBrowser(b);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
