'use strict';

/**
 * Shared PostgreSQL job-queue helpers for offloading scrape requests from the
 * web dashboard to the desktop worker (when execution mode is 'desktop'), or
 * falling back to inline server managers when running in 'vps' mode.
 */

const desktopSchedule = require('./desktopSchedule');
const logger = require('./logger');

const DEFAULT_ACTIVE_STATUSES = [
  'queued',
  'pending',
  'running',
  'awaiting_otp',
  'awaiting_captcha',
  'cancelling',
];

async function shouldQueueForDesktop(req) {
  if (req?.body?.runOnServer === true || req?.query?.runOnServer === '1') {
    return false;
  }
  const { mode } = await desktopSchedule.resolveExecutionMode().catch(() => ({ mode: 'desktop' }));
  return mode !== 'vps';
}

async function notifyQueueEvent(db, table, id, status) {
  try {
    const payload = JSON.stringify({ table, id, status });
    await db.query('SELECT pg_notify($1, $2)', ['job_queue_events', payload]);
  } catch (err) {
    logger.debug({ table, id, status, err: err.message }, 'pg_notify job_queue_events skipped');
  }
}

async function findActiveJob(db, table, activeStatuses = DEFAULT_ACTIVE_STATUSES) {
  const { rows } = await db.query(
    `SELECT id, status FROM ${table}
     WHERE status = ANY($1::text[])
     ORDER BY id DESC
     LIMIT 1`,
    [activeStatuses]
  );
  return rows[0] || null;
}

async function checkOrSupersedeActive({
  db,
  table,
  activeStatuses = DEFAULT_ACTIVE_STATUSES,
  force = false,
  label = 'Scrape',
}) {
  const active = await findActiveJob(db, table, activeStatuses);
  if (!active) return null;

  if (!force) {
    const err = new Error(`${label} job #${active.id} is already ${active.status}.`);
    err.code = 'ALREADY_RUNNING';
    err.status = 409;
    err.jobId = active.id;
    throw err;
  }

  const { rows } = await db.query(
    `UPDATE ${table}
     SET status = 'cancelled',
         error_message = COALESCE(error_message, 'Superseded by force override'),
         finished_at = now()
     WHERE status = ANY($1::text[])
     RETURNING id`,
    [activeStatuses]
  );
  for (const row of rows) {
    await notifyQueueEvent(db, table, row.id, 'cancelled');
  }
  return rows.map((r) => r.id);
}

async function cancelJobs({
  db,
  table,
  jobId = null,
  activeStatuses = DEFAULT_ACTIVE_STATUSES,
  reason = 'Cancelled by user',
}) {
  const params = jobId ? [Number(jobId), reason, activeStatuses] : [reason, activeStatuses];
  const where = jobId
    ? `WHERE id = $1 AND status = ANY($3::text[])`
    : `WHERE status = ANY($2::text[])`;
  const reasonIdx = jobId ? '$2' : '$1';

  const { rows } = await db.query(
    `UPDATE ${table}
     SET status = 'cancelled',
         error_message = COALESCE(error_message, ${reasonIdx}),
         finished_at = now()
     ${where}
     RETURNING id`,
    params
  );

  for (const row of rows) {
    await notifyQueueEvent(db, table, row.id, 'cancelled');
  }
  return {
    cancelledIds: rows.map((r) => r.id),
    jobId: rows[0]?.id || (jobId ? Number(jobId) : null),
  };
}

module.exports = {
  DEFAULT_ACTIVE_STATUSES,
  shouldQueueForDesktop,
  notifyQueueEvent,
  findActiveJob,
  checkOrSupersedeActive,
  cancelJobs,
};
