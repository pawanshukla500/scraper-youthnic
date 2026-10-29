'use strict';

const db = require('../db');
const logger = require('./logger');
const settings = require('./settings');
const { recordEmailDelivery } = require('./emailActivity');

/** Default Flipkart price-change report recipients */
const DEFAULT_PRICE_CHANGE_TO = [
  'vaibhav@vbexports.co.in',
  'listings@vbexports.co.in',
  'listings2@vbexports.co.in',
];

function parseEmailList(raw) {
  return String(raw || '')
    .split(/[,;\n]+/)
    .map((s) => s.trim())
    .filter((s) => s && /@/.test(s));
}

async function logAlert(kind, message, meta = {}) {
  try {
    await db.query(
      `INSERT INTO alert_log (kind, message, meta) VALUES ($1,$2,$3::jsonb)`,
      [kind, message, JSON.stringify(meta || {})]
    );
  } catch (err) {
    logger.warn({ err: err.message }, 'alert_log insert failed');
  }
}

function defaultFromAddress(domain) {
  return (
    process.env.RESEND_FROM ||
    process.env.MAILERSEND_FROM ||
    process.env.MAILGUN_FROM ||
    `Scraper Alerts <fk_Scaper@${domain || 'youthnic.shop'}>`
  );
}

function parseMailbox(raw) {
  const value = String(raw || '').trim();
  const formatted = value.match(/^\s*"?([^"<]*)"?\s*<\s*([^<>\s]+@[^<>\s]+)\s*>\s*$/);
  if (formatted) {
    const name = formatted[1].trim();
    return { email: formatted[2].trim(), ...(name ? { name } : {}) };
  }
  return { email: value };
}

function mailboxes(raw) {
  const list = Array.isArray(raw) ? raw : parseEmailList(raw);
  return list.map(parseMailbox).filter((item) => item.email && /@/.test(item.email));
}

function normalizeResendMailbox(raw) {
  const mailbox = parseMailbox(raw);
  if (!mailbox.email) return '';
  return mailbox.name ? `${mailbox.name} <${mailbox.email}>` : mailbox.email;
}

function normalizeResendMailboxList(raw) {
  return mailboxes(raw).map((mailbox) =>
    mailbox.name ? `${mailbox.name} <${mailbox.email}>` : mailbox.email
  );
}

/**
 * Send email via Resend's Email API.
 * Env: RESEND_API_KEY, RESEND_FROM, optional RESEND_API_BASE.
 */
async function sendResend({
  kind,
  to,
  cc,
  bcc,
  subject,
  text,
  html,
  from: fromOverride,
  attachments = [],
}) {
  const apiKey = String(process.env.RESEND_API_KEY || '').trim();
  const domain =
    process.env.RESEND_DOMAIN ||
    process.env.MAILERSEND_DOMAIN ||
    process.env.MAILGUN_DOMAIN ||
    'youthnic.shop';
  const from = normalizeResendMailbox(fromOverride || defaultFromAddress(domain));
  const base = (process.env.RESEND_API_BASE || 'https://api.resend.com').replace(/\/$/, '');
  const delivery = {
    provider: 'resend',
    kind,
    subject: subject || '[Scraper] Alert',
    sender: from,
    to,
    cc,
    bcc,
    attachments,
  };

  if (!apiKey) {
    logger.warn('RESEND_API_KEY missing - email not sent via Resend');
    await recordEmailDelivery({
      ...delivery,
      status: 'skipped',
      errorMessage: 'RESEND_API_KEY missing',
    });
    return false;
  }

  const toList = normalizeResendMailboxList(to);
  if (!toList.length) {
    logger.warn('No alert recipients (to) configured');
    await recordEmailDelivery({
      ...delivery,
      status: 'skipped',
      errorMessage: 'No recipients configured',
    });
    return false;
  }

  const payload = {
    from,
    to: toList,
    subject: subject || '[Scraper] Alert',
  };
  const ccList = normalizeResendMailboxList(cc);
  const bccList = normalizeResendMailboxList(bcc);
  if (ccList.length) payload.cc = ccList;
  if (bccList.length) payload.bcc = bccList;
  if (text) payload.text = String(text);
  if (html) payload.html = String(html);
  if (!payload.text && !payload.html) payload.text = payload.subject;
  if (attachments.length) {
    payload.attachments = attachments.map((att) => {
      const bytes = Buffer.isBuffer(att.content)
        ? att.content
        : Buffer.from(att.content || []);
      return {
        filename: att.filename || 'attachment.bin',
        content: bytes.toString('base64'),
      };
    });
  }

  let res;
  let responseBody = {};
  try {
    res = await fetch(`${base}/emails`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': 'flipkart-scraper/1.0',
      },
      body: JSON.stringify(payload),
    });
    const textBody = await res.text().catch(() => '');
    try {
      responseBody = textBody ? JSON.parse(textBody) : {};
    } catch (_) {
      responseBody = { raw: textBody };
    }
  } catch (err) {
    logger.warn({ err: err.message }, 'Resend request failed');
    await recordEmailDelivery({ ...delivery, status: 'failed', errorMessage: err.message });
    return false;
  }

  const messageId = responseBody?.id || null;
  if (!res.ok || !messageId) {
    const errMessage =
      responseBody?.message ||
      responseBody?.error ||
      responseBody?.raw ||
      (messageId ? 'Resend response rejected' : 'No message ID returned');
    logger.warn({ status: res.status, body: String(errMessage).slice(0, 400) }, 'Resend send failed');
    await recordEmailDelivery({
      ...delivery,
      messageId,
      status: 'failed',
      responseStatus: res.status,
      errorMessage: String(errMessage || ''),
      providerPayload: responseBody || {},
    });
    return false;
  }

  await recordEmailDelivery({
    ...delivery,
    messageId,
    status: 'queued',
    responseStatus: res.status,
    providerPayload: responseBody || {},
  });
  logger.info({ messageId }, 'Resend email queued');
  return true;
}

/**
 * Send email via MailerSend's asynchronous Email API.
 * Existing MAILGUN_FROM / MAILGUN_DOMAIN values remain valid fallbacks so the
 * production migration only requires adding MAILERSEND_API_TOKEN.
 */
async function sendMailerSend({
  kind,
  to,
  cc,
  bcc,
  subject,
  text,
  html,
  from: fromOverride,
  attachments = [],
}) {
  const apiToken = String(
    process.env.MAILERSEND_API_TOKEN || process.env.MAILERSEND_API_KEY || ''
  ).trim();
  const domain = process.env.MAILERSEND_DOMAIN || process.env.MAILGUN_DOMAIN || 'youthnic.shop';
  const from = parseMailbox(fromOverride || defaultFromAddress(domain));
  if (process.env.MAILERSEND_FROM_NAME) from.name = process.env.MAILERSEND_FROM_NAME;
  const base = (process.env.MAILERSEND_API_BASE || 'https://api.mailersend.com').replace(/\/$/, '');
  const delivery = {
    provider: 'mailersend',
    kind,
    subject: subject || '[Scraper] Alert',
    sender: from.email,
    to,
    cc,
    bcc,
    attachments,
  };

  if (!apiToken) {
    logger.warn('MAILERSEND_API_TOKEN missing — email not sent via MailerSend');
    await recordEmailDelivery({
      ...delivery,
      status: 'skipped',
      errorMessage: 'MAILERSEND_API_TOKEN missing',
    });
    return false;
  }

  const toList = mailboxes(to);
  if (!toList.length) {
    logger.warn('No alert recipients (to) configured');
    await recordEmailDelivery({
      ...delivery,
      status: 'skipped',
      errorMessage: 'No recipients configured',
    });
    return false;
  }

  const payload = {
    from,
    to: toList,
    subject: subject || '[Scraper] Alert',
  };
  const ccList = mailboxes(cc);
  const bccList = mailboxes(bcc);
  if (ccList.length) payload.cc = ccList;
  if (bccList.length) payload.bcc = bccList;
  if (text) payload.text = String(text);
  if (html) payload.html = String(html);
  if (!payload.text && !payload.html) payload.text = payload.subject;
  if (attachments.length) {
    payload.attachments = attachments.map((att) => {
      const bytes = Buffer.isBuffer(att.content)
        ? att.content
        : Buffer.from(att.content || []);
      return {
        content: bytes.toString('base64'),
        filename: att.filename || 'attachment.bin',
        disposition: 'attachment',
      };
    });
  }

  let res;
  try {
    res = await fetch(`${base}/v1/email`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    logger.warn({ err: err.message }, 'MailerSend request failed');
    await recordEmailDelivery({ ...delivery, status: 'failed', errorMessage: err.message });
    return false;
  }

  const messageId = res.headers.get('x-message-id');
  if (!res.ok || !messageId) {
    const errBody = await res.text().catch(() => '');
    logger.warn(
      { status: res.status, body: errBody.slice(0, 400) },
      res.ok ? 'MailerSend accepted no deliverable recipients' : 'MailerSend send failed'
    );
    await recordEmailDelivery({
      ...delivery,
      messageId,
      status: 'failed',
      responseStatus: res.status,
      errorMessage: errBody || (messageId ? 'MailerSend response rejected' : 'No message ID returned'),
    });
    return false;
  }

  await recordEmailDelivery({
    ...delivery,
    messageId,
    status: 'queued',
    responseStatus: res.status,
  });
  logger.info({ messageId }, 'MailerSend email queued');
  return true;
}

/**
 * Temporary legacy fallback. Remove after MAILERSEND_API_TOKEN has been
 * verified in production.
 * Env: MAILGUN_API_KEY, MAILGUN_DOMAIN, MAILGUN_FROM
 * @param {{ to: string|string[], cc?: string|string[], bcc?: string|string[],
 *   subject?: string, text?: string, html?: string, from?: string,
 *   attachments?: { filename: string, content: Buffer|Uint8Array, contentType?: string }[] }} opts
 */
async function sendMailgunLegacy({ kind, to, cc, bcc, subject, text, html, from: fromOverride, attachments = [] }) {
  const apiKey = process.env.MAILGUN_API_KEY || '';
  const domain = process.env.MAILGUN_DOMAIN || 'youthnic.shop';
  const from = fromOverride || defaultFromAddress(domain);
  const base = (process.env.MAILGUN_API_BASE || 'https://api.mailgun.net').replace(/\/$/, '');
  const delivery = {
    provider: 'mailgun',
    kind,
    subject: subject || '[Scraper] Alert',
    sender: from,
    to,
    cc,
    bcc,
    attachments,
  };

  if (!apiKey) {
    logger.warn('MAILGUN_API_KEY missing — email not sent');
    await recordEmailDelivery({ ...delivery, status: 'skipped', errorMessage: 'MAILGUN_API_KEY missing' });
    return false;
  }

  const toList = Array.isArray(to) ? to : parseEmailList(to);
  if (!toList.length) {
    logger.warn('No alert recipients (to) configured');
    await recordEmailDelivery({ ...delivery, status: 'skipped', errorMessage: 'No recipients configured' });
    return false;
  }

  const ccList = Array.isArray(cc) ? cc : parseEmailList(cc);
  const bccList = Array.isArray(bcc) ? bcc : parseEmailList(bcc);
  const auth = Buffer.from(`api:${apiKey}`).toString('base64');
  const url = `${base}/v3/${domain}/messages`;

  let res;
  try {
    if (attachments.length) {
      const form = new FormData();
      form.append('from', from);
      form.append('to', toList.join(', '));
      if (ccList.length) form.append('cc', ccList.join(', '));
      if (bccList.length) form.append('bcc', bccList.join(', '));
      form.append('subject', subject || '[Scraper] Alert');
      if (text) form.append('text', text);
      if (html) form.append('html', html);
      for (const att of attachments) {
        const filename = att.filename || 'attachment.bin';
        const type =
          att.contentType ||
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
        const bytes = Buffer.isBuffer(att.content)
          ? att.content
          : Buffer.from(att.content || []);
        form.append('attachment', new Blob([bytes], { type }), filename);
      }
      res = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Basic ${auth}` },
        body: form,
      });
    } else {
      const body = new URLSearchParams();
      body.set('from', from);
      body.set('to', toList.join(', '));
      if (ccList.length) body.set('cc', ccList.join(', '));
      if (bccList.length) body.set('bcc', bccList.join(', '));
      body.set('subject', subject || '[Scraper] Alert');
      if (text) body.set('text', text);
      if (html) body.set('html', html);

      res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${auth}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: body.toString(),
      });
    }
  } catch (err) {
    logger.warn({ err: err.message }, 'Mailgun request failed');
    await recordEmailDelivery({ ...delivery, status: 'failed', errorMessage: err.message });
    return false;
  }

  if (!res.ok) {
    const errBody = await res.text().catch(() => '');
    logger.warn({ status: res.status, body: errBody.slice(0, 400) }, 'Mailgun send failed');
    await recordEmailDelivery({
      ...delivery,
      status: 'failed',
      responseStatus: res.status,
      errorMessage: errBody,
    });
    return false;
  }
  const responseBody = await res.text().catch(() => '');
  let messageId = null;
  try {
    messageId = JSON.parse(responseBody)?.id || null;
  } catch (_) {
    messageId = null;
  }
  await recordEmailDelivery({
    ...delivery,
    messageId,
    status: 'accepted',
    responseStatus: res.status,
  });
  return true;
}

async function sendEmail(opts) {
  const selected = String(process.env.EMAIL_PROVIDER || 'auto').trim().toLowerCase();
  if (selected === 'resend') return sendResend(opts);
  if (selected === 'mailersend') return sendMailerSend(opts);
  if (selected === 'mailgun') return sendMailgunLegacy(opts);
  if (selected !== 'auto') {
    logger.warn({ selected }, 'Unknown EMAIL_PROVIDER — email not sent');
    await recordEmailDelivery({
      provider: selected || 'unknown',
      kind: opts.kind,
      subject: opts.subject,
      sender: opts.from,
      to: opts.to,
      cc: opts.cc,
      bcc: opts.bcc,
      attachments: opts.attachments,
      status: 'skipped',
      errorMessage: `Unknown EMAIL_PROVIDER: ${selected || '(empty)'}`,
    });
    return false;
  }
  if (process.env.RESEND_API_KEY) {
    return sendResend(opts);
  }
  if (process.env.MAILERSEND_API_TOKEN || process.env.MAILERSEND_API_KEY) {
    return sendMailerSend(opts);
  }
  if (process.env.MAILGUN_API_KEY) {
    logger.warn('MAILERSEND_API_TOKEN missing — using temporary Mailgun fallback');
    return sendMailgunLegacy(opts);
  }
  logger.warn('No email API token configured — email not sent');
  await recordEmailDelivery({
    provider: 'none',
    kind: opts.kind,
    subject: opts.subject,
    sender: opts.from,
    to: opts.to,
    cc: opts.cc,
    bcc: opts.bcc,
    attachments: opts.attachments,
    status: 'skipped',
    errorMessage: 'No email API token configured',
  });
  return false;
}

/** @deprecated Use sendEmail. Kept for compatibility with older operational scripts. */
async function sendMailgun(opts) {
  return sendEmail(opts);
}

async function getAlertRecipients() {
  const to =
    (await settings.getSetting('alert_email_to')) ||
    process.env.ALERT_EMAIL_TO ||
    '';
  const cc = (await settings.getSetting('alert_email_cc')) || process.env.ALERT_EMAIL_CC || '';
  const bcc =
    (await settings.getSetting('alert_email_bcc')) || process.env.ALERT_EMAIL_BCC || '';
  return { to: parseEmailList(to), cc: parseEmailList(cc), bcc: parseEmailList(bcc) };
}

async function getFlipkartOtpRecipients() {
  const custom = (await settings.getSetting('flipkart_otp_email_to')) || '';
  const list = parseEmailList(custom);
  if (list.length) {
    const globalRecipients = await getAlertRecipients();
    return { to: list, cc: globalRecipients.cc, bcc: globalRecipients.bcc };
  }
  return getAlertRecipients();
}

async function getFlipkartRecallRecipients() {
  const custom = (await settings.getSetting('flipkart_recall_email_to')) || '';
  const list = parseEmailList(custom);
  if (list.length) {
    const globalRecipients = await getAlertRecipients();
    return { to: list, cc: globalRecipients.cc, bcc: globalRecipients.bcc };
  }
  return getAlertRecipients();
}

/**
 * Recipients for Flipkart PRICE_CHANGE Excel reports.
 * Uses price_change_email_to → ALERT_EMAIL_TO / alert_email_to → built-in defaults.
 */
async function getPriceChangeRecipients() {
  const dedicated =
    (await settings.getSetting('price_change_email_to')) ||
    process.env.PRICE_CHANGE_EMAIL_TO ||
    '';
  const list = parseEmailList(dedicated);
  if (list.length) {
    const globalRecipients = await getAlertRecipients();
    return { to: list, cc: globalRecipients.cc, bcc: globalRecipients.bcc };
  }

  const alerts = await getAlertRecipients();
  if (alerts.to.length) return alerts;

  return { to: [...DEFAULT_PRICE_CHANGE_TO], cc: [], bcc: [] };
}

async function getAmazonAnalysisRecipients() {
  const custom =
    (await settings.getSetting('amazon_analysis_email_to')) ||
    process.env.AMAZON_ANALYSIS_EMAIL_TO ||
    '';
  const list = parseEmailList(custom);
  if (list.length) {
    const globalRecipients = await getAlertRecipients();
    return { to: list, cc: globalRecipients.cc, bcc: globalRecipients.bcc };
  }
  return getAlertRecipients();
}

async function getAmazonBrandRecipients() {
  const custom =
    (await settings.getSetting('amazon_brand_email_to')) ||
    process.env.AMAZON_BRAND_ALERT_TO ||
    '';
  const list = parseEmailList(custom);
  if (list.length) {
    const globalRecipients = await getAlertRecipients();
    return { to: list, cc: globalRecipients.cc, bcc: globalRecipients.bcc };
  }
  return getAlertRecipients();
}

async function getMyntraReportRecipients() {
  const customTo =
    (await settings.getSetting('myntra_weekly_email_to')) ||
    process.env.MYNTRA_WEEKLY_REPORT_TO ||
    '';
  const customCc =
    (await settings.getSetting('myntra_weekly_email_cc')) ||
    process.env.MYNTRA_WEEKLY_REPORT_CC ||
    '';
  const toList = parseEmailList(customTo);
  const ccList = parseEmailList(customCc);
  const globalRecipients = await getAlertRecipients();
  return {
    to: toList.length
      ? toList
      : globalRecipients.to.length
      ? globalRecipients.to
      : ['Nidhi@vbexports.co.in', 'vaibhav@vbexports.co.in'],
    cc: ccList.length
      ? ccList
      : globalRecipients.cc.length
      ? globalRecipients.cc
      : ['returnorders@vbexports.co.in', 'listings@vbexports.co.in'],
    bcc: globalRecipients.bcc,
  };
}

async function getReviewsRecipients() {
  const custom = (await settings.getSetting('reviews_alert_email_to')) || '';
  const list = parseEmailList(custom);
  if (list.length) {
    const globalRecipients = await getAlertRecipients();
    return { to: list, cc: globalRecipients.cc, bcc: globalRecipients.bcc };
  }
  return getAlertRecipients();
}

/**
 * Fire an alert through the configured email provider. Always logs to DB.
 * @param {string} kind
 * @param {string} message - plain text body / summary
 * @param {object} meta
 * @param {{ subject?: string, html?: string, text?: string, to?: string|string[],
 *   cc?: string|string[], bcc?: string|string[], from?: string,
 *   attachments?: object[] }} [opts]
 */
async function notify(kind, message, meta = {}, opts = {}) {
  await logAlert(kind, message, meta);
  const enabled = String((await settings.getSetting('alerts_enabled')) || 'true').toLowerCase() !== 'false';
  if (!enabled) {
    logger.info({ kind }, 'Alert skipped (alerts_enabled=false)');
    return { logged: true, sent: false };
  }

  let recipients;
  if (opts.to != null && String(opts.to).length) {
    recipients = {
      to: Array.isArray(opts.to) ? opts.to : parseEmailList(opts.to),
      cc: opts.cc != null ? (Array.isArray(opts.cc) ? opts.cc : parseEmailList(opts.cc)) : [],
      bcc: opts.bcc != null ? (Array.isArray(opts.bcc) ? opts.bcc : parseEmailList(opts.bcc)) : [],
    };
  } else if (kind === 'OTP_REQUIRED' || kind === 'CAPTCHA') {
    const otpEnabled = String((await settings.getSetting('flipkart_otp_alerts_enabled')) || 'true').toLowerCase() !== 'false';
    if (!otpEnabled) {
      logger.info({ kind }, 'Flipkart OTP/CAPTCHA alert skipped (flipkart_otp_alerts_enabled=false)');
      return { logged: true, sent: false };
    }
    recipients = await getFlipkartOtpRecipients();
  } else if (kind === 'PRICE_CHANGE') {
    const priceChangeEnabled = String((await settings.getSetting('price_change_alerts')) || 'true').toLowerCase() !== 'false';
    if (!priceChangeEnabled) {
      logger.info({ kind }, 'Flipkart price change alert skipped (price_change_alerts=false)');
      return { logged: true, sent: false };
    }
    recipients = await getPriceChangeRecipients();
  } else if (kind === 'FLIPKART_RECALL' || kind === 'RECALL_SYNC') {
    const recallEnabled = String((await settings.getSetting('flipkart_recall_alerts_enabled')) || 'true').toLowerCase() !== 'false';
    if (!recallEnabled) {
      logger.info({ kind }, 'Flipkart recall alert skipped (flipkart_recall_alerts_enabled=false)');
      return { logged: true, sent: false };
    }
    recipients = await getFlipkartRecallRecipients();
  } else if (kind === 'AMAZON_BRAND_WATCH') {
    const brandEnabled = String((await settings.getSetting('amazon_brand_alerts_enabled')) || 'true').toLowerCase() !== 'false';
    if (!brandEnabled) {
      logger.info({ kind }, 'Amazon brand watch alert skipped (amazon_brand_alerts_enabled=false)');
      return { logged: true, sent: false };
    }
    recipients = await getAmazonBrandRecipients();
  } else if (kind === 'AMAZON_DAILY_ANALYSIS') {
    const analysisEnabled = String((await settings.getSetting('amazon_analysis_alerts_enabled')) || 'true').toLowerCase() !== 'false';
    if (!analysisEnabled) {
      logger.info({ kind }, 'Amazon daily analysis alert skipped (amazon_analysis_alerts_enabled=false)');
      return { logged: true, sent: false };
    }
    recipients = await getAmazonAnalysisRecipients();
  } else if (kind === 'MYNTRA_WEEKLY_REPORT') {
    const myntraEnabled = String((await settings.getSetting('myntra_weekly_alerts_enabled')) || 'true').toLowerCase() !== 'false';
    if (!myntraEnabled) {
      logger.info({ kind }, 'Myntra weekly alert skipped (myntra_weekly_alerts_enabled=false)');
      return { logged: true, sent: false };
    }
    recipients = await getMyntraReportRecipients();
  } else if (kind === 'REVIEWS_ALERT' || kind === 'REVIEWS_SUMMARY') {
    const reviewsEnabled = String((await settings.getSetting('reviews_alert_enabled')) || 'true').toLowerCase() !== 'false';
    if (!reviewsEnabled) {
      logger.info({ kind }, 'Reviews alert skipped (reviews_alert_enabled=false)');
      return { logged: true, sent: false };
    }
    recipients = await getReviewsRecipients();
  } else {
    recipients = await getAlertRecipients();
  }

  if (!recipients.to.length) {
    logger.warn({ kind }, 'Alert skipped — no alert recipients found');
    return { logged: true, sent: false };
  }

  const subject = opts.subject || `[Scraper] ${kind}`;
  const text = opts.text || `[Scraper] ${kind}\n\n${message}`;
  const html =
    opts.html ||
    `<div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px;color:#0F172A">
      <p><strong>${escapeHtml(kind)}</strong></p>
      <pre style="white-space:pre-wrap;background:#F1F5F9;padding:12px;border-radius:8px">${escapeHtml(message)}</pre>
    </div>`;

  let sent = false;
  try {
    sent = await sendEmail({
      kind,
      to: recipients.to,
      cc: recipients.cc,
      bcc: recipients.bcc,
      subject,
      text,
      html,
      from: opts.from,
      attachments: opts.attachments || [],
    });
  } catch (err) {
    logger.warn({ err: err.message }, 'Email provider error');
  }
  logger.info(
    {
      kind,
      sent,
      to: recipients.to.length,
      attachments: (opts.attachments || []).length,
    },
    'Alert email dispatched'
  );
  return { logged: true, sent, to: recipients.to };
}

function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatInr(n) {
  if (n == null || Number.isNaN(Number(n))) return '—';
  return `₹${Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function formatDisplayDate(isoDate) {
  const d = new Date(`${isoDate}T12:00:00`);
  if (Number.isNaN(d.getTime())) return String(isoDate || '');
  return d.toLocaleDateString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

/**
 * Build professional HTML report for Flipkart price changes (±₹ threshold).
 */
function buildPriceChangeReportHtml({ scrapeDate, minRs, drops, increases, attachedFile }) {
  const displayDate = formatDisplayDate(scrapeDate);
  const rowsHtml = (list, sign) =>
    list
      .map(
        (r) => `<tr>
      <td style="padding:8px 10px;border-bottom:1px solid #E2E8F0;font-family:Consolas,monospace;font-size:12px;color:#334155">${escapeHtml(r.listing_id)}</td>
      <td style="padding:8px 10px;border-bottom:1px solid #E2E8F0;font-family:Consolas,monospace;font-size:12px;color:#334155">${escapeHtml(r.fsn)}</td>
      <td style="padding:8px 10px;border-bottom:1px solid #E2E8F0;color:#475569;font-size:12px">${escapeHtml(r.sku || '—')}</td>
      <td style="padding:8px 10px;border-bottom:1px solid #E2E8F0;text-align:right;color:#64748B">${formatInr(r.yesterday)}</td>
      <td style="padding:8px 10px;border-bottom:1px solid #E2E8F0;text-align:right;font-weight:700;color:#0F172A">${formatInr(r.today)}</td>
      <td style="padding:8px 10px;border-bottom:1px solid #E2E8F0;text-align:right;font-weight:700;color:${sign === '-' ? '#B91C1C' : '#15803D'}">${sign === '-' ? '−' : '+'}${formatInr(r.delta)}</td>
    </tr>`
      )
      .join('');

  const table = (title, list, sign, accent) => {
    if (!list.length) {
      return `<p style="color:#64748B;margin:0.75rem 0">${escapeHtml(title)}: none above threshold</p>`;
    }
    return `
      <h3 style="margin:1.4rem 0 0.55rem;font-size:15px;color:#0F172A;letter-spacing:-0.01em">${escapeHtml(title)}
        <span style="display:inline-block;margin-left:6px;padding:2px 8px;border-radius:999px;background:${accent};color:#fff;font-size:11px;font-weight:700">${list.length}</span>
      </h3>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;font-size:13px;border:1px solid #E2E8F0;border-radius:8px;overflow:hidden">
        <thead>
          <tr style="background:#0F766E;color:#fff;text-align:left">
            <th style="padding:10px">Listing ID</th>
            <th style="padding:10px">FSN</th>
            <th style="padding:10px">SKU</th>
            <th style="padding:10px;text-align:right">Yesterday</th>
            <th style="padding:10px;text-align:right">Today</th>
            <th style="padding:10px;text-align:right">Change</th>
          </tr>
        </thead>
        <tbody>${rowsHtml(list, sign)}</tbody>
      </table>`;
  };

  const avgDrop =
    drops.length > 0 ? drops.reduce((s, r) => s + Number(r.delta), 0) / drops.length : 0;
  const avgUp =
    increases.length > 0
      ? increases.reduce((s, r) => s + Number(r.delta), 0) / increases.length
      : 0;
  const total = drops.length + increases.length;
  const previewNote =
    drops.length > 80 || increases.length > 80
      ? `<p style="margin:0.75rem 0 0;font-size:12px;color:#64748B">Preview shows up to 80 rows per section. Full data is in the Excel attachment${attachedFile ? ` (<strong>${escapeHtml(attachedFile)}</strong>)` : ''}.</p>`
      : attachedFile
        ? `<p style="margin:0.75rem 0 0;font-size:12px;color:#64748B">Full report attached as <strong>${escapeHtml(attachedFile)}</strong>.</p>`
        : '';

  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /></head>
<body style="margin:0;padding:0;background:#F1F5F9">
  <div style="font-family:'Segoe UI',Tahoma,Arial,sans-serif;color:#0F172A;max-width:880px;margin:0 auto;padding:24px 16px">
    <div style="background:#fff;border:1px solid #E2E8F0;border-radius:14px;overflow:hidden;box-shadow:0 1px 2px rgba(15,23,42,0.06)">
      <div style="background:linear-gradient(135deg,#0F766E,#0D9488);padding:22px 24px;color:#fff">
        <div style="font-size:12px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;opacity:0.9">Scraper · Flipkart</div>
        <h1 style="margin:6px 0 4px;font-size:22px;letter-spacing:-0.02em;font-weight:700">Daily Price Change Report</h1>
        <p style="margin:0;opacity:0.92;font-size:14px">${escapeHtml(displayDate)} · Threshold: more than ₹${escapeHtml(String(minRs))} vs yesterday</p>
      </div>
      <div style="padding:20px 24px">
        <p style="margin:0 0 1rem;color:#475569;line-height:1.5;font-size:14px">
          Hello team,<br />
          Please find below the Flipkart selling-price movements detected after today’s scrape.
          ${attachedFile ? 'A detailed Excel workbook is attached for filtering and offline review.' : ''}
        </p>
        <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;margin-bottom:1rem">
          <tr>
            <td style="width:33%;padding:4px">
              <div style="background:#FEF2F2;border:1px solid #FECACA;border-radius:10px;padding:14px 16px">
                <div style="font-size:11px;font-weight:700;color:#B91C1C;text-transform:uppercase;letter-spacing:0.04em">Dropped</div>
                <div style="font-size:26px;font-weight:800;color:#991B1B;margin-top:4px">${drops.length}</div>
                <div style="font-size:12px;color:#64748B;margin-top:2px">avg −${formatInr(avgDrop)}</div>
              </div>
            </td>
            <td style="width:33%;padding:4px">
              <div style="background:#ECFDF5;border:1px solid #A7F3D0;border-radius:10px;padding:14px 16px">
                <div style="font-size:11px;font-weight:700;color:#15803D;text-transform:uppercase;letter-spacing:0.04em">Increased</div>
                <div style="font-size:26px;font-weight:800;color:#166534;margin-top:4px">${increases.length}</div>
                <div style="font-size:12px;color:#64748B;margin-top:2px">avg +${formatInr(avgUp)}</div>
              </div>
            </td>
            <td style="width:33%;padding:4px">
              <div style="background:#F0FDFA;border:1px solid #99F6E4;border-radius:10px;padding:14px 16px">
                <div style="font-size:11px;font-weight:700;color:#0F766E;text-transform:uppercase;letter-spacing:0.04em">Total</div>
                <div style="font-size:26px;font-weight:800;color:#134E4A;margin-top:4px">${total}</div>
                <div style="font-size:12px;color:#64748B;margin-top:2px">listings changed</div>
              </div>
            </td>
          </tr>
        </table>
        ${previewNote}
        ${table('Price drops', drops, '-', '#B91C1C')}
        ${table('Price increases', increases, '+', '#15803D')}
      </div>
      <div style="padding:14px 24px 18px;border-top:1px solid #E2E8F0;background:#F8FAFC">
        <p style="margin:0;font-size:12px;color:#64748B;line-height:1.45">
          This is an automated Flipkart price alert from Scraper.<br />
          Sent from <span style="font-family:Consolas,monospace">fk_Scaper@youthnic.shop</span> · youthnic.shop
        </p>
      </div>
    </div>
  </div>
</body>
</html>`;
}

module.exports = {
  notify,
  logAlert,
  sendEmail,
  sendResend,
  sendMailerSend,
  sendMailgunLegacy,
  sendMailgun,
  getAlertRecipients,
  getFlipkartOtpRecipients,
  getFlipkartRecallRecipients,
  getPriceChangeRecipients,
  getAmazonAnalysisRecipients,
  getAmazonBrandRecipients,
  getMyntraReportRecipients,
  getReviewsRecipients,
  parseEmailList,
  parseMailbox,
  buildPriceChangeReportHtml,
  escapeHtml,
  DEFAULT_PRICE_CHANGE_TO,
};
