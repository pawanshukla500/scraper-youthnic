'use strict';

/**
 * Server-side desktop schedule (Protocol §5): stored in app_settings as
 * `desktop_schedule` (JSON) + `desktop_schedule_version` (integer string),
 * edited from the web admin or by an admin desktop, pulled by desktops via
 * grant/heartbeat. Defaults seed from the existing ENABLE_*_CRON / *_CRON_EXPR
 * envs when the setting was never saved.
 */

const db = require('../db');
const settings = require('./settings');

const TASKS = ['offers', 'prices', 'recall', 'activeListings', 'amazon', 'myntra', 'reviews'];

const TASK_ENV = {
  offers: { enable: 'ENABLE_OFFER_CRON', expr: 'DAILY_CRON_EXPR', defExpr: '0 9 * * *', defOn: true },
  prices: { enable: 'ENABLE_PRICE_CRON', expr: 'PRICE_CRON_EXPR', defExpr: '0 11 * * *', defOn: true },
  recall: { enable: 'ENABLE_RECALL_CRON', expr: 'RECALL_CRON_EXPR', defExpr: '0 23 * * *', defOn: true },
  activeListings: { enable: 'ENABLE_ACTIVE_LISTINGS_CRON', expr: 'ACTIVE_LISTINGS_CRON_EXPR', defExpr: '0 6 * * *', defOn: true },
  amazon: { enable: 'ENABLE_AMAZON_CRON', expr: 'AMAZON_CRON_EXPR', defExpr: '0 6 * * *', defOn: false },
  myntra: { enable: 'ENABLE_MYNTRA_CRON', expr: 'MYNTRA_CRON_EXPR', defExpr: '0 1 * * *', defOn: true },
  reviews: { enable: 'ENABLE_REVIEWS_CRON', expr: 'REVIEWS_CRON_EXPR', defExpr: '0 8 * * *', defOn: false },
};

const FIELD_RANGES = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];

/** 5-field cron validation: lists, ranges and steps per field. */
function isValidCron(expr) {
  const fields = String(expr || '').trim().split(/\s+/);
  if (fields.length !== 5) return false;
  return fields.every((field, i) => {
    const [lo, hi] = FIELD_RANGES[i];
    return field.split(',').every((part) => {
      const m = part.match(/^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/);
      if (!m) return false;
      const [, a, b, step] = m;
      if (step !== undefined && Number(step) < 1) return false;
      if (a === '*') return b === undefined;
      const av = Number(a);
      if (av < lo || av > hi) return false;
      if (b !== undefined) {
        const bv = Number(b);
        if (bv < lo || bv > hi || bv < av) return false;
      }
      return true;
    });
  });
}

/**
 * Derive {time, days} from a simple daily/weekly expression when possible;
 * anything else is kept as an explicit `cron` the desktop evaluates.
 */
function exprToTask(enabled, expr) {
  const m = String(expr || '').trim().match(/^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+(\*|\d(?:-\d)?)$/);
  if (m) {
    const [, minute, hour, dow] = m;
    const days = dow === '*' ? [0, 1, 2, 3, 4, 5, 6] : dow.includes('-')
      ? rangeDays(Number(dow.split('-')[0]), Number(dow.split('-')[1]))
      : [Number(dow) % 7];
    return {
      enabled,
      time: `${hour.padStart(2, '0')}:${minute.padStart(2, '0')}`,
      days,
      cron: null,
    };
  }
  return { enabled, time: '09:00', days: [0, 1, 2, 3, 4, 5, 6], cron: String(expr || '').trim() || null };
}

function rangeDays(a, b) {
  const out = [];
  for (let d = a; d <= b; d += 1) out.push(d % 7);
  return out;
}

function defaultSchedule(env = process.env) {
  const tasks = {};
  for (const task of TASKS) {
    const spec = TASK_ENV[task];
    const enabled = env[spec.enable] != null
      ? String(env[spec.enable]).toLowerCase() === 'true'
      : spec.defOn;
    tasks[task] = exprToTask(enabled, env[spec.expr] || spec.defExpr);
  }
  return { enabled: true, timezone: env.DAILY_CRON_TZ || 'Asia/Kolkata', tasks };
}

function badRequest(message) {
  const err = new Error(message);
  err.status = 400;
  err.code = 'bad_request';
  return err;
}

/** Validate + normalize a schedule object. Throws err.status=400 on bad input. */
function validateSchedule(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw badRequest('schedule must be an object');
  }
  if (!input.tasks || typeof input.tasks !== 'object') {
    throw badRequest('schedule.tasks must be an object');
  }
  for (const key of Object.keys(input.tasks)) {
    if (!TASKS.includes(key)) throw badRequest(`unknown schedule task: ${key}`);
  }
  const tasks = {};
  for (const task of TASKS) {
    const raw = input.tasks[task] || {};
    const enabled = raw.enabled == null ? false : Boolean(raw.enabled);
    let time = raw.time == null ? '09:00' : String(raw.time);
    if (!/^\d{2}:\d{2}$/.test(time)) throw badRequest(`${task}.time must be HH:MM`);
    const [hh, mm] = time.split(':').map(Number);
    if (hh > 23 || mm > 59) throw badRequest(`${task}.time must be HH:MM`);
    let days = raw.days == null ? [0, 1, 2, 3, 4, 5, 6] : raw.days;
    if (!Array.isArray(days) || !days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)) {
      throw badRequest(`${task}.days must be an array of integers 0-6`);
    }
    days = [...new Set(days)].sort((a, b) => a - b);
    let cron = raw.cron == null ? null : String(raw.cron).trim() || null;
    if (cron && !isValidCron(cron)) throw badRequest(`${task}.cron is not a valid 5-field cron expression`);
    void time;
    time = `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
    tasks[task] = { enabled, time, days, cron };
  }
  return {
    enabled: input.enabled == null ? true : Boolean(input.enabled),
    timezone: String(input.timezone || 'Asia/Kolkata'),
    tasks,
  };
}

async function readStoredSchedule() {
  const [raw, versionRaw] = await Promise.all([
    settings.getSetting('desktop_schedule'),
    settings.getSetting('desktop_schedule_version'),
  ]);
  const version = Number.parseInt(String(versionRaw ?? ''), 10);
  let schedule = null;
  if (raw) {
    try {
      schedule = validateSchedule(JSON.parse(raw));
    } catch (_) {
      schedule = null;
    }
  }
  return { version: Number.isFinite(version) && version > 0 ? version : 0, schedule: schedule || defaultSchedule() };
}

async function getSchedule() {
  return readStoredSchedule();
}

/**
 * Optimistic-locking write. When baseVersion is provided and no longer
 * matches, returns {conflict:true, version, schedule} without writing.
 */
async function setSchedule({ baseVersion, schedule }, userId = null) {
  const normalized = validateSchedule(schedule);
  return db.withTransaction(async (client) => {
    const { rows } = await client.query(
      `SELECT value FROM app_settings WHERE key = 'desktop_schedule_version' FOR UPDATE`
    );
    const parsed = Number.parseInt(String(rows[0]?.value ?? ''), 10);
    const current = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
    if (baseVersion != null && Number(baseVersion) !== current) {
      const stored = await client.query(`SELECT value FROM app_settings WHERE key = 'desktop_schedule'`);
      let currentSchedule = defaultSchedule();
      if (stored.rows[0]?.value) {
        try { currentSchedule = validateSchedule(JSON.parse(stored.rows[0].value)); } catch (_) {}
      }
      return { conflict: true, version: current, schedule: currentSchedule };
    }
    const next = current + 1;
    for (const [key, value] of [
      ['desktop_schedule', JSON.stringify(normalized)],
      ['desktop_schedule_version', String(next)],
    ]) {
      await client.query(
        `INSERT INTO app_settings (key, value, updated_at, updated_by)
         VALUES ($1, $2, now(), $3)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = EXCLUDED.updated_by`,
        [key, value, userId]
      );
    }
    settings.invalidateSettingsCache();
    return { conflict: false, version: next, schedule: normalized };
  });
}

/** EXECUTION_MODE env wins over the setting; default is desktop (Protocol §5). */
function resolveEnvExecutionMode(env = process.env) {
  const mode = String(env.EXECUTION_MODE || '').trim().toLowerCase();
  return mode === 'vps' || mode === 'desktop' ? mode : null;
}

async function resolveExecutionMode() {
  const envMode = resolveEnvExecutionMode();
  if (envMode) return { mode: envMode, envOverride: true, setting: null };
  const setting = await settings.getSetting('execution_mode');
  const normalized = String(setting || '').trim().toLowerCase();
  return { mode: normalized === 'vps' ? 'vps' : 'desktop', envOverride: false, setting: setting || null };
}

module.exports = {
  TASKS,
  isValidCron,
  defaultSchedule,
  validateSchedule,
  getSchedule,
  setSchedule,
  resolveEnvExecutionMode,
  resolveExecutionMode,
};
