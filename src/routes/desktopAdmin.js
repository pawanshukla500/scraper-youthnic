'use strict';

/**
 * Web admin API for the desktop agent (Protocol §6): cookie-session admin
 * only, mounted at /api/desktop-admin. Session endpoints never return
 * cookie values.
 */

const express = require('express');
const logger = require('../utils/logger');
const settings = require('../utils/settings');
const store = require('../utils/desktopStore');
const desktopSchedule = require('../utils/desktopSchedule');
const desktopGrant = require('../utils/desktopGrant');
const { sendError } = require('../utils/desktopDeviceAuth');
const { encryptSecret, decryptSecretValue } = require('../utils/secretBox');

const router = express.Router();

function requireAdmin(req, res, next) {
  if (req.user?.role === 'admin') return next();
  return sendError(res, 403, 'not_admin', 'Desktop admin access is admin-only');
}

router.use(requireAdmin);

function serverError(res, err, what) {
  logger.warn({ err: err.message }, `${what} failed`);
  return sendError(res, 503, 'server_error', `${what} unavailable`);
}

router.get('/devices', async (_req, res) => {
  try {
    const rows = await store.listDevices();
    const now = Date.now();
    return res.json({
      ok: true,
      devices: rows.map((d) => ({
        deviceId: d.device_id,
        deviceName: d.device_name,
        platform: d.platform,
        appVersion: d.app_version,
        user: { id: d.user_id, name: d.user_name, email: d.user_email, role: d.user_role },
        createdAt: d.created_at,
        lastSeenAt: d.last_seen_at,
        lastIp: d.last_ip,
        tokenExpiresAt: d.token_expires_at,
        revoked: Boolean(d.revoked_at),
        online: Boolean(d.last_seen_at) && now - new Date(d.last_seen_at).getTime() < 90_000,
        status: d.status || {},
      })),
    });
  } catch (err) {
    return serverError(res, err, 'Desktop devices');
  }
});

router.post('/devices/:deviceId/revoke', async (req, res) => {
  try {
    const found = await store.revokeDevice(String(req.params.deviceId));
    if (!found) return sendError(res, 404, 'not_found', 'Device not found');
    return res.json({ ok: true });
  } catch (err) {
    return serverError(res, err, 'Desktop device revoke');
  }
});

router.get('/schedule', async (_req, res) => {
  try {
    const { version, schedule } = await desktopSchedule.getSchedule();
    return res.json({ ok: true, version, schedule });
  } catch (err) {
    return serverError(res, err, 'Desktop schedule');
  }
});

router.put('/schedule', async (req, res) => {
  try {
    const result = await desktopSchedule.setSchedule(
      { baseVersion: req.body?.baseVersion, schedule: req.body?.schedule },
      req.user.id
    );
    if (result.conflict) {
      return sendError(res, 409, 'version_conflict', 'Schedule was changed elsewhere', {
        version: result.version,
        schedule: result.schedule,
      });
    }
    return res.json({ ok: true, version: result.version, schedule: result.schedule });
  } catch (err) {
    if (err.status === 400) return sendError(res, 400, 'bad_request', err.message);
    return serverError(res, err, 'Desktop schedule write');
  }
});

router.post('/commands', async (req, res) => {
  const body = req.body || {};
  const command = String(body.command || '');
  const payload = body.payload && typeof body.payload === 'object' ? body.payload : {};
  if (!store.COMMANDS.includes(command)) {
    return sendError(res, 400, 'bad_request', `Unknown command: ${command || '(empty)'}`);
  }
  if (command === 'run-task' && !desktopSchedule.TASKS.includes(String(payload.task || ''))) {
    return sendError(res, 400, 'bad_request', `run-task requires payload.task in ${desktopSchedule.TASKS.join(', ')}`);
  }
  if (command === 'login-marketplace' && !store.MARKETPLACES.includes(String(payload.marketplace || ''))) {
    return sendError(res, 400, 'bad_request', `login-marketplace requires payload.marketplace in ${store.MARKETPLACES.join(', ')}`);
  }
  try {
    const id = await store.createCommand({
      deviceId: body.deviceId ? String(body.deviceId) : null,
      command,
      payload,
      createdBy: req.user.id,
    });
    return res.status(201).json({ ok: true, id });
  } catch (err) {
    return serverError(res, err, 'Desktop command');
  }
});

router.get('/commands', async (req, res) => {
  try {
    const commands = await store.listCommands(req.query.limit);
    return res.json({ ok: true, commands });
  } catch (err) {
    return serverError(res, err, 'Desktop commands');
  }
});

function maskSecret(value) {
  const v = String(value || '');
  return v ? '********' : '';
}

async function credentialsView() {
  const marketplaces = await desktopGrant.marketplaceCredentials();
  return {
    flipkart: {
      email: marketplaces.flipkart.email,
      password: maskSecret(marketplaces.flipkart.password),
      pricePhone: marketplaces.flipkart.pricePhone,
    },
    amazon: { email: marketplaces.amazon.email, password: maskSecret(marketplaces.amazon.password) },
    myntra: { email: marketplaces.myntra.email, password: maskSecret(marketplaces.myntra.password) },
  };
}

router.get('/marketplace-credentials', async (_req, res) => {
  try {
    return res.json({ ok: true, credentials: await credentialsView() });
  } catch (err) {
    return serverError(res, err, 'Marketplace credentials');
  }
});

/**
 * Password writes: undefined = skip, null = clear, '' = keep existing,
 * any other value is stored encrypted through secretBox (Protocol §1/§6).
 */
async function writeSecretSetting(key, value) {
  if (value === undefined) return;
  if (value === null) {
    await settings.setSetting(key, '');
  } else if (value !== '') {
    await settings.setSetting(key, encryptSecret(String(value)));
  }
}

router.put('/marketplace-credentials', async (req, res) => {
  const body = req.body || {};
  try {
    if (body.flipkart && typeof body.flipkart === 'object') {
      const fk = body.flipkart;
      if (fk.email === null) await settings.setSetting(settings.KEYS.email, '');
      else if (fk.email) await settings.setSetting(settings.KEYS.email, String(fk.email).trim());
      await writeSecretSetting(settings.KEYS.password, fk.password);
      settings.invalidateSettingsCache();
      if (fk.pricePhone) await settings.setPriceLoginPhone(String(fk.pricePhone), req.user.id);
    }
    if (body.amazon && typeof body.amazon === 'object') {
      if (body.amazon.email === null) await settings.setSetting('amazon_email', '');
      else if (body.amazon.email) await settings.setSetting('amazon_email', String(body.amazon.email).trim());
      await writeSecretSetting('amazon_password', body.amazon.password);
    }
    if (body.myntra && typeof body.myntra === 'object') {
      if (body.myntra.email === null) await settings.setSetting('myntra_email', '');
      else if (body.myntra.email) await settings.setSetting('myntra_email', String(body.myntra.email).trim());
      await writeSecretSetting('myntra_password', body.myntra.password);
    }
    return res.json({ ok: true, credentials: await credentialsView() });
  } catch (err) {
    if (err.status === 400) return sendError(res, 400, 'bad_request', err.message);
    return serverError(res, err, 'Marketplace credentials write');
  }
});

router.get('/sessions', async (_req, res) => {
  try {
    return res.json({ ok: true, sessions: await store.listSessionMeta() });
  } catch (err) {
    return serverError(res, err, 'Marketplace sessions');
  }
});

router.post('/sessions/:marketplace/cookies', async (req, res) => {
  const marketplace = String(req.params.marketplace || '').toLowerCase();
  if (!store.MARKETPLACES.includes(marketplace)) {
    return sendError(res, 400, 'bad_request', `Unknown marketplace: ${marketplace}`);
  }
  const body = req.body || {};
  const cookies = body.cookies;
  const shapeOk = Array.isArray(cookies) && cookies.length > 0
    && cookies.every((c) => c && typeof c === 'object' && typeof c.name === 'string' && c.name
      && typeof c.value === 'string');
  if (!shapeOk) {
    return sendError(res, 400, 'bad_request', 'cookies must be a non-empty array of {name, value}');
  }
  try {
    const row = await store.upsertSessionCookies({
      marketplace,
      accountKey: String(body.accountKey || 'default'),
      cookies,
      localStorage: body.localStorage && typeof body.localStorage === 'object' ? body.localStorage : {},
      userAgent: body.userAgent ? String(body.userAgent) : null,
      updatedByDevice: body.updatedByDevice ? String(body.updatedByDevice) : null,
    });
    return res.json({ ok: true, session: row });
  } catch (err) {
    return serverError(res, err, 'Marketplace session import');
  }
});

router.get('/execution-mode', async (_req, res) => {
  try {
    const resolved = await desktopSchedule.resolveExecutionMode();
    return res.json({ ok: true, mode: resolved.mode, envOverride: resolved.envOverride, setting: resolved.setting });
  } catch (err) {
    return serverError(res, err, 'Execution mode');
  }
});

router.put('/execution-mode', async (req, res) => {
  const mode = String(req.body?.mode || '').trim().toLowerCase();
  if (mode !== 'desktop' && mode !== 'vps') {
    return sendError(res, 400, 'bad_request', "mode must be 'desktop' or 'vps'");
  }
  try {
    await settings.setSetting('execution_mode', mode, req.user.id);
    const resolved = await desktopSchedule.resolveExecutionMode();
    return res.json({ ok: true, mode: resolved.mode, envOverride: resolved.envOverride, setting: mode });
  } catch (err) {
    return serverError(res, err, 'Execution mode write');
  }
});

router.get('/runs', async (req, res) => {
  try {
    return res.json({ ok: true, runs: await store.listScheduleRuns(req.query.limit) });
  } catch (err) {
    return serverError(res, err, 'Schedule runs');
  }
});

module.exports = router;
module.exports._decryptSecretValue = decryptSecretValue;
