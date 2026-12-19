'use strict';

/**
 * Authenticated Admin HTTPS DB Relay (server side).
 *
 * Lets an admin desktop signed in with a valid device bearer token execute
 * PostgreSQL queries and scoped client/transaction leases over HTTPS when direct
 * port 5432 access from the desktop PC is firewalled or loopback-only.
 */

const crypto = require('crypto');
const logger = require('./logger');

const VALID_TARGETS = new Set(['primary', 'offer', 'price', 'amazon']);
const MAX_STEPS_PER_BATCH = 500;
const MAX_TX_PER_DEVICE = 12;
const TX_IDLE_TTL_MS = 60_000;

const activeTxs = new Map();

function normalizeTarget(raw) {
  const t = String(raw || 'primary').trim().toLowerCase();
  if (!VALID_TARGETS.has(t)) {
    const err = new Error(`Invalid database target: ${t}`);
    err.status = 400;
    err.code = 'bad_request';
    throw err;
  }
  return t;
}

function resolveTargetModule(target) {
  const t = normalizeTarget(target);
  if (t === 'primary') return { name: t, mod: require('../db') };
  if (t === 'offer') return { name: t, mod: require('../db/offerDb') };
  if (t === 'price') return { name: t, mod: require('../db/priceDb') };
  if (t === 'amazon') {
    const amazonDb = require('../db/amazonDb');
    if (!amazonDb.pool) {
      const err = new Error('AMAZON_DATABASE_URL is not configured on the server');
      err.status = 400;
      err.code = 'target_not_configured';
      throw err;
    }
    return { name: t, mod: amazonDb };
  }
  const err = new Error(`Unsupported target: ${t}`);
  err.status = 400;
  err.code = 'bad_request';
  throw err;
}

async function runWithClientCompat(mod, fn) {
  if (typeof mod.withClient === 'function') {
    return mod.withClient(fn);
  }
  if (mod.pool && typeof mod.pool.connect === 'function') {
    const client = await mod.pool.connect();
    try {
      return await fn(client);
    } finally {
      client.release();
    }
  }
  throw new Error('Target database module does not support client checkout');
}

function execOnTarget(executor, text, params) {
  if (typeof text !== 'string' || !text.trim()) {
    const err = new Error('SQL text is required');
    err.status = 400;
    err.code = 'bad_request';
    throw err;
  }
  const list = Array.isArray(params) ? params : [];
  // Omit params array when empty so Simple Query Protocol supports multi-statement DDL (e.g. ensureSchema).
  return list.length > 0 ? executor.query(text, list) : executor.query(text);
}

function serializeResult(res) {
  return {
    rows: Array.isArray(res?.rows) ? res.rows : [],
    rowCount: res?.rowCount ?? 0,
    command: res?.command || '',
  };
}

async function pingTarget(target = 'primary') {
  const { name, mod } = resolveTargetModule(target);
  const t0 = Date.now();
  const res = await execOnTarget(mod, 'SELECT current_database() AS db, now() AS server_time');
  const latencyMs = Date.now() - t0;
  const amazonDb = require('../db/amazonDb');
  return {
    ok: true,
    relay: true,
    target: name,
    database: res.rows?.[0]?.db || null,
    latencyMs,
    targets: {
      primary: true,
      offer: true,
      price: true,
      amazon: Boolean(amazonDb.pool),
    },
  };
}

async function executeQuery({ target = 'primary', text, params, steps }) {
  const { mod } = resolveTargetModule(target);
  if (Array.isArray(steps)) {
    if (steps.length === 0 || steps.length > MAX_STEPS_PER_BATCH) {
      const err = new Error(`steps must contain 1..${MAX_STEPS_PER_BATCH} statements`);
      err.status = 400;
      err.code = 'bad_request';
      throw err;
    }
    return runWithClientCompat(mod, async (client) => {
      await client.query('BEGIN');
      try {
        const results = [];
        for (const step of steps) {
          const res = await execOnTarget(client, step?.text, step?.params);
          results.push(serializeResult(res));
        }
        await client.query('COMMIT');
        return { ok: true, results };
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      }
    });
  }
  const res = await execOnTarget(mod, text, params);
  return { ok: true, ...serializeResult(res) };
}

function countDeviceTxs(deviceId) {
  let count = 0;
  for (const tx of activeTxs.values()) {
    if (tx.deviceId === deviceId && !tx.finished) count += 1;
  }
  return count;
}

function refreshTxTimer(tx) {
  if (tx.timer) clearTimeout(tx.timer);
  tx.timer = setTimeout(() => {
    endTx({ deviceId: tx.deviceId, txId: tx.txId, action: tx.transactional ? 'rollback' : 'release', reason: 'idle-timeout' })
      .catch(() => {});
  }, TX_IDLE_TTL_MS);
  if (typeof tx.timer.unref === 'function') tx.timer.unref();
}

async function beginTx({ deviceId, target = 'primary', transactional = true }) {
  if (countDeviceTxs(deviceId) >= MAX_TX_PER_DEVICE) {
    const err = new Error('Too many concurrent desktop database transactions');
    err.status = 429;
    err.code = 'too_many_transactions';
    throw err;
  }
  const { name, mod } = resolveTargetModule(target);
  const txId = crypto.randomUUID();
  let resolveReady;
  let rejectReady;
  const ready = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  runWithClientCompat(mod, async (client) => {
    let entry = null;
    try {
      if (transactional) await client.query('BEGIN');
      await new Promise((resolveHold) => {
        entry = {
          txId,
          deviceId,
          target: name,
          client,
          transactional: Boolean(transactional),
          finished: false,
          resolveHold,
          timer: null,
        };
        activeTxs.set(txId, entry);
        refreshTxTimer(entry);
        resolveReady();
      });
    } catch (err) {
      activeTxs.delete(txId);
      if (entry && entry.timer) clearTimeout(entry.timer);
      throw err;
    }
  }).catch((err) => {
    rejectReady(err);
    logger.warn({ err: err.message, txId }, 'Desktop DB relay tx lease ended with error');
  });

  await ready;
  return { ok: true, txId, target: name };
}

function getOwnedTx(deviceId, txId) {
  const tx = activeTxs.get(String(txId || ''));
  if (!tx || tx.deviceId !== deviceId || tx.finished) {
    const err = new Error('Transaction lease not found or expired');
    err.status = 404;
    err.code = 'tx_not_found';
    throw err;
  }
  refreshTxTimer(tx);
  return tx;
}

async function queryTx({ deviceId, txId, text, params }) {
  const tx = getOwnedTx(deviceId, txId);
  const res = await execOnTarget(tx.client, text, params);
  return { ok: true, ...serializeResult(res) };
}

async function endTx({ deviceId, txId, action = 'commit', reason = null }) {
  const tx = activeTxs.get(String(txId || ''));
  if (!tx || tx.deviceId !== deviceId) {
    return { ok: true, closed: false };
  }
  if (tx.finished) return { ok: true, closed: true };
  tx.finished = true;
  if (tx.timer) {
    clearTimeout(tx.timer);
    tx.timer = null;
  }
  activeTxs.delete(tx.txId);
  try {
    if (tx.transactional) {
      await tx.client.query(action === 'commit' ? 'COMMIT' : 'ROLLBACK');
    }
  } catch (err) {
    if (action === 'commit') {
      await tx.client.query('ROLLBACK').catch(() => {});
      throw err;
    }
  } finally {
    if (reason) logger.warn({ txId: tx.txId, reason }, 'Desktop DB relay tx auto-closed');
    tx.resolveHold();
  }
  return { ok: true, closed: true };
}

async function closeAllTxs() {
  const entries = Array.from(activeTxs.values());
  for (const tx of entries) {
    await endTx({ deviceId: tx.deviceId, txId: tx.txId, action: 'rollback' }).catch(() => {});
  }
}

module.exports = {
  normalizeTarget,
  pingTarget,
  executeQuery,
  beginTx,
  queryTx,
  endTx,
  closeAllTxs,
};
