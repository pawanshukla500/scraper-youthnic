'use strict';

/**
 * Resource checks for scrapes.
 * Hostinger KVM 2 (8 GB) may run offer + price together; small VPS cannot.
 */

const fs = require('fs');
const os = require('os');
const logger = require('./logger');
const { isLargeVps } = require('./vps');

function readMemAvailableMb() {
  try {
    if (process.platform === 'linux' && fs.existsSync('/proc/meminfo')) {
      const text = fs.readFileSync('/proc/meminfo', 'utf8');
      const m = text.match(/^MemAvailable:\s+(\d+)\s+kB/m);
      if (m) return Math.floor(Number(m[1]) / 1024);
    }
  } catch (_) {
    /* fall through */
  }
  const free = os.freemem() / (1024 * 1024);
  return Math.floor(free);
}

function readDiskFreeMb(path = '/') {
  try {
    if (typeof fs.statfsSync === 'function') {
      const s = fs.statfsSync(path);
      return Math.floor((s.bavail * s.bsize) / (1024 * 1024));
    }
  } catch (_) {
    /* ignore */
  }
  return null;
}

function getResourceSnapshot() {
  const totalMb = Math.floor(os.totalmem() / (1024 * 1024));
  const availableMb = readMemAvailableMb();
  const usedMb = Math.max(0, totalMb - availableMb);
  const diskFreeMb = readDiskFreeMb(process.platform === 'win32' ? process.cwd() : '/');
  return {
    totalMb,
    availableMb,
    usedMb,
    diskFreeMb,
    loadAvg: os.loadavg?.() || [],
  };
}

/**
 * @param {'offer'|'price'|'recall'} kind
 */
function assertCanStartScrape(kind, { priceRunning = false, offerRunning = false } = {}) {
  const snap = getResourceSnapshot();
  const large = isLargeVps();
  const minOfferMb = Number(process.env.MIN_FREE_MB_OFFER || (large ? 1200 : 750));
  const minPriceMb = Number(process.env.MIN_FREE_MB_PRICE || (large ? 1800 : 450));
  const minRecallMb = Number(process.env.MIN_FREE_MB_RECALL || minOfferMb);
  const minDiskMb = Number(process.env.MIN_FREE_DISK_MB || (large ? 4096 : 2048));

  if (kind === 'offer' && priceRunning && !large) {
    const err = new Error('Price scrape is running — wait (small VPS cannot run both)');
    err.status = 409;
    err.code = 'RESOURCE_BUSY';
    throw err;
  }
  if (kind === 'price' && offerRunning && !large) {
    const err = new Error('Offer scrape is running — wait (small VPS cannot run both)');
    err.status = 409;
    err.code = 'RESOURCE_BUSY';
    throw err;
  }
  if (large && ((kind === 'offer' && priceRunning) || (kind === 'price' && offerRunning))) {
    logger.warn(snap, 'Starting scrape while other job active — KVM 2 (8 GB) can handle overlap');
  }

  const need = kind === 'price' ? minPriceMb : kind === 'recall' ? minRecallMb : minOfferMb;
  if (snap.availableMb < need) {
    const err = new Error(
      `Not enough free RAM (${snap.availableMb} MB available, need ≥ ${need} MB for ${kind} scrape). Close other jobs or free memory.`
    );
    err.status = 503;
    err.code = 'LOW_MEMORY';
    err.snapshot = snap;
    throw err;
  }

  if (snap.diskFreeMb != null && snap.diskFreeMb < minDiskMb) {
    const err = new Error(
      `Low disk space (${snap.diskFreeMb} MB free). Clean logs/tmp or expand volume.`
    );
    err.status = 503;
    err.code = 'LOW_DISK';
    err.snapshot = snap;
    throw err;
  }

  if (snap.totalMb <= 2200 && kind === 'offer') {
    logger.info(snap, 'Starting offer scrape on ~2GB host — Chromium will be tight');
  }

  return snap;
}

module.exports = {
  getResourceSnapshot,
  assertCanStartScrape,
};
