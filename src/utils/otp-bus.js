'use strict';

const { EventEmitter } = require('events');

/**
 * In-process OTP handoff between Express (/api/otp) and the scrape worker.
 * Keys are `otp:${jobId}`.
 */
class OtpBus extends EventEmitter {
  waitForOtp(jobId, timeoutMs) {
    const event = `otp:${jobId}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.off(event, onOtp);
        reject(new Error(`OTP not received within ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);

      const onOtp = (code) => {
        clearTimeout(timer);
        resolve(String(code).trim());
      };

      this.once(event, onOtp);
    });
  }

  submitOtp(jobId, code) {
    this.emit(`otp:${jobId}`, code);
  }
}

module.exports = new OtpBus();
