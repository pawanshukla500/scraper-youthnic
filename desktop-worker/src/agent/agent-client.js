'use strict';

/**
 * Server-provisioned agent client (Protocol §8): HTTPS control plane to
 * /api/desktop/* with states signed-out → signing-in → connected →
 * degraded (offline, cached grant) → signed-out. The device token and the
 * cached grant live in the encrypted secure store; the deviceId is a stable
 * per-install UUID in data/device.json.
 *
 * Emits: 'state' (state string), 'grant' (grant object), 'command'
 * ({id, command, payload}), 'log' ({level, message}).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { createSecureStore } = require('./secure-store');

const DEFAULT_SERVER_URL = 'https://scraper.youthnic.shop';
const REQUEST_TIMEOUT_MS = 15_000;
// FDW_HEARTBEAT_MS lets the end-to-end test run on a short interval; real installs keep 30 s.
const HEARTBEAT_BASE_MS = Math.max(500, Number(process.env.FDW_HEARTBEAT_MS) || 30_000);

function resolveServerUrl({ baseUrl, configServerUrl, env = process.env } = {}) {
  return String(baseUrl || configServerUrl || env.APP_PUBLIC_URL || DEFAULT_SERVER_URL).replace(/\/$/, '');
}

function assertUsableServerUrl(serverUrl, { allowInsecure = false, config = {} } = {}) {
  let url;
  try {
    url = new URL(serverUrl);
  } catch (_) {
    throw new Error(`Invalid desktop server URL: ${serverUrl}`);
  }
  const loopback = ['127.0.0.1', 'localhost', '::1'].includes(url.hostname);
  if (url.protocol !== 'https:' && !loopback && !allowInsecure && config.allowInsecureServer !== true) {
    throw new Error('Desktop server URL must use HTTPS (or set allowInsecureServer for loopback testing)');
  }
  return url.toString().replace(/\/$/, '');
}

const FIREWALL_MESSAGE = "The server's firewall (Cloudflare) is challenging this app instead of passing the request through. "
  + 'An administrator must allow /api/desktop/* in Cloudflare (a WAF "Skip" rule), then try again.';
const WAKING_MESSAGE = 'The web server is waking up from hosting hibernation or temporarily busy (HTTP 429/503). Wait 30 seconds and try again.';

function isServerWakingResponse(res, json) {
  try {
    const header = (name) => (res && res.headers && typeof res.headers.get === 'function' ? String(res.headers.get(name) || '') : '');
    const renderRouting = header('x-render-routing').toLowerCase();
    const contentType = header('content-type').toLowerCase();
    if (renderRouting.includes('hibernate')) return true;
    if ((res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504)
      && !isFirewallChallenge(res)
      && (!json || (!json.code && !json.error))
      && !contentType.includes('application/json')) {
      return true;
    }
    return false;
  } catch (_) {
    return false;
  }
}

/**
 * Cloudflare answers non-browser clients with an HTML "Just a moment..." challenge (usually HTTP 429/403) when a
 * bot rule is on. The API itself only ever answers JSON, so an HTML reply from Cloudflare is never our server.
 */
function isFirewallChallenge(res) {
  try {
    const header = (name) => (res && res.headers && typeof res.headers.get === 'function' ? res.headers.get(name) : null);
    if (String(header('cf-mitigated') || '').toLowerCase() === 'challenge') return true;
    return String(header('server') || '').toLowerCase() === 'cloudflare'
      && String(header('content-type') || '').toLowerCase().includes('text/html')
      && (res.status === 403 || res.status === 429);
  } catch (_) {
    return false;
  }
}

class AgentClient extends EventEmitter {
  constructor({
    baseUrl,
    configServerUrl,
    allowInsecureServer = false,
    dataDir,
    fetchImpl = (...args) => fetch(...args),
    secureStore,
    appVersion = '1.0.0',
    platform = process.platform,
    deviceName = '',
    log = () => {},
  } = {}) {
    super();
    this.allowInsecureServer = Boolean(allowInsecureServer);
    this.serverUrl = assertUsableServerUrl(
      resolveServerUrl({ baseUrl, configServerUrl }),
      { allowInsecure: this.allowInsecureServer }
    );
    this.dataDir = dataDir || path.join(__dirname, '..', '..', 'data');
    this.fetchImpl = fetchImpl;
    this.store = secureStore || createSecureStore({ dataDir: this.dataDir });
    this.appVersion = appVersion;
    this.platform = platform;
    this.deviceName = deviceName;
    this._log = log;
    this.state = 'signed-out';
    this.user = null;
    this.grant = null;
    this.tokenExpiresAt = null;
    this._token = null;
    this._heartbeatTimer = null;
    this._heartbeatFailures = 0;
    this._stopped = false;
    this.deviceId = this._loadOrCreateDeviceId();
  }

  _emitLog(level, message) {
    this._log(level, message);
    this.emit('log', { level, message });
  }

  _setState(next) {
    if (this.state === next) return;
    this.state = next;
    this.emit('state', next);
  }

  _loadOrCreateDeviceId() {
    const file = path.join(this.dataDir, 'device.json');
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && typeof parsed.deviceId === 'string' && parsed.deviceId) return parsed.deviceId;
    } catch (_) {}
    const deviceId = crypto.randomUUID();
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ deviceId }, null, 2), 'utf8');
    } catch (_) {}
    return deviceId;
  }

  get token() {
    return this._token;
  }

  _saveSession({ token, user, expiresAt }) {
    this._token = token;
    this.user = user || null;
    this.tokenExpiresAt = expiresAt || null;
    this.store.save('agent-session', {
      token,
      user: this.user,
      expiresAt: this.tokenExpiresAt,
      deviceId: this.deviceId,
    });
  }

  _clearSession() {
    this._token = null;
    this.user = null;
    this.grant = null;
    this.tokenExpiresAt = null;
    this.store.delete('agent-session');
    this.store.delete('agent-grant');
  }

  setServerUrl(nextUrl, { allowInsecure } = {}) {
    if (allowInsecure !== undefined) this.allowInsecureServer = Boolean(allowInsecure);
    const normalized = assertUsableServerUrl(
      resolveServerUrl({ configServerUrl: nextUrl }),
      { allowInsecure: this.allowInsecureServer }
    );
    if (normalized !== this.serverUrl) {
      this.serverUrl = normalized;
      this._clearSession();
      this.lastError = null;
      this._setState('signed-out');
    }
    return this.serverUrl;
  }

  async _request(method, pathname, body, options = {}) {
    const attempt = async () => {
      const controller = new AbortController();
      const timeoutMs = Number(options?.timeoutMs) > 0 ? Number(options.timeoutMs) : REQUEST_TIMEOUT_MS;
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await this.fetchImpl(`${this.serverUrl}${pathname}`, {
          method,
          headers: {
            'Content-Type': 'application/json',
            ...(this._token ? { Authorization: `Bearer ${this._token}` } : {}),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: controller.signal,
        });
        const json = await res.json().catch(() => ({}));
        if (json && typeof json === 'object' && json.tokenRefresh?.token) {
          this._saveSession({
            token: json.tokenRefresh.token,
            user: this.user,
            expiresAt: json.tokenRefresh.expiresAt,
          });
          this._emitLog('info', 'Desktop device token rotated by server.');
          delete json.tokenRefresh;
        }
        if (!res.ok && isFirewallChallenge(res)) {
          const err = new Error(FIREWALL_MESSAGE);
          err.status = res.status;
          err.code = 'firewall_challenge';
          throw err;
        }
        if (!res.ok && isServerWakingResponse(res, json)) {
          const err = new Error(WAKING_MESSAGE);
          err.status = res.status;
          err.code = 'server_waking';
          throw err;
        }
        if (!res.ok) {
          const err = new Error(json.error || `Desktop API ${method} ${pathname} failed (${res.status})`);
          err.status = res.status;
          err.code = json.code || 'server_error';
          err.body = json;
          throw err;
        }
        return json;
      } finally {
        clearTimeout(timer);
      }
    };

    try {
      return await attempt();
    } catch (err) {
      const canRetry = Boolean(options?.retryOnWaking) &&
        (err.code === 'server_waking' || err.status === 502 || err.status === 503 || err.status === 504);
      if (!canRetry) throw err;
      await new Promise((r) => setTimeout(r, 1500));
      return attempt();
    }
  }

  /** Synchronously hydrate cached token/user/grant on boot before async restore completes. */
  loadCachedSessionSync() {
    if (this._token) return Boolean(this._token);
    const saved = this.store.load('agent-session');
    if (!saved?.token) return false;
    if (saved.expiresAt) {
      const exp = new Date(saved.expiresAt).getTime();
      if (Number.isFinite(exp) && exp <= Date.now()) {
        return false;
      }
    }
    this._token = saved.token;
    this.user = saved.user || null;
    this.tokenExpiresAt = saved.expiresAt || null;
    this.grant = this.store.load('agent-grant');
    if (this.state === 'signed-out') this._setState('degraded');
    return true;
  }

  async login(email, password) {
    this._setState('signing-in');
    try {
      const json = await this._request('POST', '/api/desktop/auth/login', {
        email: String(email || '').trim().toLowerCase(),
        password: String(password || ''),
        deviceId: this.deviceId,
        deviceName: this.deviceName,
        platform: this.platform,
        appVersion: this.appVersion,
      }, { retryOnWaking: true, timeoutMs: 25_000 });
      this._saveSession({ token: json.token, user: json.user, expiresAt: json.expiresAt });
      this.lastError = null;
      let grantOk = true;
      try {
        await this.fetchGrant();
      } catch (err) {
        grantOk = false;
        this.lastError = err && err.message ? err.message : String(err);
        this._emitLog('warn', `Initial server settings fetch failed (${this.lastError}); will retry on heartbeat.`);
      }
      this._setState(grantOk ? 'connected' : 'degraded');
      this._heartbeatFailures = 0;
      this._scheduleHeartbeat();
      return { ok: true, user: json.user, expiresAt: json.expiresAt };
    } catch (err) {
      this._setState('signed-out');
      this._emitLog('warn', `Desktop agent sign-in failed: ${err.message}`);
      return { ok: false, error: err.message, code: err.code || 'server_error', status: err.status || 0 };
    }
  }

  async fetchGrant() {
    if (!this._token) throw new Error('Not signed in to the desktop agent server');
    const grant = await this._request('GET', '/api/desktop/grant', undefined, { retryOnWaking: true });
    this.grant = grant;
    this.lastError = null;
    this.store.save('agent-grant', grant);
    this.emit('grant', grant);
    return grant;
  }

  getCachedGrant() {
    if (this.grant) return this.grant;
    const cached = this.store.load('agent-grant');
    if (cached) this.grant = cached;
    return cached;
  }

  /** Restore a saved session (boot path): connected, or degraded offline with the cached grant. */
  async restore() {
    const saved = this.store.load('agent-session');
    if (!saved?.token) {
      this._setState('signed-out');
      return { restored: false };
    }
    this._token = saved.token;
    this.user = saved.user || null;
    this.tokenExpiresAt = saved.expiresAt || null;
    this.grant = this.store.load('agent-grant');
    try {
      await this.fetchGrant();
      this._setState('connected');
    } catch (err) {
      if (err.status === 401 || err.status === 403) {
        this._clearSession();
        this._setState('signed-out');
        this._emitLog('warn', 'Saved desktop agent session is no longer valid — sign in again.');
        return { restored: false, expired: true };
      }
      this._setState('degraded');
      this._emitLog('warn', `Desktop agent server unreachable — using cached grant (${err.message}).`);
      if (this.grant) this.emit('grant', this.grant);
    }
    this._stopped = false;
    this._scheduleHeartbeat();
    return { restored: true, user: this.user, state: this.state };
  }

  _scheduleHeartbeat() {
    if (this._heartbeatTimer) clearTimeout(this._heartbeatTimer);
    if (this._stopped || !this._token) return;
    const backoff = Math.min(300_000, HEARTBEAT_BASE_MS * 2 ** Math.min(this._heartbeatFailures, 4));
    const jitterSpan = Math.min(10_000, Math.floor(HEARTBEAT_BASE_MS / 3));
    const jitter = Math.floor(Math.random() * jitterSpan) - Math.floor(jitterSpan / 2);
    this._heartbeatTimer = setTimeout(() => {
      this._heartbeatTimer = null;
      this.heartbeat().catch(() => {});
    }, Math.max(Math.min(5_000, HEARTBEAT_BASE_MS), backoff + jitter));
    if (typeof this._heartbeatTimer.unref === 'function') this._heartbeatTimer.unref();
  }

  setStatusProvider(fn) {
    this._statusProvider = typeof fn === 'function' ? fn : null;
  }

  async heartbeat() {
    if (!this._token) return null;
    try {
      const status = this._statusProvider ? await this._statusProvider() : {};
      const res = await this._request('POST', '/api/desktop/heartbeat', { status });
      this._heartbeatFailures = 0;
      this.lastHeartbeatAt = new Date().toISOString();
      this.lastError = null;
      if (this.state === 'degraded') this._setState('connected');
      const cachedGrantVersion = this.grant?.grantVersion || null;
      const cachedScheduleVersion = typeof this.grant?.schedule?.version === 'number' ? this.grant.schedule.version : null;
      if (
        (res.grantVersion && res.grantVersion !== cachedGrantVersion)
        || (typeof res.scheduleVersion === 'number' && res.scheduleVersion !== cachedScheduleVersion)
      ) {
        await this.fetchGrant().catch(() => {});
      }
      for (const command of res.commands || []) {
        this.emit('command', command);
      }
      this._scheduleHeartbeat();
      return res;
    } catch (err) {
      this._heartbeatFailures += 1;
      this.lastError = err.message;
      if (err.status === 401 || err.status === 403) {
        this._clearSession();
        this._setState('signed-out');
        this._emitLog('warn', 'Desktop agent session ended by the server — sign in again.');
        return null;
      }
      this._setState('degraded');
      this._emitLog('warn', `Desktop agent heartbeat failed (${err.message}); backing off.`);
      this._scheduleHeartbeat();
      return null;
    }
  }

  /** Push a schedule edit with optimistic locking; throws the 409 body on conflict. */
  async pushSchedule({ baseVersion, schedule }) {
    return this._request('PUT', '/api/desktop/schedule', { baseVersion, schedule });
  }

  async reportCommandResult(id, status, result) {
    return this._request('POST', `/api/desktop/commands/${encodeURIComponent(id)}/result`, {
      status,
      result: result || {},
    });
  }

  async logout() {
    this._stopped = true;
    if (this._heartbeatTimer) {
      clearTimeout(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
    if (this._token) {
      await this._request('POST', '/api/desktop/auth/logout').catch(() => {});
    }
    this._clearSession();
    this._setState('signed-out');
    return { ok: true };
  }

  stop() {
    this._stopped = true;
    if (this._heartbeatTimer) {
      clearTimeout(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
  }

  getStatus() {
    return {
      state: this.state,
      deviceId: this.deviceId,
      serverUrl: this.serverUrl,
      user: this.user,
      tokenExpiresAt: this.tokenExpiresAt,
      grantVersion: this.grant?.grantVersion || null,
      scheduleVersion: typeof this.grant?.schedule?.version === 'number' ? this.grant.schedule.version : null,
      lastHeartbeatAt: this.lastHeartbeatAt || null,
      lastError: this.lastError || null,
    };
  }
}

module.exports = { AgentClient, resolveServerUrl, assertUsableServerUrl, isFirewallChallenge, isServerWakingResponse, DEFAULT_SERVER_URL };
