'use strict';

const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');
const offerWorker = require('../scraper/offer-worker');
const priceWorker = require('../scraper/price-worker');

const configPath = path.resolve(__dirname, '..', '..', 'worker-config.json');

function loadConfig() {
  try {
    if (fs.existsSync(configPath)) {
      const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      return cfg.scheduler || {};
    }
  } catch (_) {}
  return {
    enabled: true,
    offerTime: '09:00',
    priceTime: '11:00',
    intervalHours: 0,
    autoResume: true
  };
}

class CronManager extends EventEmitter {
  constructor() {
    super();
    this.config = loadConfig();
    this.timer = null;
    this.lastOfferRunDate = null;
    this.lastPriceRunDate = null;
    this.isPipelineRunning = false;
  }

  log(level, message) {
    const entry = { level, message, timestamp: new Date().toISOString() };
    this.emit('log', entry);
    console.log(`[SCHEDULER] [${level.toUpperCase()}] ${message}`);
  }

  start() {
    this.stop();
    this.log('info', `Scheduler started. Automated daily trigger: Offers @ ${this.config.offerTime || '09:00'}, Prices @ ${this.config.priceTime || '11:00'}.`);
    
    // Check every 30 seconds
    this.timer = setInterval(() => this.checkSchedule(), 30000);
    this.checkSchedule();
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      this.log('info', 'Scheduler stopped.');
    }
  }

  updateConfig(newSchedulerConfig) {
    this.config = { ...this.config, ...newSchedulerConfig };
    this.log('info', `Scheduler config updated: Enabled=${this.config.enabled}, Offers=${this.config.offerTime}, Prices=${this.config.priceTime}`);
    this.emit('config_updated', this.getStatus());
  }

  getNextRunTimes() {
    const now = new Date();
    const parseTime = (timeStr) => {
      const [h, m] = (timeStr || '09:00').split(':').map(Number);
      const d = new Date(now);
      d.setHours(h, m, 0, 0);
      if (d <= now) {
        d.setDate(d.getDate() + 1);
      }
      return d;
    };

    const nextOffer = parseTime(this.config.offerTime || '09:00');
    const nextPrice = parseTime(this.config.priceTime || '11:00');

    const formatDiff = (target) => {
      const diffMs = target.getTime() - Date.now();
      if (diffMs <= 0) return 'Due now';
      const hours = Math.floor(diffMs / (1000 * 60 * 60));
      const mins = Math.floor((diffMs % (1000 * 60 * 60)) / (1000 * 60));
      return `${hours}h ${mins}m`;
    };

    return {
      nextOfferRun: nextOffer.toISOString(),
      nextOfferIn: formatDiff(nextOffer),
      nextPriceRun: nextPrice.toISOString(),
      nextPriceIn: formatDiff(nextPrice),
    };
  }

  getStatus() {
    const times = this.getNextRunTimes();
    return {
      enabled: Boolean(this.config.enabled),
      offerTime: this.config.offerTime || '09:00',
      priceTime: this.config.priceTime || '11:00',
      intervalHours: this.config.intervalHours || 0,
      autoResume: Boolean(this.config.autoResume),
      ...times,
      lastOfferRunDate: this.lastOfferRunDate,
      lastPriceRunDate: this.lastPriceRunDate,
      isPipelineRunning: this.isPipelineRunning
    };
  }

  async checkSchedule() {
    if (!this.config.enabled || this.isPipelineRunning) return;

    const now = new Date();
    const currentHours = String(now.getHours()).padStart(2, '0');
    const currentMins = String(now.getMinutes()).padStart(2, '0');
    const currentTimeStr = `${currentHours}:${currentMins}`;
    const todayDateStr = now.toISOString().slice(0, 10);

    // 1. Check Offer Scrape Trigger
    const targetOfferTime = this.config.offerTime || '09:00';
    if (currentTimeStr === targetOfferTime && this.lastOfferRunDate !== todayDateStr) {
      if (!offerWorker.isRunning && !priceWorker.isRunning) {
        this.lastOfferRunDate = todayDateStr;
        this.log('info', `Scheduled trigger: Starting daily Offer Scraper at ${currentTimeStr}...`);
        try {
          await offerWorker.run({ skipToday: true });
        } catch (err) {
          this.log('error', `Scheduled offer scrape failed: ${err.message}`);
        }
      }
    }

    // 2. Check Price Scrape Trigger
    const targetPriceTime = this.config.priceTime || '11:00';
    if (currentTimeStr === targetPriceTime && this.lastPriceRunDate !== todayDateStr) {
      if (!offerWorker.isRunning && !priceWorker.isRunning) {
        this.lastPriceRunDate = todayDateStr;
        this.log('info', `Scheduled trigger: Starting daily Price Scraper at ${currentTimeStr}...`);
        try {
          await priceWorker.run({ forceAll: false, workers: 3, batchSize: 60 });
        } catch (err) {
          this.log('error', `Scheduled price scrape failed: ${err.message}`);
        }
      }
    }
  }

  async runFullPipelineManually() {
    if (this.isPipelineRunning || offerWorker.isRunning || priceWorker.isRunning) {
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
