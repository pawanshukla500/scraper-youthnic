'use strict';

/**
 * Encrypted-at-rest store for agent secrets (device token, cached grant).
 *
 * Primary: AES-256-GCM with a per-install key file (mode 0600) stored next
 * to the data. On Windows the store first tries DPAPI (PowerShell
 * ProtectedData) and falls back to AES when that is unavailable; a DPAPI
 * blob read on a non-Windows host is treated as missing.
 *
 * File format per named entry (`<dataDir>/<name>.secure.json`):
 *   { v: 1, mode: 'aes', iv, tag, data }         (base64url parts)
 *   { v: 1, mode: 'dpapi', data }                (base64 DPAPI blob)
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const DPAPI_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
# The mode arrives in the environment: with powershell -Command <script> <arg>, the extra argument is appended
# to the command text and the argument list stays empty, which made every call take the Unprotect branch and fail.
$mode = $env:FDW_DPAPI_MODE
$inputBytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())
if ($mode -eq 'protect') {
  $out = [System.Security.Cryptography.ProtectedData]::Protect($inputBytes, $null, 'CurrentUser')
} else {
  $out = [System.Security.Cryptography.ProtectedData]::Unprotect($inputBytes, $null, 'CurrentUser')
}
[Console]::Write([Convert]::ToBase64String($out))
`;

function dpapiCrypt(mode, buffer) {
  const out = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', DPAPI_SCRIPT],
    {
      input: buffer.toString('base64'),
      maxBuffer: 10 * 1024 * 1024,
      timeout: 30_000,
      env: { ...process.env, FDW_DPAPI_MODE: mode },
    }
  );
  return Buffer.from(String(out).trim(), 'base64');
}

function createSecureStore({ dataDir } = {}) {
  const dir = dataDir || path.join(__dirname, '..', '..', 'data');
  const keyPath = path.join(dir, '.agent-key');

  function ensureDir() {
    fs.mkdirSync(dir, { recursive: true });
  }

  function loadKey() {
    ensureDir();
    try {
      const raw = fs.readFileSync(keyPath, 'utf8').trim();
      const key = Buffer.from(raw, 'base64url');
      if (key.length === 32) return key;
    } catch (_) {}
    const key = crypto.randomBytes(32);
    fs.writeFileSync(keyPath, key.toString('base64url'), { mode: 0o600 });
    try { fs.chmodSync(keyPath, 0o600); } catch (_) {}
    return key;
  }

  function entryPath(name) {
    const safe = String(name).replace(/[^a-zA-Z0-9_-]/g, '_');
    return path.join(dir, `${safe}.secure.json`);
  }

  function encryptWithAes(obj) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', loadKey(), iv);
    const plain = Buffer.from(JSON.stringify(obj), 'utf8');
    const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
    return {
      v: 1,
      mode: 'aes',
      iv: iv.toString('base64url'),
      tag: cipher.getAuthTag().toString('base64url'),
      data: ct.toString('base64url'),
    };
  }

  function decryptWithAes(entry) {
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      loadKey(),
      Buffer.from(entry.iv, 'base64url')
    );
    decipher.setAuthTag(Buffer.from(entry.tag, 'base64url'));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(entry.data, 'base64url')),
      decipher.final(),
    ]);
    return JSON.parse(plain.toString('utf8'));
  }

  function save(name, obj) {
    ensureDir();
    let entry = null;
    if (process.platform === 'win32' && process.env.WORKER_SECURE_STORE !== 'aes') {
      try {
        const blob = dpapiCrypt('protect', Buffer.from(JSON.stringify(obj), 'utf8'));
        entry = { v: 1, mode: 'dpapi', data: blob.toString('base64') };
      } catch (_) {
        entry = null; // fall back to AES below
      }
    }
    if (!entry) entry = encryptWithAes(obj);
    const file = entryPath(name);
    fs.writeFileSync(file, JSON.stringify(entry), { mode: 0o600 });
    try { fs.chmodSync(file, 0o600); } catch (_) {}
  }

  function load(name) {
    let entry;
    try {
      entry = JSON.parse(fs.readFileSync(entryPath(name), 'utf8'));
    } catch (_) {
      return null;
    }
    try {
      if (entry.mode === 'dpapi') {
        if (process.platform !== 'win32') return null;
        const plain = dpapiCrypt('unprotect', Buffer.from(String(entry.data), 'base64'));
        return JSON.parse(plain.toString('utf8'));
      }
      if (entry.mode === 'aes') return decryptWithAes(entry);
    } catch (_) {
      return null;
    }
    return null;
  }

  function remove(name) {
    try { fs.unlinkSync(entryPath(name)); } catch (_) {}
  }

  function has(name) {
    return fs.existsSync(entryPath(name));
  }

  return { save, load, delete: remove, has, dir };
}

module.exports = { createSecureStore };
