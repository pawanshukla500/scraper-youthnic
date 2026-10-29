'use strict';

const offerDb = require('../db/offerDb');
const logger = require('./logger');
const settings = require('./settings');
const { launchBrowser, closeBrowser, preparePage, restoreSession, captureSession, getHumanCursor } = require('../scraper/browser');

const IDLE_TIMEOUT_MS = 15 * 60 * 1000; // 15 minutes max idle
const PREVIEW_INTERVAL_MS = 1500; // 1.5s preview refresh while active

class RemoteBrowserManager {
  constructor() {
    this.browser = null;
    this.page = null;
    this.startedAt = null;
    this.lastActivityAt = null;
    this.isStarting = false;
    this.idleTimer = null;
    this.previewTimer = null;
    this.currentPreview = null;
    this.previewAt = null;
    this.sellerEmail = null;
  }

  _touch() {
    this.lastActivityAt = new Date().toISOString();
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      logger.info('Remote browser idle timeout reached — auto closing to save memory');
      this.closeSession().catch(() => null);
    }, IDLE_TIMEOUT_MS);
  }

  async startSession({ url = 'https://seller.flipkart.com', restoreSavedSession = true } = {}) {
    if (this.isStarting) {
      throw new Error('Remote browser is already initializing');
    }

    if (this.browser && this.page && !this.page.isClosed()) {
      this._touch();
      if (url && this.page.url() !== url) {
        await this.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => null);
        await this.capturePreview();
      }
      return this.getStatus();
    }

    this.isStarting = true;
    try {
      // Clean any stale session
      await this.closeSession().catch(() => null);

      const creds = await settings.getSellerCredentials({ fresh: true }).catch(() => ({}));
      this.sellerEmail = creds.email || '';

      logger.info({ url }, 'Starting interactive remote Chromium session');
      this.browser = await launchBrowser({ persistent: true, profileName: 'chrome-seller-profile' });
      this.page = await this.browser.newPage();
      await preparePage(this.page);
      await this.page.setUserAgent(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
      );
      await this.page.setViewport({ width: 1366, height: 900 });

      if (restoreSavedSession && this.sellerEmail) {
        const { rows } = await offerDb.query(
          'SELECT * FROM seller_sessions WHERE seller_email = $1',
          [this.sellerEmail]
        ).catch(() => ({ rows: [] }));
        if (rows[0] && Array.isArray(rows[0].cookies_json) && rows[0].cookies_json.length) {
          logger.info('Restoring existing seller session into remote browser');
          await restoreSession(this.page, rows[0]).catch(() => null);
        }
      }

      await this.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch((e) => {
        logger.warn({ err: e.message }, 'Initial remote navigation timeout (continuing)');
      });

      this.startedAt = new Date().toISOString();
      this._touch();

      // Take initial preview
      await this.capturePreview();

      // Start periodic preview refresh loop
      if (this.previewTimer) clearInterval(this.previewTimer);
      this.previewTimer = setInterval(() => {
        this.capturePreview().catch(() => null);
      }, PREVIEW_INTERVAL_MS);

      logger.info('Remote browser ready for user interaction');
      return this.getStatus();
    } finally {
      this.isStarting = false;
    }
  }

  async capturePreview() {
    if (!this.page || this.page.isClosed()) return null;
    try {
      const shot = await this.page.screenshot({
        encoding: 'base64',
        type: 'jpeg',
        quality: 60,
        fullPage: false,
      });
      if (shot) {
        this.currentPreview = shot;
        this.previewAt = new Date().toISOString();
      }
      return shot;
    } catch (_) {
      return null;
    }
  }

  async getStatus() {
    const active = Boolean(this.browser && this.page && !this.page.isClosed());
    let currentUrl = '';
    let pageTitle = '';
    if (active) {
      try {
        currentUrl = this.page.url();
        pageTitle = await this.page.title();
      } catch (_) {}
    }

    return {
      active,
      url: currentUrl,
      title: pageTitle,
      startedAt: this.startedAt,
      lastActivityAt: this.lastActivityAt,
      previewAt: this.previewAt,
      hasPreview: Boolean(this.currentPreview),
      sellerEmail: this.sellerEmail,
    };
  }

  getPreview() {
    if (!this.currentPreview) return null;
    return {
      image: this.currentPreview,
      at: this.previewAt,
      url: this.page && !this.page.isClosed() ? this.page.url() : '',
    };
  }

  async click(x, y) {
    if (!this.page || this.page.isClosed()) {
      throw new Error('No active remote browser session');
    }
    this._touch();

    const targetX = Math.max(0, Math.min(1366, Math.round(Number(x))));
    const targetY = Math.max(0, Math.min(900, Math.round(Number(y))));

    logger.info({ x: targetX, y: targetY }, 'Remote browser click');
    const cursor = getHumanCursor(this.page);
    if (cursor && cursor.clickAt) {
      await cursor.clickAt(targetX, targetY);
    } else {
      await this.page.mouse.move(targetX, targetY, { steps: 5 });
      await new Promise((r) => setTimeout(r, 40));
      await this.page.mouse.down();
      await new Promise((r) => setTimeout(r, 60));
      await this.page.mouse.up();
    }

    // Allow page DOM / JS events to process
    await new Promise((r) => setTimeout(r, 350));
    await this.capturePreview();

    return this.getPreview();
  }

  async type(text) {
    if (!this.page || this.page.isClosed()) {
      throw new Error('No active remote browser session');
    }
    if (typeof text !== 'string') return this.getPreview();
    this._touch();

    logger.info({ length: text.length }, 'Remote browser typing');
    await this.page.keyboard.type(text, { delay: 40 });

    await new Promise((r) => setTimeout(r, 200));
    await this.capturePreview();

    return this.getPreview();
  }

  async pressKey(key) {
    if (!this.page || this.page.isClosed()) {
      throw new Error('No active remote browser session');
    }
    this._touch();

    logger.info({ key }, 'Remote browser key press');
    await this.page.keyboard.press(key);

    await new Promise((r) => setTimeout(r, 300));
    await this.capturePreview();

    return this.getPreview();
  }

  async scroll(deltaY = 300) {
    if (!this.page || this.page.isClosed()) {
      throw new Error('No active remote browser session');
    }
    this._touch();

    await this.page.mouse.wheel({ deltaY: Number(deltaY) || 300 });
    await new Promise((r) => setTimeout(r, 250));
    await this.capturePreview();

    return this.getPreview();
  }

  async navigate(url) {
    if (!this.page || this.page.isClosed()) {
      throw new Error('No active remote browser session');
    }
    this._touch();

    logger.info({ url }, 'Remote browser navigate');
    await this.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await new Promise((r) => setTimeout(r, 500));
    await this.capturePreview();

    return this.getPreview();
  }

  async autoFillLogin() {
    if (!this.page || this.page.isClosed()) {
      throw new Error('No active remote browser session');
    }
    this._touch();

    const creds = await settings.getSellerCredentials({ fresh: true });
    if (!creds.email || !creds.password) {
      throw new Error('Flipkart Seller email and password are not configured in Admin Settings.');
    }

    logger.info({ email: creds.email }, 'Auto-filling Flipkart login credentials in remote session');

    // 1. Try to open login modal if not already open
    await this.page.evaluate(() => {
      const isLoginBtn = (el) => {
        const t = (el.innerText || el.textContent || '').trim();
        return t === 'Login' && !/start selling/i.test(t);
      };
      const btn = Array.from(document.querySelectorAll('button, a, [role="button"]')).find(isLoginBtn);
      if (btn) btn.click();
    }).catch(() => null);

    await new Promise((r) => setTimeout(r, 1200));

    // 2. Type email into username field
    const typedEmail = await this.page.evaluate((email) => {
      const inputs = Array.from(document.querySelectorAll("input[name='username'], input[placeholder*='Username' i], input[type='text'], input[type='email']"));
      const target = inputs.find((i) => {
        const r = i.getBoundingClientRect();
        return r.width > 50 && r.height > 20;
      });
      if (target) {
        target.focus();
        target.value = '';
        return true;
      }
      return false;
    }, creds.email);

    if (typedEmail) {
      await this.page.keyboard.type(creds.email, { delay: 30 });
      await new Promise((r) => setTimeout(r, 400));

      // Click Next
      await this.page.evaluate(() => {
        const buttons = Array.from(document.querySelectorAll('button, input[type="submit"], [role="button"]'));
        const nextBtn = buttons.find((b) => (b.innerText || b.value || '').trim().toLowerCase() === 'next');
        if (nextBtn) nextBtn.click();
      }).catch(() => null);

      await new Promise((r) => setTimeout(r, 1500));
    }

    // 3. Type password if password field is visible
    const typedPassword = await this.page.evaluate((pwd) => {
      const passInput = document.querySelector("input[name='password'], input[type='password']");
      if (passInput) {
        passInput.focus();
        passInput.value = '';
        return true;
      }
      return false;
    }, creds.password);

    if (typedPassword) {
      await this.page.keyboard.type(creds.password, { delay: 30 });
      await new Promise((r) => setTimeout(r, 400));
    }

    await this.capturePreview();
    return {
      success: true,
      message: 'Email and password entered. Complete any verification/CAPTCHA and click Login.',
      preview: this.getPreview(),
    };
  }

  async saveSession() {
    if (!this.page || this.page.isClosed()) {
      throw new Error('No active remote browser session to save');
    }

    const { cookies, localStorageData } = await captureSession(this.page);
    const email = this.sellerEmail || 'Vbexports@outlook.com';

    await offerDb.query(
      `INSERT INTO seller_sessions (seller_email, cookies_json, local_storage, is_logged_in, last_validated_at, updated_at)
       VALUES ($1, $2::jsonb, $3::jsonb, TRUE, now(), now())
       ON CONFLICT (seller_email) DO UPDATE SET
         cookies_json = EXCLUDED.cookies_json,
         local_storage = EXCLUDED.local_storage,
         is_logged_in = TRUE,
         last_validated_at = now(),
         updated_at = now()`,
      [email, JSON.stringify(cookies), JSON.stringify(localStorageData)]
    );

    const hasConnectSid = cookies.some((c) => c.name === 'connect.sid');
    logger.info({ email, cookieCount: cookies.length, hasConnectSid }, 'Saved remote browser session to database');

    return {
      success: true,
      email,
      cookieCount: cookies.length,
      hasConnectSid,
      url: this.page.url(),
    };
  }

  async closeSession() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.previewTimer) {
      clearInterval(this.previewTimer);
      this.previewTimer = null;
    }

    if (this.browser) {
      try {
        await closeBrowser(this.browser);
      } catch (err) {
        logger.warn({ err: err.message }, 'Error closing remote browser');
      }
    }

    this.browser = null;
    this.page = null;
    this.startedAt = null;
    this.lastActivityAt = null;
    this.currentPreview = null;
    this.previewAt = null;
    logger.info('Remote browser session closed');
    return { success: true };
  }
}

module.exports = new RemoteBrowserManager();
