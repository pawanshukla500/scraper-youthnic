'use strict';

const logger = require('./logger');

/**
 * Sanitizes an error message so no stack traces, database credentials,
 * IP addresses, or internal code internals are leaked to end-users.
 *
 * @param {Error|string|any} err - The caught error
 * @param {string} [fallback] - Optional contextual fallback message
 * @returns {string} - Clean, friendly, actionable error message for the user
 */
function sanitizeUserError(err, fallback = 'An unexpected error occurred. Please try again.') {
  if (!err) return '';

  const rawMessage = typeof err === 'string' ? err : String(err?.message || err);

  // If there's an underlying Error object, ensure it's logged for server debugging
  if (err instanceof Error && !err._alreadyLogged) {
    logger.error({ err, msg: rawMessage }, 'User-facing error triggered');
    err._alreadyLogged = true;
  }

  // Detect and sanitize database & network connectivity errors
  if (/ECONNREFUSED|getaddrinfo\s+ENOTFOUND|connect\s+ETIMEDOUT|connection\s+refused/i.test(rawMessage)) {
    return 'Database connection is temporarily unavailable. Please verify network access or try again in a few moments.';
  }

  if (/password\s+authentication\s+failed|code:\s*['"]?28P01['"]?/i.test(rawMessage)) {
    return 'Database access authentication failed. Please contact the platform administrator.';
  }

  if (/database\s+["'].*?["']\s+does\s+not\s+exist|relation\s+["'].*?["']\s+does\s+not\s+exist|column\s+["'].*?["']\s+does\s+not\s+exist|syntax\s+error\s+at\s+or\s+near/i.test(rawMessage)) {
    return 'The system encountered an internal schema mismatch. Please contact administrator or run migrations.';
  }

  // Detect runtime JS errors (ReferenceError, TypeError, etc.)
  if (/ReferenceError|TypeError|SyntaxError|Cannot\s+read\s+properties|is\s+not\s+defined|is\s+not\s+a\s+function/i.test(rawMessage)) {
    return 'An unexpected system error occurred while processing your request. The issue has been recorded for review.';
  }

  // Clean application-level expected messages
  const userSafePatterns = [
    /invalid email or password/i,
    /user already exists/i,
    /user not found/i,
    /password must be/i,
    /name, email, and password/i,
    /fill all required/i,
    /already running/i,
    /not found/i,
    /session expired/i,
    /permission denied/i,
    /unauthorized/i,
    /otp/i,
    /quota exceeded/i,
    /rate limit/i
  ];

  for (const pattern of userSafePatterns) {
    if (pattern.test(rawMessage)) {
      return maskSensitiveInfo(rawMessage.split('\n')[0].trim());
    }
  }

  // Strip URLs with credentials, server IPs, and stack traces
  let cleaned = maskSensitiveInfo(rawMessage.split('\n')[0].trim());

  // If the cleaned message still contains low-level technical jargon, return safe fallback
  if (/\b(at\s+\S+|node_modules|postgres|pg_|internal\/|evalat)\b/i.test(cleaned) || cleaned.length > 200) {
    return fallback;
  }

  return cleaned || fallback;
}

/**
 * Masks internal IP addresses, database connection strings, and credential parameters.
 */
function maskSensitiveInfo(str) {
  if (typeof str !== 'string') return '';
  return str
    .replace(/postgresql:\/\/[^@\s]+@[^\s/]+/gi, 'postgresql://[redacted]')
    .replace(/\b(?:(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.){3}(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)(?::\d+)?\b/g, '[server]')
    .replace(/password=([^&\s]+)/gi, 'password=[redacted]')
    .replace(/token=([^&\s]+)/gi, 'token=[redacted]');
}

module.exports = {
  sanitizeUserError,
  maskSensitiveInfo,
};
