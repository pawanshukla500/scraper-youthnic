'use strict';

const crypto = require('crypto');

function key() {
  const seed =
    process.env.SESSION_SECRET || process.env.SCRAPER_API_KEY || process.env.ADMIN_PASSWORD || '';
  if (String(seed).length < 16) {
    throw new Error('Set a strong SESSION_SECRET before storing encrypted credentials');
  }
  return crypto.createHash('sha256').update(String(seed), 'utf8').digest();
}

function encryptSecret(value) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const ciphertext = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${iv.toString('base64url')}.${tag.toString('base64url')}.${ciphertext.toString('base64url')}`;
}

function decryptSecret(value) {
  const [version, ivRaw, tagRaw, ciphertextRaw] = String(value || '').split('.');
  if (version !== 'v1' || !ivRaw || !tagRaw || !ciphertextRaw) throw new Error('Invalid encrypted credential');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(ivRaw, 'base64url'));
  decipher.setAuthTag(Buffer.from(tagRaw, 'base64url'));
  return Buffer.concat([
    decipher.update(Buffer.from(ciphertextRaw, 'base64url')),
    decipher.final(),
  ]).toString('utf8');
}

/**
 * Reader for stored secret settings: `v1.` values are decrypted, legacy
 * plaintext values pass through unchanged. Undecryptable values fail closed
 * to '' (never returned raw, never thrown into a response).
 */
function decryptSecretValue(value) {
  const v = String(value ?? '');
  if (!v.startsWith('v1.')) return v;
  try {
    return decryptSecret(v);
  } catch (_) {
    return '';
  }
}

module.exports = { encryptSecret, decryptSecret, decryptSecretValue };
