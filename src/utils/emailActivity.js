'use strict';

const db = require('../db');
const logger = require('./logger');

const FINAL_STATUSES = new Set([
  'delivered',
  'opened',
  'opened_unique',
  'clicked',
  'clicked_unique',
  'hard_bounced',
  'soft_bounced',
  'spam_complaints',
  'unsubscribed',
  'suppressed',
  'failed',
]);

function emailLoggingEnabled() {
  return String(process.env.EMAIL_DELIVERY_LOG_ENABLED || 'true').toLowerCase() !== 'false';
}

function cleanEmail(value) {
  if (value && typeof value === 'object') return String(value.email || '').trim();
  const raw = String(value || '').trim();
  const match = raw.match(/<\s*([^<>\s]+@[^<>\s]+)\s*>/);
  return match ? match[1] : raw;
}

function cleanEmailList(values) {
  const list = Array.isArray(values) ? values : String(values || '').split(/[,;\n]+/);
  return [...new Set(list.map(cleanEmail).filter((value) => /@/.test(value)))];
}

function cleanAttachmentNames(attachments) {
  return (Array.isArray(attachments) ? attachments : [])
    .map((attachment) => String(attachment?.filename || '').trim())
    .filter(Boolean);
}

function safeErrorMessage(value) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, 800) || null;
}

async function recordEmailDelivery(entry) {
  if (!emailLoggingEnabled()) return null;
  try {
    const { rows } = await db.query(
      `INSERT INTO email_delivery_log
        (provider, message_id, kind, subject, sender, recipients, cc, bcc,
         attachment_names, status, response_status, error_message, provider_payload,
         provider_created_at)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8::jsonb,$9::jsonb,$10,$11,$12,$13::jsonb,$14)
       RETURNING id`,
      [
        String(entry.provider || 'unknown').toLowerCase(),
        entry.messageId || null,
        entry.kind || null,
        String(entry.subject || '[Scraper] Email').slice(0, 500),
        cleanEmail(entry.sender) || null,
        JSON.stringify(cleanEmailList(entry.to)),
        JSON.stringify(cleanEmailList(entry.cc)),
        JSON.stringify(cleanEmailList(entry.bcc)),
        JSON.stringify(cleanAttachmentNames(entry.attachments)),
        String(entry.status || 'unknown').toLowerCase(),
        Number.isFinite(Number(entry.responseStatus)) ? Number(entry.responseStatus) : null,
        safeErrorMessage(entry.errorMessage),
        JSON.stringify(entry.providerPayload || {}),
        entry.providerCreatedAt || null,
      ]
    );
    return rows[0]?.id || null;
  } catch (err) {
    logger.warn({ err: err.message }, 'Email delivery log insert failed');
    return null;
  }
}

function providerConfiguration() {
  const selected = String(process.env.EMAIL_PROVIDER || 'auto').trim().toLowerCase();
  const resendConfigured = Boolean(String(process.env.RESEND_API_KEY || '').trim());
  const mailerSendConfigured = Boolean(
    String(process.env.MAILERSEND_API_TOKEN || process.env.MAILERSEND_API_KEY || '').trim()
  );
  const mailgunConfigured = Boolean(String(process.env.MAILGUN_API_KEY || '').trim());
  const effective =
    selected === 'auto'
      ? resendConfigured
        ? 'resend'
        : mailerSendConfigured
          ? 'mailersend'
          : mailgunConfigured
            ? 'mailgun'
            : 'none'
      : selected;
  const configured =
    effective === 'resend'
      ? resendConfigured
      : effective === 'mailersend'
        ? mailerSendConfigured
        : effective === 'mailgun'
          ? mailgunConfigured
          : false;
  return {
    selected,
    effective,
    configured,
    resendConfigured,
    mailerSendConfigured,
    mailgunConfigured,
    from:
      process.env.RESEND_FROM ||
      process.env.MAILERSEND_FROM ||
      process.env.MAILGUN_FROM ||
      `fk_Scaper@${
        process.env.RESEND_DOMAIN ||
        process.env.MAILERSEND_DOMAIN ||
        process.env.MAILGUN_DOMAIN ||
        'youthnic.shop'
      }`,
    note: String(process.env.MAILERSEND_ACCOUNT_NOTE || '').trim(),
  };
}

function extractProviderMessage(raw) {
  const data = raw?.data || raw || {};
  const emails = Array.isArray(data.emails) ? data.emails : [];
  const first = emails[0] || {};
  const recipients = cleanEmailList(
    emails.map((email) => email?.recipient?.email || email?.to || email?.recipient)
  );
  const statuses = [...new Set(emails.map((email) => String(email?.status || '').toLowerCase()).filter(Boolean))];
  const emailIds = emails.map((email) => String(email?.id || '').trim()).filter(Boolean);
  let status = statuses[0] || 'queued';
  if (statuses.length > 1) {
    const hasFailure = statuses.some((item) => /bounce|fail|spam|suppress|reject/.test(item));
    const hasSuccess = statuses.some((item) => /deliver|sent/.test(item));
    status = hasFailure && hasSuccess ? 'partial' : statuses.join(',');
  }
  return {
    provider: 'mailersend',
    messageId: data.id || null,
    subject: first.subject || '[MailerSend message]',
    sender: first.from || null,
    to: recipients,
    status,
    providerCreatedAt: data.created_at || first.created_at || null,
    providerPayload: {
      emailCount: emails.length,
      emailIds,
      statuses,
      domain: data.domain
        ? { id: data.domain.id || null, name: data.domain.name || null }
        : null,
      providerUpdatedAt: data.updated_at || first.updated_at || null,
    },
  };
}

async function upsertProviderMessage(entry) {
  if (!entry.messageId) return null;
  const { rows } = await db.query(
    `INSERT INTO email_delivery_log
      (provider, message_id, kind, subject, sender, recipients, cc, bcc,
       attachment_names, status, response_status, error_message, provider_payload,
       provider_created_at)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb,'[]'::jsonb,'[]'::jsonb,'[]'::jsonb,$7,200,NULL,$8::jsonb,$9)
     ON CONFLICT (provider, message_id) WHERE message_id IS NOT NULL
     DO UPDATE SET
       subject = CASE
         WHEN EXCLUDED.subject = '[MailerSend message]' THEN email_delivery_log.subject
         ELSE EXCLUDED.subject
       END,
       sender = COALESCE(EXCLUDED.sender, email_delivery_log.sender),
       recipients = CASE
         WHEN jsonb_array_length(EXCLUDED.recipients) > 0 THEN EXCLUDED.recipients
         ELSE email_delivery_log.recipients
       END,
       status = EXCLUDED.status,
       response_status = EXCLUDED.response_status,
       error_message = NULL,
       provider_payload = EXCLUDED.provider_payload,
       provider_created_at = COALESCE(EXCLUDED.provider_created_at, email_delivery_log.provider_created_at),
       updated_at = now()
     RETURNING id`,
    [
      entry.provider,
      entry.messageId,
      entry.kind || null,
      entry.subject,
      cleanEmail(entry.sender) || null,
      JSON.stringify(cleanEmailList(entry.to)),
      entry.status,
      JSON.stringify(entry.providerPayload || {}),
      entry.providerCreatedAt || null,
    ]
  );
  return rows[0]?.id || null;
}

async function mailerSendRequest(path) {
  const token = String(
    process.env.MAILERSEND_API_TOKEN || process.env.MAILERSEND_API_KEY || ''
  ).trim();
  if (!token) throw new Error('MAILERSEND_API_TOKEN is not configured');
  const base = (process.env.MAILERSEND_API_BASE || 'https://api.mailersend.com').replace(/\/$/, '');
  const response = await fetch(`${base}${path}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
  });
  const text = await response.text().catch(() => '');
  let body = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch (_) {
    body = {};
  }
  if (!response.ok) {
    const message = body?.message || body?.error || text || `HTTP ${response.status}`;
    throw new Error(`MailerSend sync failed (${response.status}): ${safeErrorMessage(message)}`);
  }
  return body;
}

async function syncRecentMailerSendMessages(limit = 10) {
  const safeLimit = Math.max(10, Math.min(25, Number(limit) || 10));
  const list = await mailerSendRequest(`/v1/messages?limit=${safeLimit}&page=1`);
  const ids = (Array.isArray(list?.data) ? list.data : [])
    .map((message) => String(message?.id || '').trim())
    .filter(Boolean)
    .slice(0, safeLimit);

  let synced = 0;
  const failures = [];
  const syncedEntries = [];
  for (let index = 0; index < ids.length; index += 5) {
    const batch = ids.slice(index, index + 5);
    const results = await Promise.allSettled(
      batch.map(async (id) => {
        const detail = await mailerSendRequest(`/v1/messages/${encodeURIComponent(id)}`);
        const entry = extractProviderMessage(detail);
        await upsertProviderMessage(entry);
        syncedEntries.push(entry);
      })
    );
    results.forEach((result, resultIndex) => {
      if (result.status === 'fulfilled') synced += 1;
      else failures.push(`${batch[resultIndex]}: ${result.reason?.message || 'unknown error'}`);
    });
  }
  const activityResult = await syncMailerSendActivities(syncedEntries).catch((err) => {
    failures.push(`activity: ${err.message}`);
    return { imported: 0 };
  });
  return { found: ids.length, synced, activities: activityResult.imported, failures };
}

function preferredActivityStatus(types) {
  const values = new Set(types.map((type) => String(type || '').toLowerCase()));
  const priority = [
    'spam_complaints',
    'hard_bounced',
    'suppressed',
    'soft_bounced',
    'unsubscribed',
    'clicked_unique',
    'clicked',
    'opened_unique',
    'opened',
    'delivered',
    'sent',
    'queued',
  ];
  return priority.find((status) => values.has(status)) || null;
}

async function syncMailerSendActivities(entries) {
  const domains = [...new Set(entries.map((entry) => entry.providerPayload?.domain?.id).filter(Boolean))];
  if (!domains.length) return { imported: 0 };
  const dateTo = Math.floor(Date.now() / 1000);
  const dateFrom = dateTo - 7 * 24 * 60 * 60;
  const activities = [];
  for (const domainId of domains) {
    const response = await mailerSendRequest(
      `/v1/activity/${encodeURIComponent(domainId)}?date_from=${dateFrom}&date_to=${dateTo}&limit=100&page=1`
    );
    activities.push(...(Array.isArray(response?.data) ? response.data : []));
  }

  let imported = 0;
  for (const entry of entries) {
    const emailIds = new Set(entry.providerPayload?.emailIds || []);
    if (!emailIds.size) continue;
    const matched = activities.filter((activity) => emailIds.has(String(activity?.email?.id || '')));
    if (!matched.length) continue;
    const types = matched.map((activity) => activity.type).filter(Boolean);
    const status = preferredActivityStatus(types) || entry.status;
    const eventCounts = {};
    for (const type of types) eventCounts[type] = (eventCounts[type] || 0) + 1;
    const lastEventAt = matched
      .map((activity) => activity.updated_at || activity.created_at)
      .filter(Boolean)
      .sort()
      .at(-1) || null;
    await db.query(
      `UPDATE email_delivery_log
       SET status = $1,
           provider_payload = provider_payload || $2::jsonb,
           updated_at = now()
       WHERE provider = 'mailersend' AND message_id = $3`,
      [status, JSON.stringify({ eventCounts, lastEventAt }), entry.messageId]
    );
    imported += matched.length;
  }
  return { imported };
}

function buildEmailActivityWhere(filters, params) {
  const where = [];
  if (filters.provider) {
    params.push(filters.provider);
    where.push(`provider = $${params.length}`);
  }
  if (filters.status) {
    params.push(filters.status);
    where.push(`status = $${params.length}`);
  }
  if (filters.search) {
    params.push(`%${filters.search}%`);
    where.push(`(subject ILIKE $${params.length} OR recipients::text ILIKE $${params.length} OR message_id ILIKE $${params.length})`);
  }
  return where.length ? `WHERE ${where.join(' AND ')}` : '';
}

async function getEmailActivityReport(filters = {}) {
  const page = Math.max(1, Number(filters.page) || 1);
  const perPage = 25;
  const params = [];
  const whereSql = buildEmailActivityWhere(filters, params);
  try {
    const [itemsResult, countResult, statsResult, lastSyncResult] = await Promise.all([
      db.query(
        `SELECT * FROM email_delivery_log ${whereSql}
         ORDER BY COALESCE(provider_created_at, created_at) DESC, id DESC
         LIMIT ${perPage} OFFSET ${(page - 1) * perPage}`,
        params
      ),
      db.query(`SELECT COUNT(*)::int AS n FROM email_delivery_log ${whereSql}`, params),
      db.query(
        `SELECT
           COUNT(*) FILTER (WHERE created_at >= now() - interval '24 hours')::int AS total_24h,
           COUNT(*) FILTER (WHERE created_at >= now() - interval '24 hours' AND status IN ('queued','sent','accepted'))::int AS in_progress_24h,
           COUNT(*) FILTER (WHERE created_at >= now() - interval '24 hours' AND status IN ('delivered','opened','opened_unique','clicked','clicked_unique'))::int AS delivered_24h,
           COUNT(*) FILTER (WHERE created_at >= now() - interval '24 hours' AND status IN ('failed','hard_bounced','soft_bounced','suppressed','spam_complaints'))::int AS failed_24h
         FROM email_delivery_log`
      ),
      db.query(
        `SELECT MAX(updated_at) AS at FROM email_delivery_log
         WHERE provider = 'mailersend' AND message_id IS NOT NULL`
      ),
    ]);
    const total = countResult.rows[0]?.n || 0;
    return {
      schemaReady: true,
      items: itemsResult.rows,
      stats: statsResult.rows[0] || {},
      total,
      page,
      pages: Math.max(1, Math.ceil(total / perPage)),
      lastSyncAt: lastSyncResult.rows[0]?.at || null,
    };
  } catch (err) {
    if (err.code !== '42P01') logger.warn({ err: err.message }, 'Email activity report failed');
    return {
      schemaReady: false,
      items: [],
      stats: { total_24h: 0, in_progress_24h: 0, delivered_24h: 0, failed_24h: 0 },
      total: 0,
      page: 1,
      pages: 1,
      lastSyncAt: null,
      error: err.code === '42P01' ? 'Email activity storage is waiting for deployment migration.' : err.message,
    };
  }
}

module.exports = {
  FINAL_STATUSES,
  cleanEmailList,
  recordEmailDelivery,
  providerConfiguration,
  extractProviderMessage,
  syncRecentMailerSendMessages,
  getEmailActivityReport,
};
