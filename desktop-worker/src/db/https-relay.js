'use strict';

/**
 * Authenticated Admin HTTPS DB Relay client (desktop side).
 *
 * Activated automatically by db-client when the desktop user is signed in as
 * an admin and direct PostgreSQL port 5432 access is unavailable, firewalled,
 * or loopback-only on the server.
 */

const DEFAULT_RELAY_TIMEOUT_MS = 45_000;
const UNSUPPORTED_BACKOFF_MS = 30_000;

let activeAgentClient = null;
let serverSupported = null; // null = unknown, true = supported, false = recent 404
let relayUnsupportedUntil = 0;

function configure(agentClient) {
  activeAgentClient = agentClient || null;
  serverSupported = null;
  relayUnsupportedUntil = 0;
}

function getAgentClient() {
  return activeAgentClient;
}

function canUse() {
  if (process.env.DESKTOP_DISABLE_DB_RELAY === '1') return false;
  if (!activeAgentClient || !activeAgentClient.token) return false;
  if (serverSupported === false && Date.now() < relayUnsupportedUntil) return false;
  return true;
}

function resetSupportCache() {
  serverSupported = null;
  relayUnsupportedUntil = 0;
}

function isSupported() {
  return !(serverSupported === false && Date.now() < relayUnsupportedUntil);
}

function markRelayResponseError(err) {
  if (!err) return;
  if (err.status === 404) {
    serverSupported = false;
    relayUnsupportedUntil = Date.now() + UNSUPPORTED_BACKOFF_MS;
  }
  if (err && err.body && err.body.pgCode) {
    err.pgCode = err.body.pgCode;
    if (err.code === 'db_query_failed' || err.code === 'db_tx_failed') {
      err.code = err.body.pgCode;
    }
  }
}

async function relayPost(pathname, body, { timeoutMs = DEFAULT_RELAY_TIMEOUT_MS, retryOnWaking = false } = {}) {
  if (!activeAgentClient || !activeAgentClient.token) {
    const err = new Error('Not signed in to the desktop agent server');
    err.code = 'NOT_SIGNED_IN';
    throw err;
  }
  try {
    const res = await activeAgentClient._request('POST', pathname, body, { timeoutMs, retryOnWaking });
    if (pathname === '/api/desktop/db/ping' && res && res.ok) {
      serverSupported = true;
      relayUnsupportedUntil = 0;
    }
    return res;
  } catch (err) {
    markRelayResponseError(err);
    throw err;
  }
}

async function ping(target = 'primary') {
  return relayPost('/api/desktop/db/ping', { target }, { timeoutMs: 20_000, retryOnWaking: true });
}

async function query(target = 'primary', text, params) {
  if (typeof text !== 'string' || !text.trim()) {
    throw new Error('SQL text is required');
  }
  const cleanParams = Array.isArray(params) ? params : [];
  return relayPost('/api/desktop/db/query', { target, text, params: cleanParams });
}

async function querySteps(target = 'primary', steps) {
  return relayPost('/api/desktop/db/query', { target, steps });
}

async function withClient(target = 'primary', fn, { transactional = false } = {}) {
  const { txId } = await relayPost('/api/desktop/db/tx', {
    action: 'begin',
    target,
    transactional: Boolean(transactional),
  });
  const relayClient = {
    query: (text, params) => relayPost('/api/desktop/db/tx', {
      action: 'query',
      txId,
      text,
      params: Array.isArray(params) ? params : [],
    }),
  };
  let committed = false;
  try {
    const result = await fn(relayClient);
    await relayPost('/api/desktop/db/tx', {
      action: transactional ? 'commit' : 'release',
      txId,
    });
    committed = true;
    return result;
  } catch (err) {
    if (!committed) {
      await relayPost('/api/desktop/db/tx', {
        action: transactional ? 'rollback' : 'release',
        txId,
      }).catch(() => {});
    }
    throw err;
  }
}

async function withTransaction(target = 'primary', fn) {
  return withClient(target, fn, { transactional: true });
}

module.exports = {
  configure,
  getAgentClient,
  canUse,
  resetSupportCache,
  isSupported,
  ping,
  query,
  querySteps,
  withClient,
  withTransaction,
};
