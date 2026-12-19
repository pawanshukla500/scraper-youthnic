'use strict';

/**
 * Distributed run-once claims for scheduled tasks, stored in desktop_schedule_runs.
 *
 * One row per task, calendar day and occurrence: run_slot is '' for daily time-based tasks and "HH:MM"
 * for cron tasks (which may fire several times a day). Whichever desktop inserts the row runs the task.
 *
 * A database that has not been migrated to 025 yet has no run_slot column; the legacy one-row-per-day
 * statements are used then, so an updated desktop keeps working until the server is migrated.
 */

function isMissingColumn(err) {
  return err && (err.code === '42703' || /column "?run_slot"? .*does not exist/i.test(err.message || ''));
}

function createRunClaimer(db) {
  let legacy = false;

  async function claim(task, runDate, deviceId, slot = '') {
    if (!legacy) {
      try {
        const { rows } = await db.query(
          `INSERT INTO desktop_schedule_runs (task, run_date, run_slot, device_id)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (task, run_date, run_slot) DO NOTHING
           RETURNING task`,
          [task, runDate, slot, deviceId]
        );
        return rows.length > 0;
      } catch (err) {
        if (!isMissingColumn(err)) throw err;
        legacy = true;
      }
    }
    const { rows } = await db.query(
      `INSERT INTO desktop_schedule_runs (task, run_date, device_id)
       VALUES ($1, $2, $3) ON CONFLICT (task, run_date) DO NOTHING RETURNING task`,
      [task, runDate, deviceId]
    );
    return rows.length > 0;
  }

  async function finish(task, runDate, status, error, slot = '') {
    const message = error ? String(error).slice(0, 500) : null;
    if (!legacy) {
      try {
        await db.query(
          `UPDATE desktop_schedule_runs SET status = $4, finished_at = now(), error = $5
            WHERE task = $1 AND run_date = $2 AND run_slot = $3`,
          [task, runDate, slot, status, message]
        );
        return;
      } catch (err) {
        if (!isMissingColumn(err)) throw err;
        legacy = true;
      }
    }
    await db.query(
      `UPDATE desktop_schedule_runs SET status = $3, finished_at = now(), error = $4 WHERE task = $1 AND run_date = $2`,
      [task, runDate, status, message]
    );
  }

  async function release(task, runDate, slot = '') {
    if (!legacy) {
      try {
        await db.query(
          `DELETE FROM desktop_schedule_runs WHERE task = $1 AND run_date = $2 AND run_slot = $3 AND status = 'running'`,
          [task, runDate, slot]
        );
        return;
      } catch (err) {
        if (!isMissingColumn(err)) throw err;
        legacy = true;
      }
    }
    await db.query(`DELETE FROM desktop_schedule_runs WHERE task = $1 AND run_date = $2 AND status = 'running'`, [task, runDate]);
  }

  return { claim, finish, release };
}

module.exports = { createRunClaimer };
