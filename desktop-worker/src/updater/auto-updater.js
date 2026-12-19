'use strict';

/**
 * Automatic self-update loop for the desktop worker.
 *
 * Checks GitHub Releases on boot and on an interval; when a newer version
 * exists it downloads and checksum-verifies the release zip in the
 * background, then installs it (apply script → relaunch) as soon as no
 * scrape is running. The install itself is the PowerShell script prepared
 * by github-updater (backup + health check + rollback), so a bad build
 * restores the previous version instead of bricking the machine.
 *
 * Emits: 'state' (status), 'update_available' (release info),
 * 'progress' ({downloaded,totalBytes,percent}), 'downloaded' (staged),
 * 'applying' (restart imminent), 'failed' ({message}).
 */

const { EventEmitter } = require('events');

const DEFAULT_CHECK_INTERVAL_MS = 2 * 60 * 60 * 1000;
const MAX_BACKOFF_MS = 6 * 60 * 60 * 1000;

class AutoUpdater extends EventEmitter {
  constructor({
    updater,
    isBusy = () => false,
    log = () => {},
    enabled = true,
    checkIntervalMs = DEFAULT_CHECK_INTERVAL_MS,
    bootDelayMs = 6000,
    triggerRestart = null,
    verifyChecksums = true,
  } = {}) {
    super();
    if (!updater) throw new Error('AutoUpdater requires a github updater instance');
    this.updater = updater;
    this.isBusy = isBusy;
    this.log = log;
    this.enabled = Boolean(enabled);
    this.checkIntervalMs = Math.max(60_000, Number(checkIntervalMs) || DEFAULT_CHECK_INTERVAL_MS);
    this.bootDelayMs = Math.max(0, Number(bootDelayMs) || 0);
    this.verifyChecksums = verifyChecksums !== false;
    this._triggerRestart = typeof triggerRestart === 'function'
      ? triggerRestart
      : (batchPath) => this.updater.triggerRestartUpdate(batchPath);

    this.state = this.enabled ? 'idle' : 'disabled';
    this.currentVersion = null;
    this.latestVersion = null;
    this.pending = null; // {version, batchPath}
    this.progress = null;
    this.lastCheckAt = null;
    this.nextCheckAt = null;
    this.lastError = null;
    this.consecutiveFailures = 0;
    this._running = null;
    this._bootTimer = null;
    this._timer = null;
    this._started = false;
  }

  getStatus() {
    return {
      enabled: this.enabled,
      state: this.state,
      currentVersion: this.currentVersion,
      latestVersion: this.latestVersion,
      pendingVersion: this.pending?.version || null,
      progress: this.progress,
      lastCheckAt: this.lastCheckAt,
      nextCheckAt: this.nextCheckAt,
      lastError: this.lastError,
      consecutiveFailures: this.consecutiveFailures,
      checkIntervalMs: this.checkIntervalMs,
    };
  }

  _setState(state) {
    this.state = state;
    this.emit('state', this.getStatus());
  }

  setEnabled(enabled) {
    this.enabled = Boolean(enabled);
    if (!this.enabled) {
      this._setState('disabled');
      this.log('warn', 'Auto-update disabled by operator.');
    } else {
      this._setState('idle');
      this.log('info', 'Auto-update enabled.');
      if (this._started) this._scheduleNext(0);
    }
    return this.getStatus();
  }

  _backoffMs() {
    if (this.consecutiveFailures <= 0) return this.checkIntervalMs;
    return Math.min(this.checkIntervalMs * 2 ** this.consecutiveFailures, MAX_BACKOFF_MS);
  }

  _scheduleNext(delayMs) {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    if (!this._started || !this.enabled) return;
    const delay = delayMs == null ? this._backoffMs() : delayMs;
    this.nextCheckAt = new Date(Date.now() + delay).toISOString();
    this._timer = setTimeout(() => {
      this._timer = null;
      this._tick().catch(() => {});
    }, delay);
    if (typeof this._timer.unref === 'function') this._timer.unref();
  }

  start() {
    if (this._started) return this.getStatus();
    this._started = true;
    if (!this.enabled) return this.getStatus();
    this._bootTimer = setTimeout(() => {
      this._bootTimer = null;
      this._tick().catch(() => {});
    }, this.bootDelayMs);
    if (typeof this._bootTimer.unref === 'function') this._bootTimer.unref();
    this._scheduleNext();
    return this.getStatus();
  }

  stop() {
    this._started = false;
    if (this._bootTimer) clearTimeout(this._bootTimer);
    if (this._timer) clearTimeout(this._timer);
    this._bootTimer = null;
    this._timer = null;
  }

  async _tick() {
    if (!this.enabled) return { skipped: 'disabled' };
    if (this.pending) {
      if (!this.isBusy()) {
        return this.applyPending();
      }
      this.log('info', `Update ${this.pending.version} downloaded; waiting for scrapes to finish before installing.`);
      this._scheduleNext(Math.min(60_000, this.checkIntervalMs));
      return { deferred: true, pendingVersion: this.pending.version };
    }
    const outcome = await this.checkAndUpdateNow();
    this._scheduleNext();
    return outcome;
  }

  /** One full check → download → (install when idle) cycle. Concurrent calls share one run. */
  async checkAndUpdateNow() {
    if (this._running) return this._running;
    if (!this.enabled) return { skipped: 'disabled' };
    this._running = this._run().finally(() => {
      this._running = null;
    });
    return this._running;
  }

  async _run() {
    this.lastCheckAt = new Date().toISOString();
    this._setState('checking');
    try {
      const info = await this.updater.checkForUpdates();
      this.currentVersion = info.currentVersion || this.currentVersion;

      if (info.error) {
        throw new Error(info.error);
      }
      if (info.localMode) {
        this._setState('idle');
        this.log('info', 'Auto-update: local mode (no release repo configured) — nothing to do.');
        return { ok: true, hasUpdate: false, localMode: true };
      }
      if (!info.hasUpdate) {
        this.consecutiveFailures = 0;
        this.lastError = null;
        this._setState('up-to-date');
        this.log('info', `Auto-update: latest version already installed (v${info.currentVersion}).`);
        return { ok: true, hasUpdate: false, currentVersion: info.currentVersion };
      }

      this.latestVersion = info.latestVersion || info.releaseTag;
      this.emit('update_available', info);
      this.log('success', `Update available: ${info.releaseName} (${info.releaseTag}) — downloading in background…`);

      this._setState('downloading');
      const staged = await this.updater.downloadAndStage({
        downloadUrl: info.downloadUrl,
        checksumUrl: this.verifyChecksums ? info.checksumUrl : null,
        assetName: info.assetName,
        expectedSha256: this.verifyChecksums ? info.assetDigest : null,
        onProgress: (p) => {
          this.progress = p;
          this.emit('progress', p);
        },
      });
      const prepared = this.updater.prepareApplyBatch(staged.zipPath);
      this.pending = { version: this.latestVersion, batchPath: prepared.batchPath };
      this.progress = null;
      this.consecutiveFailures = 0;
      this.lastError = null;
      this._setState('downloaded');
      this.emit('downloaded', { version: this.latestVersion, checksumVerified: staged.checksumVerified });
      this.log('success', `Update ${this.latestVersion} downloaded and verified (checksumVerified=${staged.checksumVerified}).`);

      if (this.isBusy()) {
        this.log('info', 'Scrape in progress — install deferred until idle.');
        return { ok: true, hasUpdate: true, downloaded: true, deferred: true, version: this.latestVersion };
      }
      const applied = await this.applyPending();
      return { ok: true, hasUpdate: true, downloaded: true, applied, version: this.latestVersion };
    } catch (err) {
      this.consecutiveFailures += 1;
      this.lastError = err.message;
      this.progress = null;
      this._setState('failed');
      this.emit('failed', { message: err.message });
      this.log('error', `Auto-update failed (attempt ${this.consecutiveFailures}): ${err.message}`);
      return { ok: false, error: err.message };
    }
  }

  /** Install the staged update now. Returns false when busy or nothing staged. */
  async applyPending() {
    if (!this.pending) return false;
    if (this.isBusy()) {
      this.log('info', 'Auto-update install deferred: scrape still running.');
      return false;
    }
    const { batchPath, version } = this.pending;
    this._setState('applying');
    this.emit('applying', { version, batchPath });
    this.log('warn', `Installing update ${version} and restarting the desktop app…`);
    try {
      await this._triggerRestart(batchPath);
    } catch (err) {
      this.lastError = err.message;
      this._setState('failed');
      this.emit('failed', { message: err.message });
      this.log('error', `Auto-update restart trigger failed: ${err.message}`);
      return false;
    }
    return true;
  }
}

module.exports = { AutoUpdater, DEFAULT_CHECK_INTERVAL_MS, MAX_BACKOFF_MS };
