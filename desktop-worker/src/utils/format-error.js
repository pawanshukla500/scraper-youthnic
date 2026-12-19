'use strict';

/**
 * Safely extract a human-readable message from Errors, including Node 20+
 * AggregateError (where err.message is often "").
 */
function formatErrorMessage(err) {
  if (!err) return 'Unknown error';
  if (typeof err === 'string') return err || 'Unknown error';
  const msg = typeof err.message === 'string' ? err.message.trim() : '';
  if (msg) return msg;
  if (Array.isArray(err.errors) && err.errors.length > 0) {
    const parts = [];
    for (const inner of err.errors) {
      const m = formatErrorMessage(inner);
      if (m && m !== 'Unknown error' && !parts.includes(m)) parts.push(m);
    }
    if (parts.length > 0) return parts.join('; ');
  }
  if (err.code) return String(err.code);
  const str = String(err).trim();
  return str && str !== '[object Object]' ? str : 'Unknown error';
}

function primaryErrorCode(err) {
  if (!err) return null;
  if (err.code) return String(err.code);
  if (Array.isArray(err.errors)) {
    for (const inner of err.errors) {
      if (inner && inner.code) return String(inner.code);
    }
  }
  return null;
}

module.exports = { formatErrorMessage, primaryErrorCode };
