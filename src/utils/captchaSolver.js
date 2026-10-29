'use strict';

const https = require('https');
const logger = require('./logger');

function httpRequest(url, options = {}, data = null) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, options, (res) => {
      let body = '';
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(body) });
        } catch (_) {
          resolve({ status: res.statusCode, body });
        }
      });
    });
    req.on('error', reject);
    req.setTimeout(options.timeout || 30000, () => {
      req.destroy();
      reject(new Error('HTTP request timed out'));
    });
    if (data) {
      req.write(typeof data === 'string' ? data : JSON.stringify(data));
    }
    req.end();
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Extract reCAPTCHA Enterprise sitekey from page.
 */
async function extractSiteKey(page) {
  if (!page || page.isClosed?.()) return null;
  return await page.evaluate(() => {
    const iframes = Array.from(
      document.querySelectorAll('iframe[src*="recaptcha"], iframe[src*="google.com/recaptcha"]')
    );
    for (const f of iframes) {
      const match = f.src.match(/[?&]k=([^&]+)/);
      if (match && match[1]) return match[1];
    }
    const widget = document.querySelector('[data-sitekey]');
    if (widget) return widget.getAttribute('data-sitekey');
    return null;
  }).catch(() => null);
}

/**
 * Solve reCAPTCHA Enterprise using 2Captcha API.
 */
async function solveWith2Captcha(apiKey, sitekey, pageUrl) {
  logger.info({ sitekey }, 'Requesting 2Captcha reCAPTCHA Enterprise solve');
  const createRes = await httpRequest(
    `https://2captcha.com/in.php?key=${encodeURIComponent(apiKey)}&method=userrecaptcha&googlekey=${encodeURIComponent(sitekey)}&pageurl=${encodeURIComponent(pageUrl)}&enterprise=1&json=1`
  );

  if (!createRes.body || createRes.body.status !== 1) {
    throw new Error(`2Captcha create task failed: ${JSON.stringify(createRes.body)}`);
  }

  const requestId = createRes.body.request;
  const start = Date.now();
  const timeoutMs = 120000;

  while (Date.now() - start < timeoutMs) {
    await sleep(5000);
    const pollRes = await httpRequest(
      `https://2captcha.com/res.php?key=${encodeURIComponent(apiKey)}&action=get&id=${encodeURIComponent(requestId)}&json=1`
    );
    if (pollRes.body?.status === 1) {
      logger.info('2Captcha successfully solved reCAPTCHA Enterprise challenge');
      return pollRes.body.request;
    }
    if (pollRes.body?.request !== 'CAPCHA_NOT_READY') {
      throw new Error(`2Captcha error: ${pollRes.body?.request || 'unknown'}`);
    }
  }
  throw new Error('2Captcha timed out waiting for token');
}

/**
 * Solve reCAPTCHA Enterprise using CapSolver API.
 */
async function solveWithCapSolver(apiKey, sitekey, pageUrl) {
  logger.info({ sitekey }, 'Requesting CapSolver reCAPTCHA Enterprise solve');
  const taskData = {
    clientKey: apiKey,
    task: {
      type: 'ReCaptchaV2EnterpriseTaskProxyLess',
      websiteURL: pageUrl,
      websiteKey: sitekey,
    },
  };

  const createRes = await httpRequest('https://api.capsolver.com/createTask', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
  }, taskData);

  if (createRes.body?.errorId !== 0) {
    throw new Error(`CapSolver createTask error: ${createRes.body?.errorDescription || JSON.stringify(createRes.body)}`);
  }

  const taskId = createRes.body.taskId;
  const start = Date.now();
  const timeoutMs = 120000;

  while (Date.now() - start < timeoutMs) {
    await sleep(3500);
    const pollRes = await httpRequest('https://api.capsolver.com/getTaskResult', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    }, { clientKey: apiKey, taskId });

    if (pollRes.body?.status === 'ready') {
      logger.info('CapSolver successfully solved reCAPTCHA Enterprise challenge');
      return pollRes.body.solution?.gRecaptchaResponse;
    }
    if (pollRes.body?.status === 'failed') {
      throw new Error(`CapSolver failed: ${pollRes.body?.errorDescription || 'unknown'}`);
    }
  }
  throw new Error('CapSolver timed out waiting for token');
}

/**
 * Inject the solution token into the page and invoke the reCAPTCHA callback.
 */
async function injectToken(page, token) {
  if (!page || page.isClosed?.() || !token) return false;
  return await page.evaluate((solToken) => {
    // 1. Inject into all g-recaptcha-response inputs
    const elements = document.querySelectorAll(
      '#g-recaptcha-response, [name="g-recaptcha-response"], textarea[id*="g-recaptcha"]'
    );
    for (const el of elements) {
      el.innerHTML = solToken;
      el.value = solToken;
      el.style.display = 'block';
    }

    // 2. Locate and invoke callback in ___grecaptcha_cfg
    let invoked = false;
    try {
      if (window.___grecaptcha_cfg && window.___grecaptcha_cfg.clients) {
        for (const cid of Object.keys(window.___grecaptcha_cfg.clients)) {
          const client = window.___grecaptcha_cfg.clients[cid];
          const findCallback = (obj, depth = 0) => {
            if (!obj || depth > 5 || invoked) return;
            for (const k of Object.keys(obj)) {
              if (k === 'callback' && typeof obj[k] === 'function') {
                obj[k](solToken);
                invoked = true;
                return;
              }
              if (obj[k] && typeof obj[k] === 'object') {
                findCallback(obj[k], depth + 1);
              }
            }
          };
          findCallback(client);
        }
      }
    } catch (_) {}

    return invoked || elements.length > 0;
  }, token).catch(() => false);
}

/**
 * Main helper: auto-solve if solver API key is configured in settings or env.
 */
async function attemptAutoSolve(page) {
  const settings = require('./settings');
  const twoCaptchaKey = (await settings.getSetting('twocaptcha_api_key').catch(() => null)) || process.env.TWOCAPTCHA_API_KEY;
  const capSolverKey = (await settings.getSetting('capsolver_api_key').catch(() => null)) || process.env.CAPSOLVER_API_KEY;

  if (!twoCaptchaKey && !capSolverKey) {
    return false;
  }

  const sitekey = await extractSiteKey(page);
  if (!sitekey) {
    logger.warn('Could not detect reCAPTCHA sitekey on page for auto-solver');
    return false;
  }

  const pageUrl = page.url() || 'https://seller.flipkart.com';
  let token = null;

  try {
    if (capSolverKey) {
      token = await solveWithCapSolver(capSolverKey, sitekey, pageUrl);
    } else if (twoCaptchaKey) {
      token = await solveWith2Captcha(twoCaptchaKey, sitekey, pageUrl);
    }

    if (token) {
      const injected = await injectToken(page, token);
      logger.info({ injected }, 'reCAPTCHA Enterprise token injected into page');
      return true;
    }
  } catch (err) {
    logger.warn({ err: err.message }, 'Auto-solve reCAPTCHA attempt failed');
  }

  return false;
}

module.exports = {
  extractSiteKey,
  attemptAutoSolve,
  injectToken,
  solveWith2Captcha,
  solveWithCapSolver,
};
