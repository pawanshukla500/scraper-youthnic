'use strict';

/**
 * Desktop agent device API (Protocol §§2-5): login/logout, grant, heartbeat
 * + commands, schedule pull/push. Mounted at /api/desktop.
 * Error shape is always { ok:false, code, error }.
 */

const express = require('express');
const logger = require('../utils/logger');
const auth = require('../utils/auth');
const { authenticate } = require('../utils/loginService');
const store = require('../utils/desktopStore');
const desktopGrant = require('../utils/desktopGrant');
const desktopSchedule = require('../utils/desktopSchedule');
const deviceAuth = require('../utils/desktopDeviceAuth');
const desktopDbRelay = require('../utils/desktopDbRelay');

const { sendError, httpsGate, requireDevice } = deviceAuth;

const router = express.Router();

router.use(httpsGate);

router.post('/auth/login', async (req, res) => {
  const body = req.body || {};
  const email = String(body.email || '').trim().toLowerCase();
  const password = String(body.password || '');
  const deviceId = String(body.deviceId || '').trim();
  if (!email || !password || !deviceId) {
    return sendError(res, 400, 'bad_request', 'email, password and deviceId are required');
  }

  const key = deviceAuth.rateLimitKey(req, email);
  const limit = deviceAuth.checkRateLimit(key);
  if (limit.limited) {
    res.set('Retry-After', String(limit.retryAfterSec));
    return sendError(res, 429, 'rate_limited', 'Too many failed sign-in attempts — try again later');
  }

  let result;
  try {
    result = await authenticate(email, password);
  } catch (err) {
    logger.warn({ err: err.message, email }, 'Desktop login authenticate failed');
    return sendError(res, 503, 'server_error', 'Sign-in unavailable');
  }
  if (!result) {
    deviceAuth.recordLoginFailure(key);
    return sendError(res, 401, 'invalid_credentials', 'Invalid email or password');
  }
  const { user } = result;
  if (user.role !== 'admin') {
    return sendError(res, 403, 'not_admin', 'Desktop agent access is admin-only');
  }
  deviceAuth.recordLoginSuccess(key);

  const token = deviceAuth.generateToken();
  const expiresAt = deviceAuth.tokenExpiry();
  try {
    await store.upsertDeviceLogin({
      deviceId,
      userId: user.id,
      deviceName: String(body.deviceName || ''),
      platform: String(body.platform || ''),
      appVersion: String(body.appVersion || ''),
      tokenHash: deviceAuth.hashToken(token),
      expiresAt,
      ip: req.ip || req.socket?.remoteAddress || null,
    });
    await auth.touchLogin(user.id).catch(() => {});
  } catch (err) {
    logger.warn({ err: err.message }, 'Desktop login failed to register device');
    return sendError(res, 503, 'server_error', 'Sign-in unavailable');
  }

  return res.status(200).json({
    ok: true,
    token,
    expiresAt: expiresAt.toISOString(),
    user: { id: user.id, name: user.name, email: user.email, role: user.role },
    device: { deviceId },
    serverTime: new Date().toISOString(),
  });
});

router.post('/auth/logout', requireDevice, async (req, res) => {
  try {
    await store.revokeDevice(req.device.deviceId);
  } catch (err) {
    logger.warn({ err: err.message }, 'Desktop logout revoke failed');
    return sendError(res, 503, 'server_error', 'Logout unavailable');
  }
  return res.json({ ok: true });
});

router.get('/grant', requireDevice, async (req, res) => {
  try {
    const grant = await desktopGrant.buildGrant(req);
    logger.info(
      { deviceId: req.device.deviceId, userId: req.user.id },
      'Desktop grant issued'
    );
    res.set('Cache-Control', 'no-store');
    return res.json(grant);
  } catch (err) {
    logger.warn({ err: err.message }, 'Desktop grant failed');
    return sendError(res, 503, 'server_error', 'Grant unavailable');
  }
});

router.post('/heartbeat', requireDevice, async (req, res) => {
  try {
    const status = req.body?.status;
    if (status && typeof status === 'object') {
      await store.setDeviceStatus(req.device.deviceId, status).catch((err) => {
        logger.warn({ err: err.message }, 'Desktop heartbeat status store failed');
      });
    }
    const [commands, grant, { version: scheduleVersion }] = await Promise.all([
      store.claimCommandsForDevice(req.device.deviceId),
      desktopGrant.buildGrant(req).catch(() => null),
      desktopSchedule.getSchedule(),
    ]);
    return res.json({
      ok: true,
      serverTime: new Date().toISOString(),
      grantVersion: grant ? grant.grantVersion : null,
      scheduleVersion,
      commands,
    });
  } catch (err) {
    logger.warn({ err: err.message }, 'Desktop heartbeat failed');
    return sendError(res, 503, 'server_error', 'Heartbeat unavailable');
  }
});

router.post('/commands/:id/result', requireDevice, async (req, res) => {
  const id = Number.parseInt(String(req.params.id || ''), 10);
  const status = String(req.body?.status || '');
  if (!Number.isInteger(id) || id <= 0 || (status !== 'done' && status !== 'failed')) {
    return sendError(res, 400, 'bad_request', "status must be 'done' or 'failed'");
  }
  try {
    const done = await store.finishCommand(id, req.device.deviceId, status, req.body?.result || {});
    if (!done) return sendError(res, 404, 'not_found', 'Command not found for this device');
    return res.json({ ok: true });
  } catch (err) {
    logger.warn({ err: err.message }, 'Desktop command result failed');
    return sendError(res, 503, 'server_error', 'Command result unavailable');
  }
});

router.get('/schedule', requireDevice, async (_req, res) => {
  try {
    const { version, schedule } = await desktopSchedule.getSchedule();
    return res.json({ ok: true, version, schedule });
  } catch (err) {
    logger.warn({ err: err.message }, 'Desktop schedule read failed');
    return sendError(res, 503, 'server_error', 'Schedule unavailable');
  }
});

router.put('/schedule', requireDevice, async (req, res) => {
  try {
    const result = await desktopSchedule.setSchedule(
      { baseVersion: req.body?.baseVersion, schedule: req.body?.schedule },
      req.user.id
    );
    if (result.conflict) {
      return sendError(res, 409, 'version_conflict', 'Schedule was changed on the server', {
        version: result.version,
        schedule: result.schedule,
      });
    }
    return res.json({ ok: true, version: result.version });
  } catch (err) {
    if (err.status === 400) return sendError(res, 400, 'bad_request', err.message);
    logger.warn({ err: err.message }, 'Desktop schedule write failed');
    return sendError(res, 503, 'server_error', 'Schedule unavailable');
  }
});

// Authenticated Admin HTTPS DB Relay: allows signed-in admin desktops to access the server's
// PostgreSQL databases cleanly even when port 5432 is firewalled or loopback-only.
router.post('/db/ping', requireDevice, async (req, res) => {
  try {
    const target = req.body?.target || 'primary';
    const result = await desktopDbRelay.pingTarget(target);
    return res.json(result);
  } catch (err) {
    if (err.status && err.status < 500) return sendError(res, err.status, err.code || 'bad_request', err.message);
    logger.warn({ err: err.message }, 'Desktop DB relay ping failed');
    return sendError(res, 503, 'db_unavailable', err.message || 'Database ping failed');
  }
});

router.post('/db/query', requireDevice, async (req, res) => {
  try {
    const result = await desktopDbRelay.executeQuery({
      target: req.body?.target || 'primary',
      text: req.body?.text,
      params: req.body?.params,
      steps: req.body?.steps,
    });
    return res.json(result);
  } catch (err) {
    if (err.status && err.status < 500) return sendError(res, err.status, err.code || 'bad_request', err.message, { pgCode: err.code || null });
    logger.warn({ err: err.message }, 'Desktop DB relay query failed');
    return sendError(res, 503, 'db_query_failed', err.message || 'Database query failed', { pgCode: err.code || null });
  }
});

router.post('/db/tx', requireDevice, async (req, res) => {
  const action = String(req.body?.action || '').trim().toLowerCase();
  try {
    if (action === 'begin') {
      const result = await desktopDbRelay.beginTx({
        deviceId: req.device.deviceId,
        target: req.body?.target || 'primary',
        transactional: req.body?.transactional !== false,
      });
      return res.json(result);
    }
    if (action === 'query') {
      const result = await desktopDbRelay.queryTx({
        deviceId: req.device.deviceId,
        txId: req.body?.txId,
        text: req.body?.text,
        params: req.body?.params,
      });
      return res.json(result);
    }
    if (action === 'commit' || action === 'rollback' || action === 'release') {
      const result = await desktopDbRelay.endTx({
        deviceId: req.device.deviceId,
        txId: req.body?.txId,
        action,
      });
      return res.json(result);
    }
    return sendError(res, 400, 'bad_request', "tx action must be 'begin', 'query', 'commit', 'rollback', or 'release'");
  } catch (err) {
    if (err.status && err.status < 500) return sendError(res, err.status, err.code || 'bad_request', err.message, { pgCode: err.code || null });
    logger.warn({ err: err.message, action }, 'Desktop DB relay tx failed');
    return sendError(res, 503, 'db_tx_failed', err.message || 'Database transaction failed', { pgCode: err.code || null });
  }
});

module.exports = router;
