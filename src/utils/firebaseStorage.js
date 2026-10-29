'use strict';

/**
 * Firebase Storage uploader (RankReady CatalogIQ).
 * Uses service-account JWT → Google OAuth → GCS upload.
 * Folder layout: amazon/{categoryId}/{asin}/img_0.jpg …
 * Uploads once per ASIN; skips if firebase_images already stored.
 */

const crypto = require('crypto');
const { request } = require('undici');
const logger = require('./logger');

function env(name, fallback = '') {
  const v = process.env[name];
  return v == null || v === '' ? fallback : String(v);
}

function getConfig() {
  const projectId = env('FIREBASE_ADMIN_PROJECT_ID') || env('NEXT_PUBLIC_FIREBASE_PROJECT_ID');
  const clientEmail = env('FIREBASE_ADMIN_CLIENT_EMAIL');
  let privateKey = env('FIREBASE_ADMIN_PRIVATE_KEY');
  if (privateKey.includes('\\n')) privateKey = privateKey.replace(/\\n/g, '\n');
  const bucket =
    env('FIREBASE_STORAGE_BUCKET') ||
    env('NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET') ||
    (projectId ? `${projectId}.firebasestorage.app` : '');
  return { projectId, clientEmail, privateKey, bucket };
}

function enabled() {
  const c = getConfig();
  return Boolean(c.projectId && c.clientEmail && c.privateKey && c.bucket);
}

function b64url(buf) {
  return Buffer.from(buf)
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

  const { clientEmail, privateKey } = getConfig();
  if (!clientEmail || !privateKey) throw new Error('Firebase admin credentials missing');

  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64url(
    JSON.stringify({
      iss: clientEmail,
      scope: 'https://www.googleapis.com/auth/devstorage.read_write',
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600,
    })
  );
  const unsigned = `${header}.${claim}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(unsigned);
  signer.end();
  const signature = signer.sign(privateKey, 'base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
  const jwt = `${unsigned}.${signature}`;

  const body = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion: jwt,
  });
  const res = await request('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  const json = await res.body.json();
  if (!json.access_token) {
    throw new Error(`Firebase token failed: ${json.error || res.statusCode}`);
  }
  cachedToken = json.access_token;
  cachedTokenExp = now + Number(json.expires_in || 3600);
  return cachedToken;
}

async function downloadBuffer(url) {
  const res = await request(url, {
    method: 'GET',
    headers: {
      'user-agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
    },
    maxRedirections: 5,
  });
  if (res.statusCode >= 400) {
    const t = await res.body.text();
    throw new Error(`Image download ${res.statusCode}: ${t.slice(0, 120)}`);
  }
  const ct = String(res.headers['content-type'] || 'image/jpeg').split(';')[0].trim();
  const buf = Buffer.from(await res.body.arrayBuffer());
  return { buffer: buf, contentType: ct || 'image/jpeg' };
}

function extFromContentType(ct) {
  if (/png/i.test(ct)) return 'png';
  if (/webp/i.test(ct)) return 'webp';
  if (/gif/i.test(ct)) return 'gif';
  return 'jpg';
}

/**
 * Upload one object to Firebase Storage / GCS.
 * @returns {Promise<{path:string, publicUrl:string, mediaLink:string}>}
 */
async function uploadBuffer({ objectPath, buffer, contentType }) {
  const { bucket } = getConfig();
  const token = await getAccessToken();
  const encoded = encodeURIComponent(objectPath);
  const uploadUrl =
    `https://storage.googleapis.com/upload/storage/v1/b/${bucket}/o` +
    `?uploadType=media&name=${encoded}`;

  const res = await request(uploadUrl, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': contentType || 'image/jpeg',
      'content-length': buffer.length,
    },
    body: buffer,
  });
  const json = await res.body.json();
  if (res.statusCode >= 400) {
    throw new Error(`GCS upload ${res.statusCode}: ${JSON.stringify(json).slice(0, 200)}`);
  }

  // Make object publicly readable (token in download URL for Firebase-style URLs)
  const downloadToken = crypto.randomBytes(16).toString('hex');
  const metaUrl = `https://storage.googleapis.com/storage/v1/b/${bucket}/o/${encoded}`;
  await request(metaUrl, {
    method: 'PATCH',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      metadata: { firebaseStorageDownloadTokens: downloadToken },
    }),
  });

  const publicUrl =
    `https://firebasestorage.googleapis.com/v0/b/${bucket}/o/${encoded}` +
    `?alt=media&token=${downloadToken}`;

  return {
    path: objectPath,
    publicUrl,
    mediaLink: json.mediaLink || publicUrl,
    bucket,
  };
}

/**
 * Upload Amazon product images once.
 * @param {{ asin:string, categoryId:string, imageUrls:string[], maxImages?:number }} opts
 */
async function uploadAsinImages({ asin, categoryId, imageUrls, maxImages = 8 }) {
  if (!enabled()) {
    logger.warn('Firebase Storage not configured — skipping image upload');
    return [];
  }
  const urls = (imageUrls || []).filter(Boolean).slice(0, maxImages);
  const out = [];
  for (let i = 0; i < urls.length; i++) {
    try {
      const { buffer, contentType } = await downloadBuffer(urls[i]);
      const ext = extFromContentType(contentType);
      const objectPath = `amazon/${categoryId || 'unknown'}/${asin}/img_${i}.${ext}`;
      const uploaded = await uploadBuffer({ objectPath, buffer, contentType });
      out.push({
        index: i,
        sourceUrl: urls[i],
        path: uploaded.path,
        url: uploaded.publicUrl,
      });
    } catch (err) {
      logger.warn({ asin, i, err: err.message }, 'Amazon image upload failed');
    }
  }
  return out;
}

/**
 * Upload customer review images to Firebase Storage.
 * @param {{ marketplace: string, identifier: string, reviewId: string|number, imageUrls: string[], maxImages?: number }} opts
 * @returns {Promise<string[]>} Array of permanent image URLs (Firebase public URLs or source URLs on fallback)
 */
async function uploadReviewImages({ marketplace, identifier, reviewId, imageUrls, maxImages = 6 }) {
  const urls = (imageUrls || []).filter(Boolean).slice(0, maxImages);
  if (!urls.length) return [];
  if (!enabled()) {
    return urls; // Graceful fallback: return original CDN URLs if Firebase Storage is not configured
  }

  const out = [];
  const safeMp = String(marketplace || 'reviews').toLowerCase();
  const safeId = String(identifier || 'unknown').toUpperCase();
  const safeRev = String(reviewId || Date.now()).replace(/[^a-zA-Z0-9_-]/g, '_');

  for (let i = 0; i < urls.length; i++) {
    const srcUrl = urls[i];
    try {
      const { buffer, contentType } = await downloadBuffer(srcUrl);
      const ext = extFromContentType(contentType);
      const objectPath = `reviews/${safeMp}/${safeId}/${safeRev}_img_${i}.${ext}`;
      const uploaded = await uploadBuffer({ objectPath, buffer, contentType });
      out.push(uploaded.publicUrl);
    } catch (err) {
      logger.warn({ marketplace: safeMp, identifier: safeId, i, err: err.message }, 'Review image upload to Firebase failed; preserving source URL');
      out.push(srcUrl);
    }
  }
  return out;
}

module.exports = {
  enabled,
  getConfig,
  uploadAsinImages,
  uploadReviewImages,
  uploadBuffer,
};
