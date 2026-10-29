'use strict';

const fs = require('fs');
const crypto = require('crypto');
const { request } = require('undici');
const config = require('../config');

function env(name, fallback = '') {
  const value = process.env[name];
  return value == null || value === '' ? fallback : String(value);
}

let credentialIssue = '';

function parseJsonCredential(text, source) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch (err) {
    credentialIssue = `${source} is not valid service-account JSON: ${err.message}`;
    return null;
  }
}

function parseServiceAccountJson() {
  const rawName = env('GOOGLE_SERVICE_ACCOUNT_JSON')
    ? 'GOOGLE_SERVICE_ACCOUNT_JSON'
    : env('GOOGLE_CREDENTIALS_JSON')
      ? 'GOOGLE_CREDENTIALS_JSON'
      : '';
  if (rawName) return parseJsonCredential(env(rawName), rawName);

  const b64Name = env('GOOGLE_SERVICE_ACCOUNT_JSON_B64')
    ? 'GOOGLE_SERVICE_ACCOUNT_JSON_B64'
    : env('GOOGLE_CREDENTIALS_JSON_B64')
      ? 'GOOGLE_CREDENTIALS_JSON_B64'
      : '';
  if (!b64Name) return null;
  const text = Buffer.from(env(b64Name), 'base64').toString('utf8');
  return parseJsonCredential(text, b64Name);
}

function loadCredentialsFile() {
  const file = env('GOOGLE_APPLICATION_CREDENTIALS');
  if (!file || !fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    credentialIssue = `GOOGLE_APPLICATION_CREDENTIALS file is not valid JSON: ${err.message}`;
    return null;
  }
}

function getConfig() {
  credentialIssue = '';
  const json = parseServiceAccountJson() || loadCredentialsFile() || {};
  const clientEmail =
    env('GOOGLE_SERVICE_ACCOUNT_EMAIL') ||
    env('GOOGLE_CLIENT_EMAIL') ||
    json.client_email ||
    env('FIREBASE_ADMIN_CLIENT_EMAIL');
  let privateKey =
    env('GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY') ||
    env('GOOGLE_PRIVATE_KEY') ||
    json.private_key ||
    env('FIREBASE_ADMIN_PRIVATE_KEY');
  if (privateKey.includes('\\n')) privateKey = privateKey.replace(/\\n/g, '\n');

  return {
    clientEmail,
    privateKey,
    spreadsheetId: config.recallSheetId,
    sheetName: config.recallSheetName,
    credentialIssue,
  };
}

function enabled() {
  const cfg = getConfig();
  return Boolean(
    !cfg.credentialIssue && cfg.clientEmail && cfg.privateKey && cfg.spreadsheetId && cfg.sheetName
  );
}

function getCredentialIssue() {
  return getConfig().credentialIssue || '';
}

function b64url(value) {
  return Buffer.from(value)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

let cachedToken = null;
let cachedTokenExp = 0;

async function getAccessToken() {
  const now = Math.floor(Date.now() / 1000);
  if (cachedToken && cachedTokenExp > now + 60) return cachedToken;

  const cfg = getConfig();
  if (cfg.credentialIssue) {
    throw new Error(cfg.credentialIssue);
  }
  if (!cfg.clientEmail || !cfg.privateKey) {
    throw new Error('Google Sheets service-account credentials missing');
  }

  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64url(
    JSON.stringify({
      iss: cfg.clientEmail,
      scope: 'https://www.googleapis.com/auth/spreadsheets',
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600,
    })
  );
  const unsigned = `${header}.${claim}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(unsigned);
  signer.end();
  const signature = signer
    .sign(cfg.privateKey, 'base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');

  const body = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion: `${unsigned}.${signature}`,
  });

  const res = await request('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  const json = await res.body.json();
  if (!json.access_token) {
    throw new Error(`Google OAuth token failed: ${json.error || res.statusCode}`);
  }
  cachedToken = json.access_token;
  cachedTokenExp = now + Number(json.expires_in || 3600);
  return cachedToken;
}

function quoteSheetName(sheetName) {
  return `'${String(sheetName || '').replace(/'/g, "''")}'`;
}

async function sheetsRequest(path, { method = 'GET', body = null } = {}) {
  const token = await getAccessToken();
  const res = await request(`https://sheets.googleapis.com/v4/spreadsheets/${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: body == null ? undefined : JSON.stringify(body),
  });
  const text = await res.body.text();
  let json = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch (_) {
    json = { raw: text };
  }
  if (res.statusCode >= 400) {
    const msg = json?.error?.message || text.slice(0, 200) || res.statusCode;
    throw new Error(`Google Sheets ${res.statusCode}: ${msg}`);
  }
  return json;
}

function normalizeRecallForLookup(value) {
  return String(value || '')
    .trim()
    .replace(/^SP[_-]?/i, '')
    .trim();
}

async function listExistingRecallIds({ spreadsheetId, sheetName } = {}) {
  const cfg = getConfig();
  const id = spreadsheetId || cfg.spreadsheetId;
  const sheet = sheetName || cfg.sheetName;
  const range = `${quoteSheetName(sheet)}!B:B`;
  const encoded = `${encodeURIComponent(id)}/values/${encodeURIComponent(range)}?majorDimension=COLUMNS`;
  const data = await sheetsRequest(encoded);
  const values = data.values?.[0] || [];
  const recalls = new Set();
  for (const value of values) {
    const text = String(value || '').trim();
    if (!text || /^recall\s*id$/i.test(text)) continue;
    const normalized = normalizeRecallForLookup(text);
    if (normalized) recalls.add(normalized);
  }
  return recalls;
}

async function appendRows({ values, spreadsheetId, sheetName } = {}) {
  if (!Array.isArray(values) || !values.length) {
    return { appendedRows: 0, updates: null };
  }
  const cfg = getConfig();
  const id = spreadsheetId || cfg.spreadsheetId;
  const sheet = sheetName || cfg.sheetName;
  const range = `${quoteSheetName(sheet)}!A:V`;
  const qs = new URLSearchParams({
    valueInputOption: 'USER_ENTERED',
    insertDataOption: 'INSERT_ROWS',
    includeValuesInResponse: 'false',
  });
  const encoded = `${encodeURIComponent(id)}/values/${encodeURIComponent(range)}:append?${qs.toString()}`;
  const json = await sheetsRequest(encoded, {
    method: 'POST',
    body: { values },
  });
  return {
    appendedRows: json.updates?.updatedRows || values.length,
    updates: json.updates || null,
  };
}

async function batchUpdateValues({ spreadsheetId, data, valueInputOption = 'USER_ENTERED' } = {}) {
  if (!Array.isArray(data) || !data.length) return { totalUpdatedCells: 0 };
  const encoded = `${encodeURIComponent(spreadsheetId)}/values:batchUpdate`;
  return sheetsRequest(encoded, {
    method: 'POST',
    body: {
      valueInputOption,
      data,
    },
  });
}

function colIndexToLetter(colNum) {
  let temp;
  let letter = '';
  let n = Number(colNum);
  while (n > 0) {
    temp = (n - 1) % 26;
    letter = String.fromCharCode(temp + 65) + letter;
    n = Math.floor((n - temp - 1) / 26);
  }
  return letter;
}

function formatSheetDate(d = new Date()) {
  const day = String(d.getDate()).padStart(2, '0');
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const mon = months[d.getMonth()];
  const year = d.getFullYear();
  return `${day}-${mon}-${year}`;
}

module.exports = {
  sheetsRequest,
  quoteSheetName,
  getConfig,
  enabled,
  getCredentialIssue,
  listExistingRecallIds,
  appendRows,
  batchUpdateValues,
  colIndexToLetter,
  formatSheetDate,
  normalizeRecallForLookup,
};
