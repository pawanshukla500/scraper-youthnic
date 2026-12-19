'use strict';

/**
 * In-process hand-off of one-time codes between a running marketplace login and the operator.
 *
 * A login that needs an OTP calls request(marketplace); the operator submits the code from the desktop UI
 * (POST /api/sessions/:marketplace/otp) or from the web console (the submit-otp command). Codes live only in
 * memory and are never logged.
 */

const { EventEmitter } = require('events');

const DEFAULT_TIMEOUT_MS = Number(process.env.MARKETPLACE_OTP_TIMEOUT_MS) || 3 * 60 * 1000;

class OtpGate extends EventEmitter {
  constructor() {
    super();
    this.waiting = new Map(); // marketplace -> { resolve, reject, timer, since }
  }

  request(marketplace, timeoutMs = DEFAULT_TIMEOUT_MS) {
    this.cancel(marketplace, 'A newer one-time-code request replaced this one.');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(marketplace);
        this.emit('changed', this.pending());
        reject(new Error(`No one-time code was entered within ${Math.round(timeoutMs / 1000)} seconds.`));
      }, timeoutMs);
      if (timer.unref) timer.unref();
      this.waiting.set(marketplace, { resolve, reject, timer, since: new Date().toISOString() });
      this.emit('need_otp', { marketplace });
      this.emit('changed', this.pending());
    });
  }

  /** @returns {boolean} true when a login was waiting for this marketplace's code */
  submit(marketplace, code) {
    const entry = this.waiting.get(marketplace);
    const clean = String(code == null ? '' : code).replace(/\s+/g, '');
    if (!entry || !/^[A-Za-z0-9]{4,10}$/.test(clean)) return false;
    clearTimeout(entry.timer);
    this.waiting.delete(marketplace);
    entry.resolve(clean);
    this.emit('changed', this.pending());
    return true;
  }

  cancel(marketplace, reason = 'cancelled') {
    const entry = this.waiting.get(marketplace);
    if (!entry) return false;
    clearTimeout(entry.timer);
    this.waiting.delete(marketplace);
    entry.reject(new Error(reason));
    this.emit('changed', this.pending());
    return true;
  }

  pending() {
    return Array.from(this.waiting.entries()).map(([marketplace, e]) => ({ marketplace, since: e.since }));
  }
}

module.exports = { OtpGate, otpGate: new OtpGate() };
