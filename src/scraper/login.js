'use strict';

/**
 * Flipkart Seller Hub login — email → Next → password → Login → optional OTP.
 * Uses human-like pauses so Flipkart is less likely to treat the session as a bot.
 */

const config = require('../config');
const logger = require('../utils/logger');
const { launchBrowser, detectCaptcha, getHumanCursor } = require('./browser');

const HUMAN_PAUSE_MS = Math.max(250, Number(process.env.OFFER_HUMAN_PAUSE_MS || 350));

const USERNAME_SELECTORS = [
  "input[name='username']",
  "input[placeholder='Username or phone number or email']",
  "input[placeholder*='Username or phone' i]",
];
const PASSWORD_SELECTORS = [
  "input[name='password']",
  "input[placeholder='Enter password']",
  "input[type='password']",
];
const OTP_SELECTORS = [
  "input[placeholder*='OTP' i]",
  "input[placeholder*='otp' i]",
  "input[name*='otp' i]",
  "input[id*='otp' i]",
  "input[autocomplete='one-time-code']",
];

function rand(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function humanPause(ms = null) {
  const duration = ms != null ? ms : rand(200, 450);
  await sleep(duration);
}

async function openBrowser() {
  return launchBrowser({ persistent: true, profileName: 'chrome-seller-profile' });
}

async function clickButtonByText(page, texts) {
  const wanted = texts.map((t) => t.toLowerCase());
  const handle = await page.evaluateHandle((labels) => {
    const candidates = Array.from(
      document.querySelectorAll('button, a, input[type="submit"], [role="button"], span')
    );
    for (const el of candidates) {
      const text = (el.innerText || el.value || el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
      if (/start selling|sell online|register|sign up/i.test(text)) continue;
      if (labels.some((l) => text === l || (text.includes(l) && text.length <= l.length + 6))) {
        return el.closest('button, a, [role="button"]') || el;
      }
    }
    return null;
  }, wanted);

  const el = handle.asElement();
  if (!el) return false;
  try {
    const cursor = getHumanCursor(page);
    if (cursor) {
      await cursor.click(el);
      return true;
    }
  } catch (_) {}
  try {
    const box = await el.boundingBox();
    if (box) {
      const clickX = box.x + box.width * (0.3 + 0.4 * Math.random());
      const clickY = box.y + box.height * (0.3 + 0.4 * Math.random());
      await page.mouse.move(clickX, clickY, { steps: rand(4, 9) });
      await sleep(rand(30, 60));
      await page.mouse.down();
      await sleep(rand(30, 60));
      await page.mouse.up();
      return true;
    }
  } catch (_) {}
  await el.click().catch(() => {});
  return true;
}

async function waitForAnySelector(page, selectors, timeout = 20_000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    for (const sel of selectors) {
      const handle = await page.$(sel);
      if (handle) {
        const visible = await page.evaluate((el) => {
          const style = window.getComputedStyle(el);
          const rect = el.getBoundingClientRect();
          return (
            style.display !== 'none' &&
            style.visibility !== 'hidden' &&
            style.opacity !== '0' &&
            rect.width > 0 &&
            rect.height > 0
          );
        }, handle);
        if (visible) return sel;
      }
    }
    await sleep(250);
  }
  return null;
}

async function typeInto(page, selectors, value, timeout = 20_000) {
  const sel = await waitForAnySelector(page, selectors, timeout);
  if (!sel) return false;

  // Refuse contact-form fields (Full Name / Send Query page)
  const safe = await page.$eval(sel, (el) => {
    const ph = (el.getAttribute('placeholder') || '').toLowerCase();
    const label = (el.closest('label, div, form')?.innerText || '').toLowerCase();
    if (/full name|send query|select a topic|we are happy to help/i.test(label)) return false;
    if (/mobile number \/ email|full name/i.test(ph)) return false;
    return true;
  });
  if (!safe) {
    logger.warn({ sel }, 'Refusing to type into contact/help form field');
    return false;
  }

  const handle = await page.$(sel);
  if (!handle) return false;

  try {
    const cursor = getHumanCursor(page);
    if (cursor) {
      await cursor.click(handle);
    } else {
      const box = await handle.boundingBox();
      if (box) {
        const clickX = box.x + box.width * (0.2 + 0.3 * Math.random());
        const clickY = box.y + box.height * (0.4 + 0.2 * Math.random());
        await page.mouse.click(clickX, clickY, { delay: rand(30, 60) });
      } else {
        await handle.focus();
      }
    }
  } catch (_) {
    await handle.focus();
  }
  await sleep(rand(60, 120));

  // Select all & clear with genuine keyboard events
  await page.keyboard.down('Control');
  await page.keyboard.press('KeyA');
  await page.keyboard.up('Control');
  await sleep(rand(30, 60));
  await page.keyboard.press('Backspace');
  await sleep(rand(50, 100));

  // Type like a real human with natural rhythm (no fake dispatchEvent)
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    let d = rand(30, 75);
    if (char === '@' || char === '.' || char === '!' || char === '$') {
      d += rand(50, 100);
    }
    await page.keyboard.type(char, { delay: d });
  }
  await sleep(rand(100, 200));
  return true;
}

/** True when the public seller homepage still shows a Login CTA (not authenticated). */
async function hasHeaderLoginButton(page) {
  try {
    if (!page || page.isClosed?.()) return false;
    return await page.evaluate(() => {
      const nodes = Array.from(document.querySelectorAll('button, a, [role="button"]'));
      return nodes.some((el) => {
        const t = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
        if (t !== 'Login') return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && rect.top < 120;
      });
    }).catch(() => false);
  } catch (_) {
    return false;
  }
}

async function hasLoginModal(page) {
  try {
    return Boolean(await waitForAnySelector(page, USERNAME_SELECTORS, 800));
  } catch (_) {
    return false;
  }
}

/**
 * Returns one of: 'DASHBOARD' | 'OTP_REQUIRED' | 'LOGIN' | 'CAPTCHA' | 'UNKNOWN'
 * Strict: marketing homepage with "Seller Hub" text alone is NOT enough.
 */
async function waitForDashboard(page, { timeoutMs = 45_000 } = {}) {
  const start = Date.now();

  while (Date.now() - start < timeoutMs) {
    if (await detectCaptcha(page)) {
      return 'CAPTCHA';
    }

    let url = '';
    try {
      url = page.url() || '';
    } catch (_) {
      url = '';
    }
    const bodyText = await page.evaluate(() => document.body?.innerText || '').catch(() => '');

    const otpVisible = await page.evaluate((sels) => {
      return sels.some((s) => {
        const el = document.querySelector(s);
        if (!el) return false;
        const style = window.getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        return (
          style.display !== 'none' &&
          style.visibility !== 'hidden' &&
          rect.width > 0 &&
          rect.height > 0
        );
      });
    }, OTP_SELECTORS).catch(() => false);

    if (otpVisible || /enter\s*otp|verify\s*otp|one[-\s]?time\s*password/i.test(bodyText)) {
      return 'OTP_REQUIRED';
    }

    if (await hasLoginModal(page)) {
      return 'LOGIN';
    }

    // Still on marketing home with Login button → not logged in (give SPA 3s to settle)
    if (Date.now() - start > 3000 && (await hasHeaderLoginButton(page))) {
      return 'LOGIN';
    }

    const onAppShell =
      /index\.html/i.test(url) ||
      /#dashboard/i.test(url) ||
      /seller\.flipkart\.com\/.*dashboard/i.test(url);

    const loggedInSignals =
      /sign\s*out|log\s*out|my profile|account settings|payments|growth|inventory|advertising/i.test(
        bodyText
      ) ||
      /promo\/fk\/listV2|offerState=OPTED_IN/i.test(url) ||
      Boolean(await page.$('[data-testid^="offer-details-button-"]').catch(() => null));

    if (onAppShell && loggedInSignals) {
      return 'DASHBOARD';
    }

    // Deep dashboard URL without login CTA is usually enough
    if (/index\.html#dashboard/i.test(url) && !/login|signin/i.test(url)) {
      await humanPause(800);
      if (!(await hasHeaderLoginButton(page)) && !(await hasLoginModal(page))) {
        return 'DASHBOARD';
      }
    }

    await sleep(1000);
  }

  return 'UNKNOWN';
}

async function requestOtpIfNeeded(page, waitForOtpCallback) {
  const state = await waitForDashboard(page, { timeoutMs: 10_000 });
  if (state !== 'OTP_REQUIRED') {
    return state;
  }

  logger.info('OTP required — waiting for team member to submit via /api/otp');
  const code = await waitForOtpCallback();
  await humanPause();

  const filled = await typeInto(page, OTP_SELECTORS, code, 10_000);
  if (!filled) {
    const ok = await page.evaluate((otp) => {
      const inputs = Array.from(document.querySelectorAll('input')).filter((el) => {
        const t = (el.type || 'text').toLowerCase();
        return ['text', 'tel', 'number'].includes(t) && el.offsetParent !== null;
      });
      if (!inputs.length) return false;
      const target = inputs.find((i) => i.maxLength > 0 && i.maxLength <= 8) || inputs[0];
      target.focus();
      target.value = otp;
      target.dispatchEvent(new Event('input', { bubbles: true }));
      target.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }, code);
    if (!ok) throw new Error('OTP input field not found on page');
  }

  await humanPause();
  await clickButtonByText(page, ['verify', 'submit', 'continue', 'confirm', 'next']);
  await humanPause(2500);
  return waitForDashboard(page, { timeoutMs: 60_000 });
}

/**
 * Click ONLY the header Login button (never "Start Selling").
 * Exact element: <button data-testid="button" class="...">Login</button>
 */
async function openLoginModal(page) {
  if (await waitForAnySelector(page, USERNAME_SELECTORS, 1500)) return true;

  const handle = await page.evaluateHandle(() => {
    const isExactLogin = (el) => {
      const t = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
      return t === 'Login';
    };
    const isVisible = (el) => {
      const r = el.getBoundingClientRect();
      const s = window.getComputedStyle(el);
      return (
        r.width > 0 &&
        r.height > 0 &&
        s.display !== 'none' &&
        s.visibility !== 'hidden' &&
        r.top < 140 // header area
      );
    };

    // 1) Exact match: button[data-testid="button"] with text Login
    const testIdBtns = Array.from(document.querySelectorAll('button[data-testid="button"]'));
    const loginBtn =
      testIdBtns.find((b) => isExactLogin(b) && isVisible(b)) ||
      Array.from(document.querySelectorAll('button')).find(
        (b) => isExactLogin(b) && isVisible(b) && !/start selling/i.test(b.innerText || '')
      );

    if (!loginBtn || /start selling/i.test(loginBtn.innerText || '')) return null;
    return loginBtn;
  });

  const el = handle.asElement();
  let clicked = false;
  if (el) {
    try {
      const cursor = getHumanCursor(page);
      if (cursor) {
        await cursor.click(el);
        clicked = true;
      }
    } catch (_) {}
  }

  if (!clicked) {
    clicked = await page.evaluate(() => {
      const isExactLogin = (btn) => {
        const t = (btn.innerText || btn.textContent || '').replace(/\s+/g, ' ').trim();
        return t === 'Login' && !/start selling/i.test(t);
      };
      const b = Array.from(document.querySelectorAll('button[data-testid="button"], button')).find(isExactLogin);
      if (b) {
        b.scrollIntoView({ block: 'center', inline: 'center' });
        b.click();
        return true;
      }
      return false;
    });
  }

  if (!clicked) {
    logger.warn('Header Login button not found');
    return false;
  }

  logger.info({ clicked }, 'Clicked Seller Hub Login button (not Start Selling)');
  await humanPause();

  if (await waitForAnySelector(page, USERNAME_SELECTORS, 15_000)) return true;

  // One retry click
  await page.evaluate(() => {
    const btn = Array.from(document.querySelectorAll('button[data-testid="button"], button')).find(
      (b) => (b.innerText || '').replace(/\s+/g, ' ').trim() === 'Login'
    );
    if (btn && !/start selling/i.test(btn.innerText || '')) btn.click();
  });
  await humanPause();
  return !!(await waitForAnySelector(page, USERNAME_SELECTORS, 10_000));
}

/**
 * Full login flow: open Login → email → Next → password → Login → optional OTP.
 */
async function loginToDashboard(page, { email, password, waitForOtpCallback, onCaptchaCallback }) {
  logger.info({ email }, 'Starting Flipkart seller login');

  await page.goto(config.sellerHomeUrl, { waitUntil: 'networkidle2', timeout: 90_000 }).catch(() =>
    page.goto(config.sellerHomeUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 })
  );
  await humanPause(1500);

  const opened = await openLoginModal(page);
  if (!opened) {
    throw new Error('Could not open Flipkart login modal — Login button / username field not found');
  }
  await humanPause();

  const emailOk = await typeInto(page, USERNAME_SELECTORS, email, 15_000);
  if (!emailOk) {
    throw new Error('Could not find Flipkart email/username field');
  }

  await clickButtonByText(page, ['next']);
  await humanPause();

  const passSel = await waitForAnySelector(page, PASSWORD_SELECTORS, 25_000);
  if (!passSel) {
    await page.keyboard.press('Enter');
    await humanPause();
    const retry = await waitForAnySelector(page, PASSWORD_SELECTORS, 15_000);
    if (!retry) throw new Error('Could not find Flipkart password field');
  }

  const passOk = await typeInto(page, PASSWORD_SELECTORS, password, 10_000);
  if (!passOk) {
    throw new Error('Could not find Flipkart password field');
  }

  // Submit Login inside the auth modal (target submit element below password field)
  const submitCoords = await page.evaluate(() => {
    const pwd = document.querySelector("input[name='password'], input[type='password']");
    if (!pwd) return null;
    const pwdRect = pwd.getBoundingClientRect();
    const candidates = Array.from(document.querySelectorAll('button, [role="button"], div, span, input[type="submit"]'));
    const blueBtn = candidates.find((el) => {
      const t = (el.innerText || el.value || '').replace(/\s+/g, ' ').trim();
      const r = el.getBoundingClientRect();
      return (
        /^login$/i.test(t) &&
        r.top > pwdRect.bottom &&
        r.top < pwdRect.bottom + 250 &&
        r.width > 100 &&
        r.height >= 25
      );
    });
    if (blueBtn) {
      const r = blueBtn.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }
    return null;
  }).catch(() => null);

  if (submitCoords) {
    const cursor = getHumanCursor(page);
    if (cursor && cursor.clickAt) {
      await cursor.clickAt(submitCoords.x, submitCoords.y);
    } else {
      await page.mouse.move(submitCoords.x, submitCoords.y, { steps: 5 });
      await humanPause(200);
      await page.mouse.click(submitCoords.x, submitCoords.y, { delay: 50 });
    }
  } else {
    await page.keyboard.press('Enter');
  }
  await humanPause(2000);

  let state = await waitForDashboard(page, { timeoutMs: 45_000 });

  if (state === 'CAPTCHA') {
    try {
      const { attemptAutoSolve } = require('../utils/captchaSolver');
      const autoSolved = await attemptAutoSolve(page);
      if (autoSolved) {
        await humanPause(2500);
        state = await waitForDashboard(page, { timeoutMs: 15000 });
      }
    } catch (_) {}
    if (state === 'CAPTCHA' && onCaptchaCallback) {
      state = await onCaptchaCallback({ page });
    }
    if (state === 'CAPTCHA') {
      throw new Error('Flipkart Seller Hub session has expired and login requires CAPTCHA on the VPS. Please solve on the Live Preview or import fresh session cookies in Settings.');
    }
  }

  if (state === 'OTP_REQUIRED') {
    if (!waitForOtpCallback) {
      throw new Error('OTP required but no waitForOtpCallback provided');
    }
    state = await requestOtpIfNeeded(page, waitForOtpCallback);
  }

  if (state === 'CAPTCHA') {
    if (onCaptchaCallback) {
      state = await onCaptchaCallback({ page });
    }
    if (state === 'CAPTCHA') {
      throw new Error('CAPTCHA detected after OTP. Please solve on the Live Preview or import fresh session cookies in Settings.');
    }
  }

  if (state !== 'DASHBOARD') {
    // Try landing on dashboard URL once more
    await page
      .goto('https://seller.flipkart.com/index.html#dashboard', {
        waitUntil: 'domcontentloaded',
        timeout: 60_000,
      })
      .catch(() => {});
    await humanPause(2000);
    state = await waitForDashboard(page, { timeoutMs: 20_000 });
  }

  if (state !== 'DASHBOARD') {
    throw new Error(`Login did not reach dashboard (state=${state}, url=${page.url()})`);
  }

  logger.info('Login successful — dashboard loaded');
  return state;
}

module.exports = {
  openBrowser,
  loginToDashboard,
  waitForDashboard,
  requestOtpIfNeeded,
  openLoginModal,
  humanPause,
  hasHeaderLoginButton,
  hasLoginModal,
};
