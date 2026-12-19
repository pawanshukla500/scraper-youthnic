'use strict';

/**
 * Dependency-free 5-field cron parser/matcher (Protocol §8).
 * Fields: minute hour day-of-month month day-of-week (0-7, 0 and 7 = Sunday).
 * Lists, ranges and steps are supported (star, ranges, step values).
 * Day-of-month/day-of-week follow the classic cron rule: when both are
 * restricted, a date matches when either field matches.
 */

const FIELD_RANGES = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
];

function parseField(field, [lo, hi]) {
  const values = new Set();
  for (const part of String(field).split(',')) {
    const m = part.match(/^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/);
    if (!m) throw new Error(`Invalid cron field part: ${part}`);
    const [, a, b, stepRaw] = m;
    const step = stepRaw === undefined ? 1 : Number(stepRaw);
    if (!Number.isInteger(step) || step < 1) throw new Error(`Invalid cron step: ${part}`);
    let start;
    let end;
    if (a === '*') {
      if (b !== undefined) throw new Error(`Invalid cron field part: ${part}`);
      start = lo;
      end = hi;
    } else {
      start = Number(a);
      end = b === undefined ? start : Number(b);
    }
    if (start < lo || end > hi || end < start) throw new Error(`Cron value out of range: ${part}`);
    for (let v = start; v <= end; v += step) values.add(v);
  }
  return values;
}

/** Parse an expression; throws on invalid input. */
function parseCron(expr) {
  const fields = String(expr || '').trim().split(/\s+/).filter(Boolean);
  if (fields.length !== 5) throw new Error(`Cron expression must have 5 fields: ${expr}`);
  const [minute, hour, dom, month, dowRaw] = fields.map((f, i) => parseField(f, FIELD_RANGES[i]));
  const dow = new Set([...dowRaw].map((d) => (d === 7 ? 0 : d)));
  return { expr: fields.join(' '), minute, hour, dom, month, dow, domAny: fields[2] === '*', dowAny: fields[4] === '*' };
}

function isValidCron(expr) {
  try {
    parseCron(expr);
    return true;
  } catch (_) {
    return false;
  }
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
      year: Number(parts.year),
      month: Number(parts.month),
      day: Number(parts.day),
      hour: parts.hour === '24' ? 0 : Number(parts.hour),
      minute: Number(parts.minute),
      weekday: weekday == null ? date.getDay() : weekday,
    };
  } catch (_) {
    return {
      year: date.getFullYear(),
      month: date.getMonth() + 1,
      day: date.getDate(),
      hour: date.getHours(),
      minute: date.getMinutes(),
      weekday: date.getDay(),
    };
  }
}

function matchesParts(parsed, p) {
  if (!parsed.minute.has(p.minute)) return false;
  if (!parsed.hour.has(p.hour)) return false;
  if (!parsed.month.has(p.month)) return false;
  const domMatch = parsed.dom.has(p.day);
  const dowMatch = parsed.dow.has(p.weekday);
  if (parsed.domAny && parsed.dowAny) return true;
  if (parsed.domAny) return dowMatch;
  if (parsed.dowAny) return domMatch;
  return domMatch || dowMatch;
}

/**
 * Does the expression fire at `date` (in `timeZone`, default local)?
 * Seconds/ms are ignored; callers check at minute granularity.
 */
function matches(expr, date = new Date(), timeZone) {
  const parsed = typeof expr === 'string' ? parseCron(expr) : expr;
  return matchesParts(parsed, tzParts(date, timeZone));
}

/**
 * Next firing strictly after `from` (minute-aligned), searching up to
 * `maxDays` ahead. Steps minute-by-minute in the target timezone's
 * wall clock via Intl parts. Returns a Date or null.
 */
function nextRun(expr, from = new Date(), timeZone, maxDays = 400) {
  const parsed = typeof expr === 'string' ? parseCron(expr) : expr;
  const cursor = new Date(from.getTime());
  cursor.setSeconds(0, 0);
  cursor.setTime(cursor.getTime() + 60_000);
  const limit = from.getTime() + maxDays * 24 * 60 * 60 * 1000;
  while (cursor.getTime() <= limit) {
    if (matchesParts(parsed, tzParts(cursor, timeZone))) return new Date(cursor.getTime());
    cursor.setTime(cursor.getTime() + 60_000);
  }
  return null;
}

module.exports = { parseCron, parseField, isValidCron, matches, nextRun, tzParts };
