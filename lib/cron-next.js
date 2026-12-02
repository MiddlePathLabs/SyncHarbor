'use strict';
// The next time a cron expression fires, for the job list's "next run"
// column. node-cron schedules expressions but does not expose a next-run
// query, so this is a small independent reader for the same syntax it (and
// therefore the app) accepts: five fields, or six with a leading seconds
// field (the scheduler tests use `* * * * * */n`-style seconds schedules).
//
// Pure: no config, no clock - `from` is a parameter the callers pass, so the
// unit tests inject it.

// One field's set of allowed values: a comma list of `n`, `a-b` and `a-b/n`
// (or `*/n`) parts. `*` (and `?`, which node-cron also accepts for day
// fields) means every value and marks the field unrestricted.
function parseCronField(field, min, max) {
  const text = String(field || '').trim();
  if (text === '*' || text === '?') {
    const every = new Set();
    for (let v = min; v <= max; v++) every.add(v);
    return { values: every, restricted: false };
  }
  const values = new Set();
  for (const part of text.split(',')) {
    const m = /^(\*|\d+|\d+-\d+)(?:\/(\d+))?$/.exec(part.trim());
    if (!m) return null;
    let lo;
    let hi;
    if (m[1] === '*') {
      lo = min;
      hi = max;
    } else if (m[1].includes('-')) {
      const [a, b] = m[1].split('-').map(Number);
      lo = a;
      hi = b;
    } else {
      lo = hi = Number(m[1]);
    }
    const step = m[2] ? Number(m[2]) : 1;
    if (step < 1 || lo < min || hi > max || lo > hi) return null;
    for (let v = lo; v <= hi; v += step) values.add(v);
  }
  return { values, restricted: true };
}

// The day-of-week a Date sits on, as cron numbers it (0 and 7 are Sunday).
function cronDayOfWeek(date) {
  return date.getDay();
}

// The next firing at or after `from` (same millisecond included), or null
// when the expression does not parse. Day-of-month and day-of-week follow
// the classic rule: when both are restricted, a day matching either is a
// firing day; otherwise both must match.
function nextCronDate(expression, from = new Date()) {
  const fields = String(expression || '').trim().split(/\s+/);
  const hasSeconds = fields.length === 6;
  if (fields.length !== 5 && fields.length !== 6) return null;

  const secs = hasSeconds ? parseCronField(fields[0], 0, 59) : null;
  const mins = parseCronField(fields[hasSeconds ? 1 : 0], 0, 59);
  const hours = parseCronField(fields[hasSeconds ? 2 : 1], 0, 23);
  const doms = parseCronField(fields[hasSeconds ? 3 : 2], 1, 31);
  const months = parseCronField(fields[hasSeconds ? 4 : 3], 1, 12);
  // 7 is an alias for Sunday in the day-of-week field.
  let dows = parseCronField(fields[hasSeconds ? 5 : 4], 0, 7);
  if (dows && dows.values.has(7)) {
    dows = { values: new Set([...dows.values, 0].filter((v) => v !== 7)), restricted: dows.restricted };
  }
  if (!mins || !hours || !doms || !months || !dows || (hasSeconds && !secs)) return null;

  // Walk forward field by field: every rejected field jumps to the earliest
  // candidate time that could still match, so even a yearly schedule is a
  // handful of steps rather than a minute-by-minute scan. The cap bounds the
  // search over expressions that can never fire (a day-of-month no month
  // reaches); four years covers the leap-day case.
  const CAP_STEPS = 5000;
  const t = new Date(from.getTime());
  t.setMilliseconds(0);
  if (!hasSeconds) t.setSeconds(0);

  for (let step = 0; step < CAP_STEPS; step++) {
    if (!months.values.has(t.getMonth() + 1)) {
      t.setMonth(t.getMonth() + 1, 1);
      t.setHours(0, 0, 0, 0);
      continue;
    }
    const dayOk = doms.restricted && dows.restricted
      ? (doms.values.has(t.getDate()) || dows.values.has(cronDayOfWeek(t)))
      : (doms.values.has(t.getDate()) && dows.values.has(cronDayOfWeek(t)));
    if (!dayOk) {
      t.setDate(t.getDate() + 1);
      t.setHours(0, 0, 0, 0);
      continue;
    }
    if (!hours.values.has(t.getHours())) {
      t.setHours(t.getHours() + 1, 0, 0, 0);
      continue;
    }
    if (!mins.values.has(t.getMinutes())) {
      t.setMinutes(t.getMinutes() + 1, 0, 0);
      continue;
    }
    if (secs && !secs.values.has(t.getSeconds())) {
      t.setSeconds(t.getSeconds() + 1, 0);
      continue;
    }
    return t;
  }
  return null;
}

module.exports = { nextCronDate };
