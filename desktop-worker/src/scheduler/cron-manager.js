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

const configPath = path.resolve(__dirname, '..', '..', 'worker-config.json');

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
    lastResult: null,
    lastDurationMs: null,
  };
}

function loadRawConfig() {
  try {
    if (fs.existsSync(configPath)) {
      return JSON.parse(fs.readFileSync(configPath, 'utf8')).scheduler || {};
    }
  } catch (_) {}
  return {};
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

/**
 * Pure due-task computation (exported for tests): which enabled tasks match
 * the current minute, weekday, and have not run yet today.
 */
function computeDueTasks(config, now = new Date()) {
  if (!config || config.enabled === false) return [];
  const { dateStr, timeStr, weekday } = tzParts(now, config.timezone);
  return TASK_NAMES.filter((name) => {
    const t = config.tasks[name];
    if (!t || !t.enabled) return false;
    if (t.lastRunDate === dateStr) return false;
    // An explicit cron expression wins over time+days (Protocol §5);
    // invalid expressions never fire.
    if (t.cron) {
      if (!cronExpr.isValidCron(t.cron)) return false;
      return cronExpr.matches(t.cron, now, config.timezone);
    }
    if (!t.days.includes(weekday)) return false;
    if (t.time !== timeStr) return false;
    return true;
  });
}

function nextRunFor(task, config, now = new Date()) {
  if (!task.enabled) return null;
  const [h, m] = task.time.split(':').map(Number);
  for (let ahead = 0; ahead < 8; ahead += 1) {
    const probe = new Date(now.getTime() + ahead * 24 * 60 * 60 * 1000);
    const parts = tzParts(probe, config.timezone);
    if (!task.days.includes(parts.weekday)) continue;
    // Reconstruct the scheduled instant in a tz-naive but stable way: find
    // the next wall-clock occurrence by stepping minutes forward.
    const candidate = new Date(now.getTime() + ahead * 24 * 60 * 60 * 1000);
    candidate.setHours(h, m, 0, 0);
    if (ahead === 0 && candidate <= now) continue;
    if (ahead === 0 && task.lastRunDate === parts.dateStr) continue;
    return candidate;
  }
  return null;
}

const WORKERS = {
  offers: () => offerWorker,
  prices: () => priceWorker,
  recall: () => recallWorker,
  activeListings: () => activeListingsWorker,
  amazon: () => amazonWorker,
  myntra: () => myntraWorker,
  reviews: () => reviewsWorker,
};

function defaultRunArgs(name) {
  switch (name) {
    case 'offers':
      return { skipToday: true };
    case 'prices':
      return { forceAll: false, workers: 3, batchSize: 60 };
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
      this.log('warn', `Could not persist scheduler config: ${err.message}`);
    }
  }

  start() {
    this.stop();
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

  /** Catch-up: tasks whose time already passed today run once at startup. */
  recoverMissedRuns() {
    if (!this.config.enabled) return;
    const now = new Date();
    const { dateStr, timeStr, weekday } = tzParts(now, this.config.timezone);
    for (const name of TASK_NAMES) {
      const t = this.config.tasks[name];
      if (!t.enabled || !t.days.includes(weekday) || t.lastRunDate === dateStr) continue;
      if (t.time < timeStr) {
        this.log('info', `Missed schedule detected for ${name} (${t.time} ${this.config.timezone}) - queueing catch-up run.`);
        t.lastRunDate = dateStr;
        this.persist();
        this.claimRunToday(name)
          .then(async (claim) => {
            if (!claim.claimed) {
              this.config.tasks[name].lastResult = 'skipped: claimed by another desktop';
              this.persist();
              return;
            }
            try {
              await this.launchTask(name, 'scheduler-catchup');
              await this.finishClaimedRun(name, claim.dateStr, 'success', null);
            } catch (err) {
              await this.finishClaimedRun(name, claim.dateStr, 'failed', err.message);
            }
          })
          .catch(() => {});
        break; // one at a time; the tick picks up the rest
      }
    }
  }

  updateConfig(newSchedulerConfig) {
    const incoming = newSchedulerConfig || {};
    if (typeof incoming.enabled === 'boolean') this.config.enabled = incoming.enabled;
    if (typeof incoming.timezone === 'string' && incoming.timezone) this.config.timezone = incoming.timezone;
    if (incoming.intervalHours != null) this.config.intervalHours = Number(incoming.intervalHours) || 0;
    if (typeof incoming.autoResume === 'boolean') this.config.autoResume = incoming.autoResume;
    // Legacy flat fields
    if (incoming.offerTime) this.config.tasks.offers.time = incoming.offerTime;
    if (incoming.priceTime) this.config.tasks.prices.time = incoming.priceTime;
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
          if (t.cron == null) cur.cron = null;
          else if (typeof t.cron === 'string' && cronExpr.isValidCron(t.cron)) cur.cron = t.cron.trim();
          else this.log('warn', `Ignoring invalid cron for ${name}: ${t.cron}`);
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
      this.log('warn', `Schedule push to server failed: ${err.message}`);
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
      if (t.cron == null) cur.cron = null;
      else if (typeof t.cron === 'string' && cronExpr.isValidCron(t.cron)) cur.cron = t.cron.trim();
      else this.log('warn', `Ignoring invalid remote cron for ${name}: ${t.cron}`);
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

  async claimRunToday(name) {
    const { dateStr } = tzParts(new Date(), this.config.timezone);
    if (!this._runClaimer || typeof this._runClaimer.claim !== 'function') {
      return { claimed: true, dateStr };
    }
    try {
      const claimed = await this._runClaimer.claim(name, dateStr, this._claimDeviceId || 'desktop');
      return { claimed: Boolean(claimed), dateStr };
    } catch (err) {
      this.log('warn', `Schedule run claim check failed for ${name}: ${err.message} — running locally.`);
      return { claimed: true, dateStr };
    }
  }

  async finishClaimedRun(name, dateStr, status, error) {
    if (!this._runClaimer || typeof this._runClaimer.finish !== 'function') return;
    try {
      await this._runClaimer.finish(name, dateStr, status, error || null);
    } catch (err) {
      this.log('warn', `Schedule run finish report failed for ${name}: ${err.message}`);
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
      await worker.run(args);
      if (workerError) throw workerError;
      const durationMs = Date.now() - startedAt;
      this.config.tasks[name].lastResult = 'success';
      this.config.tasks[name].lastDurationMs = durationMs;
      this.log('info', `Scheduled ${name} scrape finished in ${Math.round(durationMs / 1000)}s.`);
      this.persist();
      this.emit('task_complete', { task: name, durationMs });
      return { status: 'success', durationMs };
    } catch (err) {
      const durationMs = Date.now() - startedAt;
      this.config.tasks[name].lastResult = `failed: ${err.message}`;
      this.config.tasks[name].lastDurationMs = durationMs;
      this.log('error', `Scheduled ${name} scrape failed: ${err.message}`);
      this.persist();
      this.emit('task_error', { task: name, message: err.message });
      throw err;
    } finally {
      worker.removeListener('error', onWorkerError);
    }
  }

  async checkSchedule(now = new Date()) {
    if (!this.config.enabled || this.isPipelineRunning) return;
    const due = computeDueTasks(this.config, now);
    if (!due.length) return;
    for (const name of due) {
      // Claim the slot before launching so a slow worker start cannot double-fire.
      const { dateStr } = tzParts(now, this.config.timezone);
      if (this.config.tasks[name].lastRunDate === dateStr) continue;
      // Distributed run-once: only the device that inserts today's
      // desktop_schedule_runs row runs the task (manual runs bypass this).
      const claim = await this.claimRunToday(name);
      this.config.tasks[name].lastRunDate = claim.dateStr;
      if (!claim.claimed) {
        this.config.tasks[name].lastResult = 'skipped: claimed by another desktop';
        this.log('info', `Scheduled ${name} already claimed today by another desktop — skipping.`);
        this.persist();
        continue;
      }
      this.persist();
      try {
        await this.launchTask(name);
        await this.finishClaimedRun(name, claim.dateStr, 'success', null);
      } catch (err) {
        await this.finishClaimedRun(name, claim.dateStr, 'failed', err.message);
      }
      break; // one launch per tick; remaining due tasks follow on later ticks
    }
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
      this.log('info', 'Stage 2/2: Running Flipkart Price Scraper...');
      await priceWorker.run({ forceAll: false, workers: 3, batchSize: 60 });

      this.log('info', '=== Full Pipeline Completed Successfully! ===');
    } catch (err) {
      this.log('error', `Full Pipeline failed: ${err.message}`);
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
