'use strict';

/**
 * Desktop background scheduler.
 *
 * Each scraping task (offers, prices, recall, activeListings, amazon,
 * myntra, reviews) has its own persistent schedule: enabled flag, daily
 * time (HH:MM), and active weekdays. Schedules live in worker-config.json,
 * are restored on start, survive dashboard disconnects, and launch the real
 * desktop workers - never frontend timers.
 *
 * Timezone: schedule times are interpreted in the configured IANA timezone
 * (default Asia/Kolkata). Status responses include the resolved offset so
 * the UI can display scheduled vs actual times consistently.
 */

const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');
const offerWorker = require('../scraper/offer-worker');
const priceWorker = require('../scraper/price-worker');
const recallWorker = require('../scraper/recall-worker');
const activeListingsWorker = require('../scraper/active-listings-worker');
const amazonWorker = require('../scraper/amazon-worker');
const myntraWorker = require('../scraper/myntra-worker');
const reviewsWorker = require('../scraper/reviews-worker');
const cronExpr = require('./cron-expr');
const { formatErrorMessage } = require('../utils/format-error');
const { resolveConfigPath, migrateLegacyConfig } = require('../utils/data-dir');

// WORKER_CONFIG_PATH lets tests (and unusual installs) keep the schedule out of the default file.
const configPath = resolveConfigPath();
migrateLegacyConfig(configPath);

const TASK_NAMES = ['offers', 'prices', 'recall', 'activeListings', 'amazon', 'myntra', 'reviews'];

const DEFAULT_TIMES = {
  offers: '09:00',
  prices: '11:00',
  recall: '23:00',
  activeListings: '06:00',
  amazon: '06:00',
  myntra: '01:00',
  reviews: '08:00',
};

function defaultTaskState(name, enabled) {
  return {
    enabled,
    time: DEFAULT_TIMES[name],
    days: [0, 1, 2, 3, 4, 5, 6],
    cron: null,
    lastRunDate: null,
    lastRunSlot: null,
    lastResult: null,
    lastDurationMs: null,
  };
}

function loadFileRootConfig() {
  try {
    if (fs.existsSync(configPath)) {
      return JSON.parse(fs.readFileSync(configPath, 'utf8')) || {};
    }
  } catch (_) {}
  return {};
}

function loadRawConfig() {
  return loadFileRootConfig().scheduler || {};
}

/** Merge stored config with defaults; keeps legacy offerTime/priceTime working. */
function normalizeConfig(raw) {
  const src = raw || {};
  const stored = (src.tasks && typeof src.tasks === 'object' ? src.tasks : {});
  const tasks = {};
  for (const name of TASK_NAMES) {
    const t = (stored[name] && typeof stored[name] === 'object' ? stored[name] : {});
    const legacyTime =
      name === 'offers' ? src.offerTime : name === 'prices' ? src.priceTime : undefined;
    tasks[name] = {
      enabled:
        typeof t.enabled === 'boolean'
          ? t.enabled
          : name === 'offers' || name === 'prices'
            ? src.enabled !== false
            : false,
      time: typeof t.time === 'string' && /^\d{2}:\d{2}$/.test(t.time) ? t.time : legacyTime || DEFAULT_TIMES[name],
      days: Array.isArray(t.days) && t.days.length ? t.days.filter((d) => d >= 0 && d <= 6) : [0, 1, 2, 3, 4, 5, 6],
      cron: typeof t.cron === 'string' && cronExpr.isValidCron(t.cron) ? t.cron.trim() : null,
      lastRunDate: typeof t.lastRunDate === 'string' ? t.lastRunDate : null,
      lastRunSlot: typeof t.lastRunSlot === 'string' ? t.lastRunSlot : null,
      lastResult: typeof t.lastResult === 'string' ? t.lastResult : null,
      lastDurationMs: typeof t.lastDurationMs === 'number' ? t.lastDurationMs : null,
    };
  }
  return {
    enabled: src.enabled !== false,
    timezone: typeof src.timezone === 'string' && src.timezone ? src.timezone : 'Asia/Kolkata',
    intervalHours: Number(src.intervalHours) || 0,
    autoResume: src.autoResume !== false,
    tasks,
  };
}

function tzParts(date, timeZone) {
  try {
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
      hour12: false,
    });
    const parts = Object.fromEntries(fmt.formatToParts(date).map((p) => [p.type, p.value]));
    const weekday = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }[parts.weekday];
    return {
      dateStr: `${parts.year}-${parts.month}-${parts.day}`,
      timeStr: `${parts.hour === '24' ? '00' : parts.hour}:${parts.minute}`,
      weekday: weekday == null ? date.getDay() : weekday,
    };
  } catch (_) {
    const pad = (n) => String(n).padStart(2, '0');
    return {
      dateStr: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
      timeStr: `${pad(date.getHours())}:${pad(date.getMinutes())}`,
      weekday: date.getDay(),
    };
  }
}

function tzOffsetLabel(timeZone) {
  try {
    const fmt = new Intl.DateTimeFormat('en', { timeZone, timeZoneName: 'shortOffset' });
    const part = fmt.formatToParts(new Date()).find((p) => p.type === 'timeZoneName');
    return part ? `${timeZone} (${part.value})` : timeZone;
  } catch (_) {
    return timeZone;
  }
}

/** Identifies one occurrence of a cron task ("YYYY-MM-DD HH:MM" in the schedule timezone). */
function occurrenceKey(dateStr, timeStr) {
  return `${dateStr} ${timeStr}`;
}

/**
 * Pure due-task computation (exported for tests): which enabled tasks fire in the current minute and
 * have not run for this occurrence yet. A task with a cron expression may fire several times a day
 * (each minute it matches is its own occurrence); a plain time+days task runs once per day.
 */
function computeDueTasks(config, now = new Date()) {
  if (!config || config.enabled === false) return [];
  const { dateStr, timeStr, weekday } = tzParts(now, config.timezone);
  return TASK_NAMES.filter((name) => {
    const t = config.tasks[name];
    if (!t || !t.enabled) return false;
    // An explicit cron expression wins over time+days (Protocol §5); invalid expressions never fire.
    if (t.cron) {
      if (!cronExpr.isValidCron(t.cron)) return false;
      if (!cronExpr.matches(t.cron, now, config.timezone)) return false;
      return t.lastRunSlot !== occurrenceKey(dateStr, timeStr);
    }
    if (t.lastRunDate === dateStr) return false;
    if (!t.days.includes(weekday)) return false;
    if (t.time !== timeStr) return false;
    return true;
  });
}

function taskExpression(task) {
  return task.cron && cronExpr.isValidCron(task.cron) ? task.cron : cronExpr.simpleToCron(task.time, task.days);
}

/** Next scheduled instant in the schedule timezone, skipping an occurrence that already ran. */
function nextRunFor(task, config, now = new Date()) {
  if (!task.enabled) return null;
  const expr = taskExpression(task);
  let cursor = now;
  for (let i = 0; i < 400; i += 1) {
    const next = cronExpr.nextRun(expr, cursor, config.timezone);
    if (!next) return null;
    const { dateStr, timeStr } = tzParts(next, config.timezone);
    const alreadyRan = task.cron ? task.lastRunSlot === occurrenceKey(dateStr, timeStr) : task.lastRunDate === dateStr;
    if (!alreadyRan) return next;
    cursor = next;
  }
  return null;
}

const DEFER_MAX_MS = 4 * 60 * 60 * 1000;

const WORKERS = {
  offers: () => offerWorker,
  prices: () => priceWorker,
  recall: () => recallWorker,
  activeListings: () => activeListingsWorker,
  amazon: () => amazonWorker,
  myntra: () => myntraWorker,
  reviews: () => reviewsWorker,
};

function getPriceTuningFromConfig() {
  const root = loadFileRootConfig();
  const scraping = root.scraping && typeof root.scraping === 'object' ? root.scraping : {};
  const workers = Math.max(1, Math.min(8, Number(root.priceWorkers || scraping.priceWorkers) || 3));
  const batchSize = Math.max(10, Math.min(200, Number(root.priceBatchSize || scraping.priceBatchSize) || 60));
  return { workers, batchSize };
}

function defaultRunArgs(name) {
  switch (name) {
    case 'offers':
      return { skipToday: true };
    case 'prices': {
      const tuning = getPriceTuningFromConfig();
      return { forceAll: false, workers: tuning.workers, batchSize: tuning.batchSize };
    }
    case 'amazon':
      return { asins: [], options: {} };
    case 'myntra':
      return {};
    case 'reviews':
      return {};
    default:
      return { triggeredBy: 'desktop-scheduler' };
  }
}

function anyWorkerRunning() {
  return Object.values(WORKERS).some((get) => {
    try {
      return get().isRunning;
    } catch (_) {
      return false;
    }
  });
}

class CronManager extends EventEmitter {
  constructor() {
    super();
    this.config = normalizeConfig(loadRawConfig());
    this.timer = null;
    this.isPipelineRunning = false;
    this._readinessGate = null;
    this._blockedByReadiness = false;
    this._waitingNoticeLogged = false;
    /** Runs that came due while another scraper was active: name -> { dateStr, slot, since, trigger } */
    this.deferred = new Map();
  }

  setReadinessGate(fn) {
    this._readinessGate = typeof fn === 'function' ? fn : null;
  }

  notifyReady() {
    this._waitingNoticeLogged = false;
    if (this.timer && this._blockedByReadiness) {
      this.recoverMissedRuns();
      this.checkSchedule().catch(() => {});
    }
  }

  log(level, message) {
    const entry = { level, message, timestamp: new Date().toISOString() };
    this.emit('log', entry);
    console.log(`[SCHEDULER] [${level.toUpperCase()}] ${message}`);
  }

  persist() {
    try {
      const full = fs.existsSync(configPath)
        ? JSON.parse(fs.readFileSync(configPath, 'utf8'))
        : { version: '1.0.0', port: 48291 };
      full.scheduler = {
        ...(full.scheduler && typeof full.scheduler === 'object' ? full.scheduler : {}),
        enabled: this.config.enabled,
        timezone: this.config.timezone,
        intervalHours: this.config.intervalHours,
        autoResume: this.config.autoResume,
        offerTime: this.config.tasks.offers.time,
        priceTime: this.config.tasks.prices.time,
        tasks: this.config.tasks,
      };
      fs.writeFileSync(configPath, JSON.stringify(full, null, 2), 'utf8');
    } catch (err) {
      this.log('warn', `Could not persist scheduler config: ${formatErrorMessage(err)}`);
    }
  }

  start() {
    this.stop();
    this._blockedByReadiness = false;
    this._waitingNoticeLogged = false;
    const enabled = TASK_NAMES.filter((n) => this.config.tasks[n].enabled).join(', ') || 'none';
    this.log('info', `Scheduler started (${this.config.timezone}). Enabled tasks: ${enabled}.`);
    this.recoverMissedRuns();
    // Check every 30 seconds
    this.timer = setInterval(() => this.checkSchedule().catch(() => {}), 30000);
    this.checkSchedule().catch(() => {});
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      this.log('info', 'Scheduler stopped.');
    }
  }

  /**
   * Catch-up after the PC was off / the app was closed: a time-based task whose time already passed today, or
   * a cron task whose latest occurrence was in the last three hours, runs once. They are queued and started
   * one at a time by checkSchedule, so nothing starts while another scraper is busy.
   */
  recoverMissedRuns(now = new Date()) {
    if (this._readinessGate && !this._readinessGate()) {
      if (this.config.enabled) {
        this._blockedByReadiness = true;
        if (!this._waitingNoticeLogged) {
          this._waitingNoticeLogged = true;
          this.log('info', 'Waiting for web console sign-in or database connection before running catch-up schedules.');
        }
      }
      return;
    }
    this._blockedByReadiness = false;
    if (!this.config.enabled) return;
    const { dateStr, timeStr, weekday } = tzParts(now, this.config.timezone);
    for (const name of TASK_NAMES) {
      const t = this.config.tasks[name];
      if (!t.enabled) continue;
      if (t.cron && cronExpr.isValidCron(t.cron)) {
        const occ = cronExpr.lastRun(t.cron, now, this.config.timezone, 180);
        if (!occ) continue;
        const p = tzParts(occ, this.config.timezone);
        const key = occurrenceKey(p.dateStr, p.timeStr);
        if (t.lastRunSlot === key) continue;
        t.lastRunSlot = key;
        this.deferred.set(name, { dateStr: p.dateStr, slot: p.timeStr, since: Date.now(), trigger: 'scheduler-catchup' });
        this.log('info', `Missed schedule detected for ${name} (${t.cron} ${this.config.timezone}) - queueing catch-up run.`);
        continue;
      }
      if (!t.days.includes(weekday) || t.lastRunDate === dateStr) continue;
      if (t.time < timeStr) {
        t.lastRunDate = dateStr;
        this.deferred.set(name, { dateStr, slot: '', since: Date.now(), trigger: 'scheduler-catchup' });
        this.log('info', `Missed schedule detected for ${name} (${t.time} ${this.config.timezone}) - queueing catch-up run.`);
      }
    }
    this.persist();
  }

  updateConfig(newSchedulerConfig) {
    const incoming = newSchedulerConfig || {};
    if (typeof incoming.enabled === 'boolean') this.config.enabled = incoming.enabled;
    if (typeof incoming.timezone === 'string' && incoming.timezone) this.config.timezone = incoming.timezone;
    if (incoming.intervalHours != null) this.config.intervalHours = Number(incoming.intervalHours) || 0;
    if (typeof incoming.autoResume === 'boolean') this.config.autoResume = incoming.autoResume;
    // Legacy flat fields (reset lastRunDate when time changes so updated schedules run today)
    if (incoming.offerTime && incoming.offerTime !== this.config.tasks.offers.time) {
      this.config.tasks.offers.lastRunDate = null;
      this.config.tasks.offers.time = incoming.offerTime;
    } else if (incoming.offerTime) {
      this.config.tasks.offers.time = incoming.offerTime;
    }
    if (incoming.priceTime && incoming.priceTime !== this.config.tasks.prices.time) {
      this.config.tasks.prices.lastRunDate = null;
      this.config.tasks.prices.time = incoming.priceTime;
    } else if (incoming.priceTime) {
      this.config.tasks.prices.time = incoming.priceTime;
    }
    if (incoming.tasks && typeof incoming.tasks === 'object') {
      for (const name of TASK_NAMES) {
        const t = incoming.tasks[name];
        if (!t || typeof t !== 'object') continue;
        const cur = this.config.tasks[name];
        if (typeof t.enabled === 'boolean') cur.enabled = t.enabled;
        if (typeof t.time === 'string' && /^\d{2}:\d{2}$/.test(t.time)) {
          if (t.time !== cur.time) cur.lastRunDate = null; // reschedule
          cur.time = t.time;
        }
        if (Array.isArray(t.days) && t.days.length) cur.days = t.days.filter((d) => d >= 0 && d <= 6);
        if ('cron' in t) {
          const before = cur.cron;
          if (t.cron == null) cur.cron = null;
          else if (typeof t.cron === 'string' && cronExpr.isValidCron(t.cron)) cur.cron = t.cron.trim();
          else this.log('warn', `Ignoring invalid cron for ${name}: ${t.cron}`);
          if (cur.cron !== before) cur.lastRunSlot = null;
        }
      }
    }
    this.persist();
    this.log('info', `Scheduler config updated. Enabled tasks: ${this.enabledTaskNames().join(', ') || 'none'}.`);
    this.emit('config_updated', this.getStatus());
    // UI edits are pushed to the server when an agent connection is wired.
    this.pushScheduleToServer().catch(() => {});
  }

  /** Serializable schedule in the server's §5 shape (no local run state). */
  publicSchedule() {
    const tasks = {};
    for (const name of TASK_NAMES) {
      const t = this.config.tasks[name];
      tasks[name] = { enabled: t.enabled, time: t.time, days: [...t.days], cron: t.cron || null };
    }
    return { enabled: this.config.enabled, timezone: this.config.timezone, tasks };
  }

  setRemoteSchedulePusher(fn) {
    this._remotePusher = typeof fn === 'function' ? fn : null;
  }

  async pushScheduleToServer() {
    if (!this._remotePusher) return false;
    try {
      const res = await this._remotePusher({
        baseVersion: this.remoteScheduleVersion ?? null,
        schedule: this.publicSchedule(),
      });
      if (res && typeof res.version === 'number') this.remoteScheduleVersion = res.version;
      return true;
    } catch (err) {
      this.log('warn', `Schedule push to server failed: ${formatErrorMessage(err)}`);
      return false;
    }
  }

  /** Apply the server-pulled schedule (grant/heartbeat). Invalid crons are ignored with a warning. */
  applyRemoteSchedule(remote) {
    if (!remote || typeof remote !== 'object') return { applied: false, version: null };
    const version = Number(remote.version) || 0;
    if (typeof remote.enabled === 'boolean') this.config.enabled = remote.enabled;
    if (typeof remote.timezone === 'string' && remote.timezone) this.config.timezone = remote.timezone;
    const tasks = remote.tasks && typeof remote.tasks === 'object' ? remote.tasks : {};
    for (const name of TASK_NAMES) {
      const t = tasks[name];
      if (!t || typeof t !== 'object') continue;
      const cur = this.config.tasks[name];
      if (typeof t.enabled === 'boolean') cur.enabled = t.enabled;
      if (typeof t.time === 'string' && /^\d{2}:\d{2}$/.test(t.time)) {
        if (t.time !== cur.time) cur.lastRunDate = null;
        cur.time = t.time;
      }
      if (Array.isArray(t.days) && t.days.length) cur.days = t.days.filter((d) => d >= 0 && d <= 6);
      const cronBefore = cur.cron;
      if (t.cron == null) cur.cron = null;
      else if (typeof t.cron === 'string' && cronExpr.isValidCron(t.cron)) cur.cron = t.cron.trim();
      else this.log('warn', `Ignoring invalid remote cron for ${name}: ${t.cron}`);
      if (cur.cron !== cronBefore) cur.lastRunSlot = null;
    }
    this.remoteScheduleVersion = version;
    this.persist();
    this.log('info', `Remote schedule applied (version ${version}). Enabled tasks: ${this.enabledTaskNames().join(', ') || 'none'}.`);
    this.emit('config_updated', this.getStatus());
    return { applied: true, version };
  }

  /**
   * Distributed run-once claim hooks (Protocol §5). The claimer is wired by
   * server.js to desktop_schedule_runs; manual runs bypass it.
   */
  setScheduleRunClaimer(claimer, deviceId) {
    this._runClaimer = claimer || null;
    if (deviceId) this._claimDeviceId = deviceId;
  }

  async claimRunToday(name, dateStr, slot = '') {
    const day = dateStr || tzParts(new Date(), this.config.timezone).dateStr;
    if (!this._runClaimer || typeof this._runClaimer.claim !== 'function') {
      return { claimed: true, dateStr: day };
    }
    try {
      const claimed = await this._runClaimer.claim(name, day, this._claimDeviceId || 'desktop', slot);
      return { claimed: Boolean(claimed), dateStr: day };
    } catch (err) {
      this.log('warn', `Schedule run claim check failed for ${name}: ${formatErrorMessage(err)} — running locally.`);
      return { claimed: true, dateStr: day };
    }
  }

  async finishClaimedRun(name, dateStr, status, error, slot = '') {
    if (!this._runClaimer || typeof this._runClaimer.finish !== 'function') return;
    try {
      await this._runClaimer.finish(name, dateStr, status, error || null, slot);
    } catch (err) {
      this.log('warn', `Schedule run finish report failed for ${name}: ${formatErrorMessage(err)}`);
    }
  }

  /** Give a claim back (the run could not start because another scraper was active). */
  async releaseClaim(name, dateStr, slot = '') {
    if (!this._runClaimer || typeof this._runClaimer.release !== 'function') return;
    try {
      await this._runClaimer.release(name, dateStr, slot);
    } catch (err) {
      this.log('warn', `Schedule run release failed for ${name}: ${formatErrorMessage(err)}`);
    }
  }

  enabledTaskNames() {
    if (!this.config.enabled) return [];
    return TASK_NAMES.filter((n) => this.config.tasks[n].enabled);
  }

  getNextRunTimes() {
    const now = new Date();
    const out = {};
    const formatDiff = (target) => {
      if (!target) return 'paused';
      const diffMs = target.getTime() - Date.now();
      if (diffMs <= 0) return 'Due now';
      const hours = Math.floor(diffMs / (1000 * 60 * 60));
      const mins = Math.floor((diffMs % (1000 * 60 * 60)) / (1000 * 60));
      if (hours >= 24) return `${Math.floor(hours / 24)}d ${hours % 24}h`;
      return `${hours}h ${mins}m`;
    };
    for (const name of TASK_NAMES) {
      const next = this.config.enabled ? nextRunFor(this.config.tasks[name], this.config, now) : null;
      const key = name[0].toUpperCase() + name.slice(1);
      out[`next${key}Run`] = next ? next.toISOString() : null;
      out[`next${key}In`] = formatDiff(next);
    }
    // Legacy aliases for the existing desktop UI
    out.nextOfferRun = out.nextOffersRun;
    out.nextOfferIn = out.nextOffersIn;
    out.nextPriceRun = out.nextPricesRun;
    out.nextPriceIn = out.nextPricesIn;
    return out;
  }

  getStatus() {
    const times = this.getNextRunTimes();
    const tasks = {};
    for (const name of TASK_NAMES) {
      const t = this.config.tasks[name];
      const key = name[0].toUpperCase() + name.slice(1);
      tasks[name] = { ...t, nextRun: times[`next${key}Run`], nextIn: times[`next${key}In`] };
    }
    return {
      enabled: Boolean(this.config.enabled),
      timezone: this.config.timezone,
      timezoneLabel: tzOffsetLabel(this.config.timezone),
      offerTime: this.config.tasks.offers.time,
      priceTime: this.config.tasks.prices.time,
      intervalHours: this.config.intervalHours || 0,
      autoResume: Boolean(this.config.autoResume),
      ...times,
      tasks,
      lastOfferRunDate: this.config.tasks.offers.lastRunDate,
      lastPriceRunDate: this.config.tasks.prices.lastRunDate,
      isPipelineRunning: this.isPipelineRunning,
      anyWorkerRunning: anyWorkerRunning(),
      remoteScheduleVersion: this.remoteScheduleVersion ?? null,
      deferred: Array.from(this.deferred.keys()),
    };
  }

  async launchTask(name, triggeredBy = 'desktop-scheduler') {
    const worker = WORKERS[name]();
    if (!worker) throw new Error(`Unknown scheduled task: ${name}`);
    if (worker.isRunning) {
      this.log('warn', `Scheduled ${name} run skipped - already running.`);
      return { status: 'skipped', reason: 'already-running' };
    }
    if (anyWorkerRunning()) {
      this.log('warn', `Scheduled ${name} run deferred - another worker is active.`);
      return { status: 'deferred', reason: 'worker-busy' };
    }
    const startedAt = Date.now();
    this.log('info', `Scheduled trigger: starting ${name} scraper...`);
    // Workers report fatal failures by emitting 'error' and still resolving run(), so capture it here.
    let workerError = null;
    const onWorkerError = (err) => { workerError = err; };
    worker.on('error', onWorkerError);
    try {
      const args = { ...defaultRunArgs(name), triggeredBy };
      if (name !== 'offers' && name !== 'prices') args.triggeredBy = triggeredBy;
      const runOutcome = await worker.run(args);
      if (workerError) throw workerError;
      const durationMs = Date.now() - startedAt;
      if (runOutcome && (runOutcome.aborted || runOutcome.status === 'cancelled')) {
        this.config.tasks[name].lastResult = 'cancelled';
        this.config.tasks[name].lastDurationMs = durationMs;
        this.log('warn', `Scheduled ${name} scrape cancelled after ${Math.round(durationMs / 1000)}s.`);
        this.persist();
        return { status: 'cancelled', durationMs };
      }
      this.config.tasks[name].lastResult = 'success';
      this.config.tasks[name].lastDurationMs = durationMs;
      this.log('info', `Scheduled ${name} scrape finished in ${Math.round(durationMs / 1000)}s.`);
      this.persist();
      this.emit('task_complete', { task: name, durationMs });
      return { status: 'success', durationMs };
    } catch (err) {
      const durationMs = Date.now() - startedAt;
      const errMsg = formatErrorMessage(err);
      this.config.tasks[name].lastResult = `failed: ${errMsg}`;
      this.config.tasks[name].lastDurationMs = durationMs;
      this.log('error', `Scheduled ${name} scrape failed: ${errMsg}`);
      this.persist();
      this.emit('task_error', { task: name, message: errMsg });
      throw err;
    } finally {
      worker.removeListener('error', onWorkerError);
    }
  }

  isBusy() {
    return this.isPipelineRunning || anyWorkerRunning();
  }

  /**
   * Claim the run for this occurrence (distributed run-once) and start it. A run that cannot start because
   * another scraper is active goes back to the deferred queue instead of being counted as done.
   */
  async runScheduled(name, { dateStr, slot = '', trigger = 'desktop-scheduler' }) {
    const claim = await this.claimRunToday(name, dateStr, slot);
    if (!claim.claimed) {
      this.config.tasks[name].lastResult = 'skipped: claimed by another desktop';
      this.log('info', `Scheduled ${name} already claimed by another desktop — skipping.`);
      this.persist();
      return { status: 'skipped', reason: 'claimed-elsewhere' };
    }
    let outcome;
    try {
      outcome = await this.launchTask(name, trigger);
    } catch (err) {
      const errMsg = formatErrorMessage(err);
      await this.finishClaimedRun(name, dateStr, 'failed', errMsg, slot);
      return { status: 'failed', error: errMsg };
    }
    if (outcome && (outcome.status === 'deferred' || (outcome.status === 'skipped' && outcome.reason === 'already-running'))) {
      await this.releaseClaim(name, dateStr, slot);
      this.deferred.set(name, { dateStr, slot, since: Date.now(), trigger });
      return outcome;
    }
    const finalStatus = outcome && outcome.status === 'cancelled' ? 'cancelled' : 'success';
    await this.finishClaimedRun(name, dateStr, finalStatus, null, slot);
    return outcome;
  }

  async checkSchedule(now = new Date()) {
    if (!this.config.enabled) return;
    if (this._readinessGate && !this._readinessGate()) return;
    if (this._blockedByReadiness) {
      this.recoverMissedRuns(now);
    }

    // 1. A run that came due while another scraper was busy starts as soon as the machine is free.
    if (!this.isBusy() && this.deferred.size) {
      const [name, entry] = this.deferred.entries().next().value;
      this.deferred.delete(name);
      const t = this.config.tasks[name];
      if (!t || !t.enabled) return;
      if (Date.now() - entry.since > DEFER_MAX_MS) {
        this.log('warn', `Scheduled ${name} was dropped after waiting ${Math.round(DEFER_MAX_MS / 3600000)}h for the machine to be free.`);
        this.config.tasks[name].lastResult = 'skipped: machine stayed busy';
        this.persist();
      } else {
        await this.runScheduled(name, entry);
        return;
      }
    }

    // 2. Tasks due this minute.
    const due = computeDueTasks(this.config, now);
    if (!due.length) return;
    const { dateStr, timeStr } = tzParts(now, this.config.timezone);
    for (const name of due) {
      const t = this.config.tasks[name];
      // Consume this occurrence first so a slow start or the next 30 s tick cannot fire it twice.
      t.lastRunDate = dateStr;
      if (t.cron) t.lastRunSlot = occurrenceKey(dateStr, timeStr);
      this.persist();
      const entry = { dateStr, slot: t.cron ? timeStr : '', since: Date.now(), trigger: 'desktop-scheduler' };
      if (this.isBusy()) {
        this.deferred.set(name, entry);
        this.log('info', `Scheduled ${name} is due but another scraper is active — it will start when the machine is free.`);
        continue;
      }
      await this.runScheduled(name, entry);
      break; // one launch per tick; remaining due tasks follow on later ticks
    }
  }

  isValidTask(name) {
    return Boolean(WORKERS[name]);
  }

  async runTaskManually(name, triggeredBy = 'desktop-manual') {
    if (!WORKERS[name]) throw new Error(`Unknown task: ${name}`);
    if (this.isPipelineRunning || anyWorkerRunning() || WORKERS[name]().isRunning) {
      throw new Error('A scrape task is already active.');
    }
    const { dateStr } = tzParts(new Date(), this.config.timezone);
    this.config.tasks[name].lastRunDate = dateStr;
    this.persist();
    return this.launchTask(name, triggeredBy);
  }

  async runFullPipelineManually() {
    if (this.isPipelineRunning || anyWorkerRunning()) {
      throw new Error('A scrape task is already active.');
    }

    this.isPipelineRunning = true;
    this.log('info', '=== Starting Full Pipeline: Offers Scrape -> Price Scrape ===');

    try {
      // Step 1: Offer Scraper
      this.log('info', 'Stage 1/2: Running Flipkart Offer Scraper...');
      await offerWorker.run({ skipToday: false });

      // Step 2: Price Scraper
      const tuning = getPriceTuningFromConfig();
      this.log('info', `Stage 2/2: Running Flipkart Price Scraper (${tuning.workers} workers, batch ${tuning.batchSize})...`);
      await priceWorker.run({ forceAll: false, workers: tuning.workers, batchSize: tuning.batchSize });

      this.log('info', '=== Full Pipeline Completed Successfully! ===');
    } catch (err) {
      this.log('error', `Full Pipeline failed: ${formatErrorMessage(err)}`);
      throw err;
    } finally {
      this.isPipelineRunning = false;
    }
  }
}

module.exports = new CronManager();
module.exports.computeDueTasks = computeDueTasks;
module.exports.normalizeConfig = normalizeConfig;
module.exports.nextRunFor = nextRunFor;
module.exports.CronManager = CronManager;
