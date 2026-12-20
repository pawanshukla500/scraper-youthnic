'use strict';

const fs = require('fs');
const path = require('path');
const config = require('../config');
const logger = require('../utils/logger');
const { ensureOfferButtonVisible, navigateToOffersList, dismissFlipkartOverlays } = require('./offers-list');
const { parseOfferCsv } = require('./csv');

function toDashedOfferId(offerId) {
  return String(offerId || '').replace(/:/g, '-');
}

function offerDetailUrl(offerId) {
  const dashed = toDashedOfferId(offerId);
  let url = config.offersListUrl
    .replace(/&offerId=[^&]*/g, '')
    .replace(/&detailsView=[^&]*/g, '');
  return `${url}&offerId=${encodeURIComponent(dashed)}&detailsView=gridView`;
}

async function enableDownloads(page) {
  fs.mkdirSync(config.downloadDir, { recursive: true });
  const client = await page.target().createCDPSession();
  try {
    await client.send('Browser.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath: config.downloadDir,
      eventsEnabled: true,
    });
  } catch (_) {
    await client.send('Page.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath: config.downloadDir,
    });
  }
  return client;
}

function attachCsvInterceptor(page) {
  const state = { buffer: null, url: null };

  const onResponse = async (response) => {
    try {
      const url = response.url();
      // Ignore static assets
      if (/\.(woff2?|ttf|eot|png|jpe?g|gif|svg|js|css)(\?|$)/i.test(url)) return;

      const isMapped = /download-mapped-listings/i.test(url);
      if (!isMapped) {
        const headers = response.headers();
        const ct = (headers['content-type'] || '').toLowerCase();
        const cd = (headers['content-disposition'] || '').toLowerCase();
        const looksCsv =
          ct.includes('text/csv') ||
          ct.includes('application/csv') ||
          (ct.includes('application/octet-stream') && /listing|csv|download/i.test(url + cd)) ||
          cd.includes('.csv') ||
          cd.includes('filename');
        if (!looksCsv) return;
      }
      const buf = await response.buffer();
      if (!buf || buf.length < 20) return;
      const head = buf.slice(0, 80).toString('utf8');
      if (/^\s*</.test(head) && !/,/.test(head)) return;
      // CSV-ish: has commas or Listing ID header
      if (!/,/.test(head) && !/listing/i.test(head)) return;
      state.buffer = buf;
      state.url = url;
      logger.info({ url, bytes: buf.length }, 'Captured CSV via network response');
    } catch (err) {
      logger.warn({ err: err.message }, 'CSV interceptor read failed');
    }
  };

  page.on('response', onResponse);
  return {
    state,
    dispose() {
      page.off('response', onResponse);
    },
  };
}

async function waitForDownloadFile({ timeoutMs = 15_000, before = new Set() } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (!fs.existsSync(config.downloadDir)) {
      await new Promise((r) => setTimeout(r, 400));
      continue;
    }
    const files = fs
      .readdirSync(config.downloadDir)
      .filter((f) => !f.endsWith('.crdownload') && !f.endsWith('.tmp'));
    const fresh = files.filter((f) => !before.has(f));
    const csvLike = fresh.filter(
      (f) => f.toLowerCase().endsWith('.csv') || f.toLowerCase().includes('listing')
    );
    const candidates = csvLike.length ? csvLike : fresh;
    if (candidates.length) {
      candidates.sort(
        (a, b) =>
          fs.statSync(path.join(config.downloadDir, b)).mtimeMs -
          fs.statSync(path.join(config.downloadDir, a)).mtimeMs
      );
      const full = path.join(config.downloadDir, candidates[0]);
      const stat = fs.statSync(full);
      await new Promise((r) => setTimeout(r, 400));
      const stat2 = fs.statSync(full);
      if (stat.size > 0 && stat.size === stat2.size) return full;
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  return null;
}

/**
 * Prefer the real Flipkart anchor:
 *   a[data-test-id="promo-details-download-mapped-listings"]
 */
async function findMappedListingsLink(page) {
  return page.evaluate(() => {
    const a =
      document.querySelector('a[data-test-id="promo-details-download-mapped-listings"]') ||
      document.querySelector('a[href*="download-mapped-listings"]') ||
      Array.from(document.querySelectorAll('a')).find((el) =>
        /download\s*opted\s*in\s*listings/i.test((el.innerText || '').replace(/\s+/g, ' '))
      );
    if (!a) return null;
    return {
      href: a.getAttribute('href'),
      absolute: a.href,
      text: (a.innerText || '').replace(/\s+/g, ' ').trim(),
      testId: a.getAttribute('data-test-id'),
    };
  });
}

/**
 * Click "Offer Details" on the card that contains this Offer ID.
 * Queue rowIndex ≠ Flipkart data-testid row after filtering/virtualization.
 */
async function clickOfferDetailsByOfferId(page, offerId) {
  if (!offerId) return false;
  const variants = [
    String(offerId),
    String(offerId).replace(/:/g, '-'),
    String(offerId).replace(/-/g, ':'),
  ];

  return page.evaluate((ids) => {
    const prefix = 'offer-details-button-';
    const buttons = Array.from(document.querySelectorAll(`[data-testid^="${prefix}"]`));
    for (const btn of buttons) {
      let card = btn;
      for (let i = 0; i < 14 && card; i++) {
        const text = (card.innerText || '').replace(/\s+/g, ' ');
        if (ids.some((id) => text.includes(id))) {
          btn.scrollIntoView({ block: 'center' });
          btn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
          btn.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
          btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
          btn.click();
          return true;
        }
        card = card.parentElement;
      }
    }
    return false;
  }, variants);
}

async function scrollGridForOffer(page, offerId, { maxScrolls = 30 } = {}) {
  await navigateToOffersList(page).catch(() => null);
  await dismissFlipkartOverlays(page);
  for (let i = 0; i < maxScrolls; i++) {
    const found = await page.evaluate((id) => {
      const text = document.body?.innerText || '';
      return text.includes(id) || text.includes(String(id).replace(/:/g, '-'));
    }, String(offerId));
    if (found) {
      const clicked = await clickOfferDetailsByOfferId(page, offerId);
      if (clicked) return true;
    }
    await page.evaluate(() => {
      const box =
        document.querySelector('[class*="infinite-scroll__ScrollBox"]') ||
        document.querySelector('[class*="ScrollBox"]') ||
        document.scrollingElement;
      if (box) {
        box.scrollTop = Math.min(
          box.scrollTop + Math.max(box.clientHeight * 0.85, 400),
          box.scrollHeight
        );
      }
    });
    await new Promise((r) => setTimeout(r, 450));
  }
  return false;
}

async function openOfferDetailsPanel(page, { rowIndex, offerId }) {
  const realId = offerId && !String(offerId).startsWith('row-') ? String(offerId) : null;

  // 1) Deep-link by Offer ID — retry (SPA / overlays can delay the panel)
  if (realId) {
    const url = offerDetailUrl(realId);
    for (let attempt = 1; attempt <= 3; attempt++) {
      logger.info({ url, offerId: realId, attempt }, 'Opening offer detail via deep-link');
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 90_000 }).catch(() => null);
      await dismissFlipkartOverlays(page);
      await new Promise((r) => setTimeout(r, 1500 + attempt * 800));
      await dismissFlipkartOverlays(page);

      const link = await waitForMappedLink(page, 25_000);
      if (link?.href || link?.absolute) return link;

      logger.warn({ offerId: realId, attempt }, 'Deep-link opened but download link not ready — retrying');
    }

    // 2) Scroll grid and click Offer Details on the card showing this ID
    logger.info({ offerId: realId }, 'Falling back to scroll + click Offer Details by Offer ID');
    const clicked = await scrollGridForOffer(page, realId);
    if (clicked) {
      await dismissFlipkartOverlays(page);
      await new Promise((r) => setTimeout(r, 2000));
      const link = await waitForMappedLink(page, 30_000);
      if (link?.href || link?.absolute) return link;
    }

    // Never use queue rowIndex — it does not match Flipkart's button index
    return null;
  }

  // 3) Only when we have no Offer ID (row-* placeholders)
  const selector = await ensureOfferButtonVisible(page, rowIndex);
  await page.$eval(selector, (el) => {
    el.scrollIntoView({ block: 'center' });
    el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    el.click();
  });
  await new Promise((r) => setTimeout(r, 2500));
  return findMappedListingsLink(page);
}

async function waitForMappedLink(page, timeoutMs = 40_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const link = await findMappedListingsLink(page);
    if (link?.href || link?.absolute) return link;
    await new Promise((r) => setTimeout(r, 700));
  }
  return null;
}

/**
 * Fetch CSV in-page (link is target=_blank — plain click is unreliable).
 */
async function fetchCsvFromLink(page, link) {
  const absolute =
    link.absolute ||
    new URL(link.href, 'https://seller.flipkart.com/').toString();

  const result = await page.evaluate(async (url) => {
    try {
      const res = await fetch(url, {
        credentials: 'include',
        headers: { Accept: 'text/csv,application/octet-stream,*/*' },
      });
      const text = await res.text();
      return { ok: res.ok, status: res.status, text, bytes: text.length };
    } catch (err) {
      return { ok: false, status: 0, text: '', error: String(err && err.message) };
    }
  }, absolute);

  if (result.status === 429) {
    logger.warn({ absolute }, 'Flipkart Rate Limit (429) detected. Polite backoff for 6s before retry...');
    await new Promise((r) => setTimeout(r, 6000));
    return fetchCsvFromLink(page, link);
  }

  if (!result.ok || !result.text || result.text.length < 20) {
    logger.warn({ result: { ...result, text: undefined }, absolute }, 'Fetch mapped listings failed');
    return null;
  }
  if (/^\s*</.test(result.text) && !/,/.test(result.text.slice(0, 200))) {
    logger.warn({ absolute, head: result.text.slice(0, 120) }, 'Mapped listings response not CSV');
    return null;
  }
  logger.info({ absolute, bytes: result.bytes, status: result.status }, 'Fetched mapped listings CSV');
  return result.text;
}

async function clickMappedLink(page) {
  // Remove target=_blank so click stays in-page / triggers download behavior
  await page.evaluate(() => {
    const a =
      document.querySelector('a[data-test-id="promo-details-download-mapped-listings"]') ||
      document.querySelector('a[href*="download-mapped-listings"]');
    if (!a) return false;
    a.removeAttribute('target');
    a.scrollIntoView({ block: 'center' });
    a.click();
    return true;
  });
}

async function captureCsv(page, interceptor, beforeFiles, link) {
  // 1) Preferred: authenticated fetch of napi URL
  if (link) {
    const text = await fetchCsvFromLink(page, link);
    if (text) return text;
  }

  // 2) Click without target=_blank + network/file capture
  for (let attempt = 1; attempt <= 3; attempt++) {
    interceptor.state.buffer = null;
    await clickMappedLink(page);

    const waitStart = Date.now();
    while (Date.now() - waitStart < 60_000) {
      if (interceptor.state.buffer) {
        return interceptor.state.buffer.toString('utf8');
      }
      const filePath = await waitForDownloadFile({ timeoutMs: 500, before: beforeFiles });
      if (filePath) {
        const text = fs.readFileSync(filePath, 'utf8');
        try {
          fs.unlinkSync(filePath);
        } catch (_) {
          /* ignore */
        }
        if (text && text.length > 10) return text;
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    logger.warn({ attempt }, 'CSV download attempt timed out — retrying');
    await new Promise((r) => setTimeout(r, 1000));
  }
  return null;
}

async function dumpDetailDebug(page, offerId) {
  try {
    const dir = path.join(process.cwd(), 'tmp');
    fs.mkdirSync(dir, { recursive: true });
    const stamp = Date.now();
    await page.screenshot({ path: path.join(dir, `detail-fail-${stamp}.jpg`), type: 'jpeg', quality: 60 });
    const meta = await page.evaluate(() => ({
      url: location.href,
      snippet: (document.body?.innerText || '').slice(0, 800),
      links: Array.from(document.querySelectorAll('a'))
        .map((a) => ({
          testId: a.getAttribute('data-test-id'),
          href: a.getAttribute('href'),
          text: (a.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 60),
        }))
        .filter((x) => /download|mapped|listing|promo/i.test(`${x.testId || ''} ${x.href || ''} ${x.text}`))
        .slice(0, 20),
    }));
    fs.writeFileSync(path.join(dir, `detail-fail-${stamp}.json`), JSON.stringify({ offerId, ...meta }, null, 2));
    logger.warn({ offerId, url: meta.url, links: meta.links }, 'Saved detail debug dump');
  } catch (err) {
    logger.warn({ err: err.message }, 'detail debug dump failed');
  }
}

async function scrapeOfferDetails(page, { rowIndex, offerId, shouldAbort } = {}) {
  const beforeFiles = new Set(
    fs.existsSync(config.downloadDir) ? fs.readdirSync(config.downloadDir) : []
  );

  const interceptor = attachCsvInterceptor(page);
  await enableDownloads(page);

  if (shouldAbort?.()) {
    interceptor.dispose();
    throw Object.assign(new Error('Scrape stopped by user'), { code: 'ABORTED' });
  }

  const opened = await openOfferDetailsPanel(page, { rowIndex, offerId });

  let resolvedOfferId = offerId;
  const dashedFromUrl = page.url().match(/[?&]offerId=(nb-mp-[a-z0-9]+)/i);
  if (dashedFromUrl) {
    const fromUrl = dashedFromUrl[1].replace(/-/g, ':');
    if (!resolvedOfferId || String(resolvedOfferId).startsWith('row-')) {
      resolvedOfferId = fromUrl;
    }
  }

  let link = opened && (opened.href || opened.absolute) ? opened : null;
  if (!link) {
    link = await waitForMappedLink(page, 15_000);
  }
  if (!link) {
    await dumpDetailDebug(page, resolvedOfferId);
    interceptor.dispose();
    await navigateToOffersList(page).catch(() => null);
    throw new Error(
      `Could not open offer details / download for ${resolvedOfferId || offerId} (row ${rowIndex})`
    );
  }

  logger.info({ link, offerId: resolvedOfferId }, 'Found mapped listings download link');

  if (shouldAbort?.()) {
    interceptor.dispose();
    throw Object.assign(new Error('Scrape stopped by user'), { code: 'ABORTED' });
  }

  const csvText = await captureCsv(page, interceptor, beforeFiles, link);
  interceptor.dispose();

  if (!csvText) {
    await dumpDetailDebug(page, resolvedOfferId);
    await navigateToOffersList(page).catch(() => null);
    throw new Error(`CSV download timed out for offer ${resolvedOfferId} (row ${rowIndex})`);
  }

  const listings = parseOfferCsv(csvText);
  logger.info(
    { offerId: resolvedOfferId, rowIndex, listings: listings.length },
    'Parsed offer CSV'
  );

  // Prefer in-memory parse; wipe any files Chrome may have saved
  cleanupDownloadDir();

  await navigateToOffersList(page);

  return {
    listings,
    offerId: resolvedOfferId,
    csvBytes: Buffer.byteLength(csvText, 'utf8'),
  };
}

/** Delete leftover CSV / download artifacts after data is in memory or Postgres */
function cleanupDownloadDir() {
  try {
    if (!fs.existsSync(config.downloadDir)) return;
    for (const name of fs.readdirSync(config.downloadDir)) {
      const full = path.join(config.downloadDir, name);
      try {
        const st = fs.statSync(full);
        if (!st.isFile()) continue;
        if (
          /\.(csv|zip|crdownload|tmp|xlsx|xls|part|download|json|tsv|ods|pdf|txt)$/i.test(name) ||
          /listing|mapped|promo|opted|recall|offer|report|export/i.test(name)
        ) {
          fs.unlinkSync(full);
        }
      } catch (_) {
        /* ignore locked files */
      }
    }
  } catch (err) {
    logger.warn({ err: err.message }, 'cleanupDownloadDir failed');
  }
}

/**
 * Wipe scrape leftovers that filled the 48GB droplet:
 * downloads, debug screenshots, old job queue JSON (except active job if passed).
 */
function cleanupScrapeArtifacts({ keepJobId = null } = {}) {
  cleanupDownloadDir();
  try {
    const tmpDir = path.join(process.cwd(), 'tmp');
    if (!fs.existsSync(tmpDir)) return;
    for (const name of fs.readdirSync(tmpDir)) {
      const full = path.join(tmpDir, name);
      try {
        const st = fs.statSync(full);
        if (!st.isFile()) continue;
        if (/^detail-fail-/i.test(name) || /\.(jpg|jpeg|png|webp)$/i.test(name)) {
          fs.unlinkSync(full);
          continue;
        }
        if (/^job-\d+-offer-queue\.json$/i.test(name)) {
          if (keepJobId != null) {
            const m = /^job-(\d+)-offer-queue\.json$/i.exec(name);
            if (m && Number(m[1]) === Number(keepJobId)) continue;
          }
          fs.unlinkSync(full);
        }
      } catch (_) {
        /* ignore */
      }
    }
  } catch (err) {
    logger.warn({ err: err.message }, 'cleanupScrapeArtifacts failed');
  }
}

module.exports = {
  enableDownloads,
  scrapeOfferDetails,
  offerDetailUrl,
  findMappedListingsLink,
  cleanupDownloadDir,
  cleanupScrapeArtifacts,
};
