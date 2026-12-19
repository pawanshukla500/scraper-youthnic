'use strict';

/**
 * Scheduler: cron tasks that fire several times a day, timezone-correct next-run, distributed run-once per
 * occurrence, deferral while another scraper is busy, and catch-up after the PC was off.
 * Throwaway database; the real worker singletons are stubbed so nothing scrapes.
 */

process.env.TZ = 'America/Los_Angeles'; // the PC's zone must not matter: schedules use their own timezone
process.env.LOG_LEVEL = process.env.LOG_LEVEL || 'fatal';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Pool } = require('pg');

const ROOT = path.join(__dirname, '..', '..');
const DESKTOP = path.join(ROOT, 'desktop-worker', 'src');

async function main() {
  const { createTestDatabase } = require('../lib/test-db');
  const created = await createTestDatabase('cron_slots32');
  process.env.DATABASE_URL = created.url;
  const pool = new Pool({ connectionString: created.url });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cron-slots-'));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  try {
    const writeConfig = (file, scheduler) => fs.writeFileSync(file, JSON.stringify({ version: '1.0.0', port: 0, scheduler }));
    const sched = (tasks) => ({ enabled: true, timezone: 'Asia/Kolkata', tasks });
    process.env.WORKER_CONFIG_PATH = path.join(tmp, 'a.json');
    writeConfig(process.env.WORKER_CONFIG_PATH, sched({}));

    const cronManagerModule = require(path.join(DESKTOP, 'scheduler', 'cron-manager'));
    const { CronManager, computeDueTasks, nextRunFor, normalizeConfig } = cronManagerModule;
    const { createRunClaimer } = require(path.join(DESKTOP, 'scheduler', 'run-claimer'));
    const offerWorker = require(path.join(DESKTOP, 'scraper', 'offer-worker'));
    const priceWorker = require(path.join(DESKTOP, 'scraper', 'price-worker'));
    const recallWorker = require(path.join(DESKTOP, 'scraper', 'recall-worker'));

    const calls = [];
    for (const [name, worker] of [['offers', offerWorker], ['prices', priceWorker]]) {
      worker.run = async (args) => {
        calls.push({ task: name, args });
        worker.isRunning = true;
        await wait(15);
        worker.isRunning = false;
      };
    }
    const IST = (iso) => new Date(`${iso}+05:30`);
    const make = (scheduler, deviceId, db) => {
      const m = new CronManager();
      m.config = normalizeConfig(scheduler);
      m.persist = () => {};
      if (deviceId) m.setScheduleRunClaimer(createRunClaimer(db), deviceId);
      return m;
    };

    /* 1 - pure: a cron task fires once per matching minute, a daily task once per day */
    {
      const cfg = normalizeConfig(sched({ offers: { enabled: true, cron: '*/30 9-10 * * *' }, prices: { enabled: true, time: '11:00' } }));
      assert.deepStrictEqual(computeDueTasks(cfg, IST('2026-12-19T09:00:30')), ['offers']);
      cfg.tasks.offers.lastRunSlot = '2026-12-19 09:00';
      assert.deepStrictEqual(computeDueTasks(cfg, IST('2026-12-19T09:00:50')), [], 'same occurrence is not due twice');
      assert.deepStrictEqual(computeDueTasks(cfg, IST('2026-12-19T09:30:05')), ['offers'], 'the next slot the same day is due');
      assert.deepStrictEqual(computeDueTasks(cfg, IST('2026-12-19T09:15:00')), []);
      assert.deepStrictEqual(computeDueTasks(cfg, IST('2026-12-19T11:00:10')), ['prices']);
      cfg.tasks.prices.lastRunDate = '2026-12-19';
      assert.deepStrictEqual(computeDueTasks(cfg, IST('2026-12-19T11:00:40')), []);
    }

    /* 2 - next run is timezone-correct and cron-aware, independent of the machine's zone */
    {
      const cfg = normalizeConfig(sched({ offers: { enabled: true, time: '09:00' }, prices: { enabled: true, cron: '15 */6 * * *' } }));
      const now = new Date('2026-12-19T10:00:00Z'); // 15:30 IST
      assert.strictEqual(nextRunFor(cfg.tasks.offers, cfg, now).toISOString(), '2026-12-20T03:30:00.000Z');
      assert.strictEqual(nextRunFor(cfg.tasks.prices, cfg, now).toISOString(), '2026-12-19T12:45:00.000Z'); // 18:15 IST
      cfg.tasks.offers.lastRunDate = '2026-12-20';
      assert.strictEqual(nextRunFor(cfg.tasks.offers, cfg, now).toISOString(), '2026-12-21T03:30:00.000Z', 'an occurrence that already ran is skipped');
      cfg.tasks.offers.enabled = false;
      assert.strictEqual(nextRunFor(cfg.tasks.offers, cfg, now), null);
    }

    /* 3 - two desktops, several slots a day: one run per occurrence, claimed across devices */
    {
      const cfg = sched({ offers: { enabled: true, cron: '*/30 9-10 * * *' }, prices: { enabled: false } });
      const db = { query: (t, p) => pool.query(t, p) };
      const a = make(cfg, 'device-a', db);
      const b = make(cfg, 'device-b', db);

      calls.length = 0;
      await a.checkSchedule(IST('2026-12-19T09:00:30'));
      await b.checkSchedule(IST('2026-12-19T09:00:35'));
      assert.strictEqual(calls.length, 1, 'only one desktop runs the 09:00 occurrence');
      await a.checkSchedule(IST('2026-12-19T09:00:50'));
      assert.strictEqual(calls.length, 1, 'a second tick in the same minute does not fire again');
      await b.checkSchedule(IST('2026-12-19T09:30:10'));
      assert.strictEqual(calls.length, 2, 'the 09:30 occurrence of the same day runs too');
      assert.strictEqual(calls[0].args.triggeredBy, 'desktop-scheduler');

      const rows = (await pool.query(`SELECT run_slot, device_id, status FROM desktop_schedule_runs WHERE task = 'offers' ORDER BY run_slot`)).rows;
      assert.deepStrictEqual(rows.map((r) => [r.run_slot, r.device_id, r.status]), [
        ['09:00', 'device-a', 'success'],
        ['09:30', 'device-b', 'success'],
      ]);
    }

    /* 4 - due while another scraper is busy: deferred, then started when the machine is free (not lost) */
    {
      const db = { query: (t, p) => pool.query(t, p) };
      const c = make(sched({ offers: { enabled: false }, prices: { enabled: true, cron: '0 11 * * *' } }), 'device-c', db);
      calls.length = 0;
      recallWorker.isRunning = true; // another scraper is active at 11:00
      await c.checkSchedule(IST('2026-12-19T11:00:20'));
      assert.strictEqual(calls.length, 0);
      assert.deepStrictEqual(Array.from(c.deferred.keys()), ['prices']);
      assert.strictEqual((await pool.query(`SELECT count(*)::int AS n FROM desktop_schedule_runs WHERE task = 'prices'`)).rows[0].n, 0, 'no claim is consumed while deferred');
      assert.deepStrictEqual(c.getStatus().deferred, ['prices']);

      await c.checkSchedule(IST('2026-12-19T11:20:00')); // still busy
      assert.strictEqual(calls.length, 0);
      recallWorker.isRunning = false;
      await c.checkSchedule(IST('2026-12-19T11:40:00'));
      assert.strictEqual(calls.length, 1, 'runs once the machine is free');
      assert.strictEqual(c.deferred.size, 0);
      const row = (await pool.query(`SELECT run_date::text AS d, run_slot, status FROM desktop_schedule_runs WHERE task = 'prices'`)).rows[0];
      assert.strictEqual(row.run_slot, '11:00', 'the claim is for the occurrence that was missed, not the time it finally ran');
      assert.strictEqual(row.status, 'success');

      // A run that loses the race at launch time gives its claim back.
      const d = make(sched({}), 'device-d', db);
      d.launchTask = async () => ({ status: 'deferred', reason: 'worker-busy' });
      const out = await d.runScheduled('reviews', { dateStr: '2026-12-19', slot: '08:00' });
      assert.strictEqual(out.status, 'deferred');
      assert.ok(d.deferred.has('reviews'));
      assert.strictEqual((await pool.query(`SELECT count(*)::int AS n FROM desktop_schedule_runs WHERE task = 'reviews'`)).rows[0].n, 0, 'claim released');
    }

    /* 5 - catch-up after the PC was off: last 3 hours only, one entry per task, started via checkSchedule */
    {
      const e = make(sched({ offers: { enabled: true, cron: '0 9 * * *' }, prices: { enabled: true, time: '11:00' } }));
      e.recoverMissedRuns(IST('2026-12-19T10:30:00'));
      assert.ok(e.deferred.has('offers'), '09:00 was missed an hour and a half ago');
      assert.ok(!e.deferred.has('prices'), '11:00 has not happened yet');
      assert.strictEqual(e.deferred.get('offers').slot, '09:00');
      assert.strictEqual(e.deferred.get('offers').trigger, 'scheduler-catchup');

      const f = make(sched({ offers: { enabled: true, cron: '0 9 * * *' }, prices: { enabled: true, time: '11:00' } }));
      f.recoverMissedRuns(IST('2026-12-19T13:30:00'));
      assert.ok(!f.deferred.has('offers'), 'a cron occurrence older than 3 hours is not caught up');
      assert.ok(f.deferred.has('prices'), 'a daily time task whose time passed today is caught up');

      const g = make(sched({ offers: { enabled: true, cron: '0 9 * * *' }, prices: { enabled: false } }));
      g.recoverMissedRuns(IST('2026-12-19T10:30:00'));
      g.recoverMissedRuns(IST('2026-12-19T10:31:00'));
      assert.strictEqual(g.deferred.size, 1, 'a second recovery does not queue the same occurrence again');
    }

    console.log('32-cron-slots: OK');
  } finally {
    await pool.end().catch(() => {});
    await created.drop().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().then(() => process.exit(0), (err) => {
  console.error('32-cron-slots failed:', err && err.stack ? err.stack : err);
  process.exit(1);
});
