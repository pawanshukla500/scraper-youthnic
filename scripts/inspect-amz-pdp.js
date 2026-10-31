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
  await new Promise((r) => setTimeout(r, 3500));
  try {
    await p.click('#inline-twister-expander-content-color_name, #tp-inline-twister-dim-values-container');
  } catch (_) {}
  const info = await p.evaluate(() => {
    const ids = [...document.querySelectorAll('[id]')]
      .map((e) => e.id)
      .filter((id) =>
        /feature|bullet|overview|softline|detail|productOverview|poExpander|twister|color/i.test(id)
      )
      .slice(0, 50);
    const idx = document.body.innerText.indexOf('About this item');
    const snippet =
      idx >= 0
        ? document.body.innerText.slice(idx, idx + 900)
        : document.body.innerText.slice(200, 700);
    const lis = [...document.querySelectorAll('li')].map((li) => li.innerText.trim()).filter((t) => t.length > 20 && t.length < 200).slice(0, 12);
    return {
      title: document.title,
      ids,
      snippet: snippet.replace(/\s+/g, ' ').slice(0, 700),
      lis,
      blocked: /Robot Check|Enter the characters/i.test(document.body.innerText),
    };
  });
  console.log(JSON.stringify(info, null, 2));
  await closeBrowser(b);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
