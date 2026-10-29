'use strict';

/**
 * Flipkart.com consumer login (phone + OTP via shared dashboard panel).
 * Keeps the login tab open; scrape workers use other tabs with the same cookies.
 */

const logger = require('../utils/logger');
const priceDb = require('../db/priceDb');

const LOGIN_URL = process.env.FLIPKART_LOGIN_URL || 'https://www.flipkart.com/account/login';
const SESSION_KEY = 'flipkart_com_consumer';

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function pricePhoneSyncFallback() {
  return String(process.env.FLIPKART_PRICE_PHONE || process.env.FLIPKART_PHONE || '9426279142')
    .replace(/\D/g, '')
    .slice(-10);
}

/** Prefer Settings → Flipkart.com login phone; fall back to .env */
async function pricePhone() {
  try {
    const settings = require('../utils/settings');
    return await settings.getPriceLoginPhone();
  } catch (_) {
    return pricePhoneSyncFallback();
  }
}

async function pushPreview(page, onPreview, label) {
  if (typeof onPreview !== 'function' || !page) return;
  try {
    const image = await page.screenshot({
      encoding: 'base64',
      type: 'jpeg',
      quality: 55,
      fullPage: false,
    });
    if (image) await onPreview(image, label || '');
  } catch (_) {
    /* ignore */
  }
}

async function applyStealth(page) {
  await page.evaluateOnNewDocument(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    // chrome runtime stub
    window.chrome = window.chrome || { runtime: {} };
  });
}

async function pageSnippet(page) {
  try {
    return await page.evaluate(() => (document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 280));
  } catch (_) {
    return '';
  }
}

async function clickButtonByText(page, re) {
  const handle = await page.evaluateHandle((pattern) => {
    const rx = new RegExp(pattern, 'i');
    const nodes = Array.from(document.querySelectorAll('button, [role="button"], a, span, div'));
    let best = null;
    let bestScore = -1;
    for (const el of nodes) {
      const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!rx.test(t) || t.length > 40) continue;
      if (el.offsetParent === null) continue;
      let score = 0;
      if (/^request\s*otp$/i.test(t)) score += 10;
      if (/request\s*otp/i.test(t)) score += 5;
      if (el.tagName === 'BUTTON') score += 3;
      const style = window.getComputedStyle(el);
      // Prefer the orange Flipkart CTA
      const bg = style.backgroundColor || '';
      if (/255|248|2874|fb641b|ff/i.test(bg) || style.cursor === 'pointer') score += 1;
      if (score > bestScore) {
        bestScore = score;
        best = el.closest('button, [role="button"]') || el;
      }
    }
    return best;
  }, re.source);

  const el = handle.asElement();
  if (!el) return false;
  try {
    await el.click({ delay: 40 });
    return true;
  } catch (_) {
    try {
      const box = await el.boundingBox();
      if (box) {
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        return true;
      }
    } catch (_) {
      /* ignore */
    }
  }
  // Last resort: DOM click
  return page.evaluate((node) => {
    if (!node) return false;
    node.click();
    return true;
  }, el);
}

/** Click orange Request OTP — or press Enter in the phone field */
async function requestOtp(page) {
  // Ensure phone field still focused / form is ready
  try {
    const input = await findLoginPhoneInput(page);
    await input.focus();
    await sleep(200);
  } catch (_) {
    /* ignore */
  }

  // 1) Real button click
  if (await clickButtonByText(page, /request\s*otp/i)) {
    logger.info('Clicked Request OTP button');
    return true;
  }

  // 2) Enter key (same as pressing Enter in login box)
  await page.keyboard.press('Enter');
  logger.info('Pressed Enter to request OTP');
  await sleep(800);
  if (await isOtpScreen(page)) return true;

  // 3) Submit button fallback
  const submitted = await page.evaluate(() => {
    const btns = Array.from(document.querySelectorAll('button, [type="submit"]'));
    const b = btns.find((el) => /request\s*otp/i.test((el.textContent || '').trim()));
    if (b) {
      b.click();
      return true;
    }
    const form = document.querySelector('form');
    if (form) {
      form.requestSubmit?.() || form.submit();
      return true;
    }
    return false;
  });
  if (submitted) {
    logger.info('Submitted Request OTP via form/fallback');
    return true;
  }
  return false;
}

/**
 * Find the login-modal phone/email field — NEVER the header search box.
 */
async function findLoginPhoneInput(page) {
  // Wait for login form / Request OTP to be present
  await page
    .waitForFunction(
      () =>
        /request\s*otp/i.test(document.body?.innerText || '') ||
        /enter email\/mobile/i.test(document.body?.innerText || ''),
      { timeout: 12_000 }
    )
    .catch(() => {});

  const handle = await page.evaluateHandle(() => {
    const isSearch = (el) => {
      if (!el) return true;
      const ph = (el.getAttribute('placeholder') || '').toLowerCase();
      const name = (el.getAttribute('name') || '').toLowerCase();
      const title = (el.getAttribute('title') || '').toLowerCase();
      const aria = (el.getAttribute('aria-label') || '').toLowerCase();
      const id = (el.id || '').toLowerCase();
      if (/search|q\b|query/.test(`${ph} ${name} ${title} ${aria} ${id}`)) return true;
      // Header search is usually outside the login modal
      if (el.closest('form[action*="search"], .header, header, [class*="search"]')) return true;
      return false;
    };

    // Prefer input next to "Request OTP" / login copy
    const candidates = Array.from(
      document.querySelectorAll('input.c3Bd2c.yXUQVt, input.c3Bd2c, input[type="text"], input[type="tel"], input[autocomplete="off"]')
    ).filter((el) => el.offsetParent !== null && !isSearch(el));

    // Score: login-looking labels / nearby Request OTP
    let best = null;
    let bestScore = -1;
    for (const el of candidates) {
      let score = 0;
      const wrap = el.closest('form, div, section') || el.parentElement;
      const text = (wrap?.innerText || '').toLowerCase();
      if (/request\s*otp/.test(text)) score += 5;
      if (/enter email\/mobile|mobile number|email\/mobile/.test(text)) score += 4;
      if (/login|get access to your orders/.test(text)) score += 2;
      if (el.classList.contains('c3Bd2c')) score += 2;
      if (el.classList.contains('yXUQVt')) score += 1;
      if (score > bestScore) {
        bestScore = score;
        best = el;
      }
    }
    return best || candidates[0] || null;
  });

  const el = handle.asElement();
  if (!el) return null;
  return el;
}

async function fillPhone(page, phone) {
  const input = await findLoginPhoneInput(page);
  if (!input) throw new Error('Flipkart login phone input not found on page');
  await input.click({ clickCount: 3 });
  await page.keyboard.press('Backspace');
  await page.keyboard.down('Control');
  await page.keyboard.press('KeyA');
  await page.keyboard.up('Control');
  await page.keyboard.press('Backspace');
  // Digits only — Flipkart shows +91 prefix itself
  const digits = String(phone).replace(/\D/g, '');
  await input.type(digits, { delay: 70 });
  // Fire input/change so the Request OTP button enables
  await page.evaluate((el) => {
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, input);
  await sleep(500);
  const ok = await page.evaluate((expected) => {
    const search = document.querySelector(
      'input[name="q"], input[title*="Search" i], input[placeholder*="Search" i]'
    );
    if (search && String(search.value || '').replace(/\D/g, '') === String(expected)) return false;
    return true;
  }, digits);
  if (!ok) throw new Error('Phone was typed into search box — selector bug');
}

async function fillOtp(page, code) {
  const digits = String(code).replace(/\D/g, '').slice(0, 8);
  if (!digits) throw new Error('Empty OTP');

  await page
    .waitForFunction(
      () => /please enter the otp|enter the otp/i.test(document.body?.innerText || ''),
      { timeout: 20_000 }
    )
    .catch(() => {});

  await sleep(400);

  const multi = await page.$$('input[maxlength="1"]');
  if (multi.length >= 4) {
    for (let i = 0; i < Math.min(multi.length, digits.length); i++) {
      await multi[i].click();
      await multi[i].type(digits[i], { delay: 40 });
    }
    return;
  }

  try {
    const input = await findLoginPhoneInput(page);
    await input.click({ clickCount: 3 });
    await page.keyboard.press('Backspace');
    await page.evaluate((el) => {
      el.value = '';
    }, input);
    await input.type(digits, { delay: 50 });
    return;
  } catch (_) {
    /* fall through */
  }

  await page.keyboard.type(digits, { delay: 50 });
}

async function isOtpScreen(page) {
  return page.evaluate(() => {
    const text = document.body?.innerText || '';
    return /please enter the otp|enter the otp sent/i.test(text);
  });
}

async function isLoggedIn(page) {
  try {
    const cookies = await page.cookies('https://www.flipkart.com');
    const names = new Set(cookies.map((c) => c.name));
    const hasAuth = ['at', 'rt', 'T', 'SN', 'K-ACTION'].some((n) => names.has(n));
    const text = await page.evaluate(() => document.body?.innerText || '');
    if (/please enter the otp|request\s*otp|enter email\/mobile/i.test(text)) return false;
    if (hasAuth && !/enter email\/mobile number/i.test(text)) return true;
    if (/logout|my orders|account settings|flipkart plus zone/i.test(text)) return true;
    return false;
  } catch (_) {
    return false;
  }
}

async function saveCookies(page) {
  try {
    const cookies = await page.cookies();
    await priceDb.query(
      `INSERT INTO price_browser_sessions (session_key, cookies_json, updated_at)
       VALUES ($1, $2::jsonb, now())
       ON CONFLICT (session_key) DO UPDATE SET
         cookies_json = EXCLUDED.cookies_json,
         updated_at = now()`,
      [SESSION_KEY, JSON.stringify(cookies)]
    );
  } catch (err) {
    logger.warn({ err: err.message }, 'Could not persist Flipkart price session cookies');
  }
}

async function restoreCookies(page) {
  try {
    await priceDb.ensureSchema();
    const { rows } = await priceDb.query(
      `SELECT cookies_json FROM price_browser_sessions WHERE session_key = $1`,
      [SESSION_KEY]
    );
    const cookies = rows[0]?.cookies_json;
    if (!Array.isArray(cookies) || !cookies.length) return false;
    const sanitized = cookies.map((c) => {
      const copy = { ...c };
      if (copy.expires && copy.expires < 0) delete copy.expires;
      if (copy.sameSite && !['Strict', 'Lax', 'None'].includes(copy.sameSite)) delete copy.sameSite;
      return copy;
    });
    await page.setCookie(...sanitized);
    return true;
  } catch (err) {
    logger.warn({ err: err.message }, 'Could not restore Flipkart price cookies');
    return false;
  }
}

/**
 * Ensure Flipkart.com session.
 * Hooks: waitForOtp, onAwaitingOtp, onPreview(imageBase64, label), allowSkip
 */
async function ensureFlipkartLogin(page, { waitForOtp, onAwaitingOtp, onPreview, allowSkip = true } = {}) {
  const phone = await pricePhone();
  await applyStealth(page);

  try {
    await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 35_000 });
  } catch (navErr) {
    logger.warn({ err: navErr.message }, 'Could not open Flipkart login URL');
    if (allowSkip) {
      return { loggedIn: false, via: 'nav_error', reason: `Navigation failed: ${navErr.message}` };
    }
    throw navErr;
  }
  await sleep(1000);
  await pushPreview(page, onPreview, 'login_page');

  const restored = await restoreCookies(page);
  if (restored) {
    await page.goto('https://www.flipkart.com/', { waitUntil: 'domcontentloaded', timeout: 35_000 }).catch(() => {});
    await sleep(600);
    await pushPreview(page, onPreview, 'cookie_restore');
    if (await isLoggedIn(page)) {
      logger.info('Flipkart.com session restored from cookies');
      return { loggedIn: true, via: 'cookies' };
    }
    await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 35_000 }).catch(() => {});
    await sleep(500);
  }

  if (await isLoggedIn(page)) {
    await saveCookies(page);
    return { loggedIn: true, via: 'already' };
  }

  // Check if login form / phone field is actually present on Flipkart.com
  const input = await findLoginPhoneInput(page);
  if (!input) {
    logger.info('Flipkart.com login form / phone input not found on page — proceeding without login');
    if (allowSkip) {
      return { loggedIn: false, via: 'not_found', reason: 'Login form / phone input not found on page' };
    }
    throw new Error('Flipkart login phone input not found (search box excluded)');
  }

  if (!phone) {
    logger.info('No Flipkart phone configured — proceeding without login');
    if (allowSkip) {
      return { loggedIn: false, via: 'no_phone', reason: 'No login phone configured' };
    }
  }

  logger.info({ phone }, 'Flipkart.com login — entering phone and requesting OTP');
  try {
    await fillPhone(page, phone);
  } catch (fillErr) {
    logger.warn({ err: fillErr.message }, 'Failed to fill phone into login field');
    if (allowSkip) {
      return { loggedIn: false, via: 'fill_failed', reason: fillErr.message };
    }
    throw fillErr;
  }
  await sleep(400);
  await pushPreview(page, onPreview, 'phone_filled');

  const requested = await requestOtp(page);
  if (!requested) {
    logger.warn('Could not click Request OTP / press Enter');
    if (allowSkip) {
      return { loggedIn: false, via: 'request_failed', reason: 'Could not click Request OTP' };
    }
    throw new Error('Could not click Request OTP / press Enter');
  }
  await pushPreview(page, onPreview, 'request_otp_clicked');
  await sleep(1000);

  // Wait for OTP screen OR an error banner (do not ask user for OTP if SMS never triggered)
  let otpReady = false;
  for (let i = 0; i < 20; i++) {
    await sleep(500);
    await pushPreview(page, onPreview, `after_request_${i}`);
    if (await isOtpScreen(page)) {
      otpReady = true;
      break;
    }
    const snip = await pageSnippet(page);
    if (/incorrect|invalid|try again|blocked|captcha|unusual|maximum attempts|retry in/i.test(snip)) {
      const errMsg = `Flipkart blocked login: ${snip.slice(0, 160)}`;
      logger.warn(errMsg);
      if (allowSkip) {
        return { loggedIn: false, via: 'blocked', reason: errMsg };
      }
      throw new Error(errMsg);
    }
  }

  if (!otpReady) {
    const snip = await pageSnippet(page);
    await pushPreview(page, onPreview, 'otp_screen_missing');
    const errMsg = `OTP screen did not appear (SMS may not have been sent). Page shows: ${snip || '(empty)'}`;
    logger.warn(errMsg);
    if (allowSkip) {
      return { loggedIn: false, via: 'otp_screen_missing', reason: errMsg };
    }
    throw new Error(errMsg);
  }

  logger.info('OTP screen visible — waiting for code from dashboard or user');
  if (typeof onAwaitingOtp === 'function') await onAwaitingOtp();
  if (typeof waitForOtp !== 'function') {
    if (allowSkip) {
      return { loggedIn: false, via: 'no_otp_callback', reason: 'No waitForOtp callback' };
    }
    throw new Error('OTP required but no waitForOtp callback');
  }

  let code = null;
  try {
    code = await waitForOtp();
  } catch (waitErr) {
    logger.warn({ err: waitErr.message }, 'Wait for OTP timed out or failed — proceeding without login');
    if (allowSkip) {
      return { loggedIn: false, via: 'otp_timeout', reason: waitErr.message };
    }
    throw waitErr;
  }

  if (!code || String(code).trim().toUpperCase() === 'SKIP') {
    logger.info('OTP skipped by user or empty — proceeding without login');
    return { loggedIn: false, via: 'user_skip', reason: 'User chose to proceed without login' };
  }

  logger.info('OTP received — submitting to Flipkart.com');
  try {
    await fillOtp(page, code);
  } catch (otpErr) {
    logger.warn({ err: otpErr.message }, 'Failed to type OTP');
    if (allowSkip) {
      return { loggedIn: false, via: 'fill_otp_failed', reason: otpErr.message };
    }
    throw otpErr;
  }
  await sleep(400);
  await pushPreview(page, onPreview, 'otp_filled');

  const verified =
    (await clickButtonByText(page, /^verify$/i)) ||
    (await clickButtonByText(page, /verify/i)) ||
    (await page.keyboard.press('Enter').then(() => true));
  if (!verified) logger.warn('Verify click uncertain — continuing');

  await sleep(2500);
  await pushPreview(page, onPreview, 'after_verify');
  await page.goto('https://www.flipkart.com/', { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {});
  await sleep(800);
  await pushPreview(page, onPreview, 'home_after_login');

  if (!(await isLoggedIn(page))) {
    const stillLogin = await page.evaluate(() =>
      /request\s*otp|enter\s*email\/mobile|please enter the otp/i.test(document.body?.innerText || '')
    );
    if (stillLogin) {
      const errMsg = 'Flipkart.com login failed after OTP';
      logger.warn(errMsg);
      if (allowSkip) {
        return { loggedIn: false, via: 'login_failed', reason: errMsg };
      }
      throw new Error(errMsg);
    }
  }

  await saveCookies(page);
  logger.info('Flipkart.com login successful — keeping login tab open');
  return { loggedIn: true, via: 'otp' };
}

async function ensurePriceSessionSchema() {
  await priceDb.query(`
CREATE TABLE IF NOT EXISTS price_browser_sessions (
  session_key  TEXT PRIMARY KEY,
  cookies_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
`);
}

module.exports = {
  LOGIN_URL,
  pricePhone,
  ensureFlipkartLogin,
  ensurePriceSessionSchema,
  restoreCookies,
  saveCookies,
  isLoggedIn,
  pushPreview,
  applyStealth,
};
