'use strict';

/**
 * Boot-time helpers: the engine's database pools (and the root-app scraper modules) are built when the
 * process starts, so a database connection granted by the server has to be known BEFORE they load.
 * The encrypted cached grant (written by the agent client) is read here, early and defensively.
 */

const DEFAULT_DATABASE_URL = 'postgresql://postgres:postgres@localhost:5432/flipkart';

/** The shipped example config carries the local default; that is "not configured", not a pinned choice. */
function isPlaceholderDatabaseUrl(url) {
  const value = String(url || '').trim();
  if (!value) return true;
  return /^postgres(ql)?:\/\/postgres:postgres@(localhost|127\.0\.0\.1):5432\/flipkart\/?$/i.test(value);
}

/** @returns {string|null} the database URL from the cached server grant, or null */
function cachedDatabaseUrl(dataDir) {
  try {
    const { createSecureStore } = require('./secure-store');
    const grant = createSecureStore({ dataDir }).load('agent-grant');
    const url = grant && grant.database && grant.database.url;
    return typeof url === 'string' && /^postgres(ql)?:\/\//i.test(url) ? url : null;
  } catch (_) {
    return null;
  }
}

module.exports = { DEFAULT_DATABASE_URL, isPlaceholderDatabaseUrl, cachedDatabaseUrl };
