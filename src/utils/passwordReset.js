'use strict';

const crypto = require('crypto');
const db = require('../db');
const auth = require('./auth');
const { sendEmail } = require('./notify');
const logger = require('./logger');

function appBaseUrl(req) {
  if (process.env.APP_PUBLIC_URL) return process.env.APP_PUBLIC_URL.replace(/\/$/, '');
  const canonicalDefault = 'https://scraper.youthnic.shop';
  if (req) {
    const hostHeader = (req.headers['x-forwarded-host'] || req.headers.host || '').trim();
    const hostOnly = hostHeader.split(':')[0].toLowerCase();
    // Allow localhost/127.0.0.1 for local development
    if (hostOnly === 'localhost' || hostOnly === '127.0.0.1') {
      const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
      return `${proto}://${hostHeader}`;
    }
  }
  return canonicalDefault;
}

async function requestPasswordReset(email, req) {
  const user = await auth.findByEmail(email);
  if (!user) return false;

  const token = crypto.randomBytes(32).toString('hex');
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const expires = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

  await db.query(
    `INSERT INTO password_reset_tokens (user_id, token_hash, expires_at)
     VALUES ($1, $2, $3)`,
    [user.id, tokenHash, expires.toISOString()]
  );

  const link = `${appBaseUrl(req)}/reset-password?token=${token}`;
  const html = `<div style="font-family:Segoe UI,Arial,sans-serif;max-width:560px;color:#0F172A">
    <h2 style="color:#0F766E;margin:0 0 0.5rem">Reset your Scraper password</h2>
    <p>Hello ${escapeHtml(user.name || '')},</p>
    <p>We received a request to reset your password. Click the button below. This link expires in <strong>1 hour</strong>.</p>
    <p style="margin:1.25rem 0">
      <a href="${link}" style="background:#0F766E;color:#fff;padding:12px 18px;border-radius:10px;text-decoration:none;font-weight:700">Reset password</a>
    </p>
    <p style="font-size:13px;color:#64748B">Or paste this link:<br/><a href="${link}">${link}</a></p>
    <p style="font-size:12px;color:#94A3B8">If you did not request this, you can ignore this email.</p>
  </div>`;

  const sent = await sendEmail({
    kind: 'PASSWORD_RESET',
    to: [user.email],
    subject: 'Scraper · Reset your password',
    text: `Reset your Scraper password: ${link}`,
    html,
    from:
      process.env.MAILERSEND_FROM ||
      process.env.MAILGUN_FROM ||
      'Scraper Auth <fk_Scaper@youthnic.shop>',
  });

  // Also try Neon Auth forgot-password (identity provider)
  try {
    const neonAuth = require('./neonAuth');
    await neonAuth.requestNeonPasswordReset(user.email);
  } catch (err) {
    logger.warn({ err: err.message }, 'Neon forgot-password request skipped');
  }

  logger.info({ email: user.email, sent }, 'Password reset email dispatched');
  return sent;
}

async function consumePasswordResetToken(token, newPassword) {
  const tokenHash = crypto.createHash('sha256').update(String(token || '')).digest('hex');
  const { rows } = await db.query(
    `SELECT * FROM password_reset_tokens
     WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()
     ORDER BY id DESC LIMIT 1`,
    [tokenHash]
  );
  const row = rows[0];
  if (!row) throw Object.assign(new Error('Invalid or expired reset link'), { status: 400 });
  if (!newPassword || String(newPassword).length < 6) {
    throw Object.assign(new Error('Password must be at least 6 characters'), { status: 400 });
  }
  await auth.setPassword(row.user_id, newPassword);
  await db.query(`UPDATE password_reset_tokens SET used_at = now() WHERE id = $1`, [row.id]);
  return auth.findById(row.user_id);
}

function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

module.exports = {
  requestPasswordReset,
  consumePasswordResetToken,
  appBaseUrl,
};
