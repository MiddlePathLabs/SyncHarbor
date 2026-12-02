'use strict';
// Unit tests for lib/cron-next.js: the job list's "next run" column reads a
// cron expression the way node-cron does, so the reader has to agree with it
// on the syntax the app accepts - five fields, or six with a leading seconds
// field (the scheduler tests use seconds schedules), */n steps, ranges,
// lists, and the either-day rule for day-of-month plus day-of-week.
//
// The reader walks calendar fields, so the fixtures are built with local-time
// constructors and compared as Dates; nothing here depends on the host zone.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { nextCronDate } = require('../../lib/cron-next.js');

// (year, monthIndex, day, hour, minute, second) - local time, like the
// reader's own view of a Date.
const AT = (y, mo, d, h = 0, mi = 0, s = 0) => new Date(y, mo, d, h, mi, s);

test('an hourly five-field expression fires on the next hour boundary', () => {
  const next = nextCronDate('0 * * * *', AT(2026, 10, 30, 10, 7, 31));
  assert.deepEqual(next, AT(2026, 10, 30, 11, 0, 0));
});

test('a six-field expression with a seconds step is read with its seconds field', () => {
  // The shape the scheduler tests use: every 4 seconds.
  const next = nextCronDate('*/4 * * * * *', AT(2026, 10, 30, 10, 7, 31));
  assert.deepEqual(next, AT(2026, 10, 30, 10, 7, 32));
});

test('a five-field expression ignores sub-minute precision', () => {
  const next = nextCronDate('*/5 * * * *', AT(2026, 10, 30, 10, 7, 31));
  assert.deepEqual(next, AT(2026, 10, 30, 10, 10, 0));
});

test('ranges and lists of the week are combined', () => {
  // Mondays and Wednesdays to Fridays at 09:30.
  const before = nextCronDate('30 9 * * 1,3-5', AT(2026, 10, 28, 12));   // a Saturday
  assert.deepEqual(before, AT(2026, 10, 30, 9, 30));                    // Monday
  const sameDayLater = nextCronDate('30 9 * * 1,3-5', AT(2026, 10, 30, 10));
  assert.deepEqual(sameDayLater, AT(2026, 11, 2, 9, 30));               // Wednesday
});

test('day 7 is Sunday, and either restricted day field matches', () => {
  // The 1st of the month or any Sunday, at noon.
  const next = nextCronDate('0 12 1 * 7', AT(2026, 10, 30));            // a Monday
  assert.deepEqual(next, AT(2026, 11, 1, 12));                          // the 1st
  const sunday = nextCronDate('0 12 1 * 0', AT(2026, 11, 2));           // a Wednesday
  assert.deepEqual(sunday, AT(2026, 11, 6, 12));                        // Sunday
});

test('a month field skips forward over the months it excludes', () => {
  const next = nextCronDate('0 0 1 3 *', AT(2026, 10, 30, 12));
  assert.deepEqual(next, AT(2027, 2, 1, 0, 0, 0));
});

test('a moment that already matches is returned as it is', () => {
  const at = AT(2026, 10, 30, 10, 0, 0);
  assert.deepEqual(nextCronDate('0 * * * *', at), at);
});

test('an expression that cannot parse answers null', () => {
  assert.equal(nextCronDate('not a cron', new Date()), null);
  assert.equal(nextCronDate('61 * * * *', new Date()), null);
  assert.equal(nextCronDate('* * *', new Date()), null);
  assert.equal(nextCronDate('', new Date()), null);
  assert.equal(nextCronDate('0-5/0 * * * *', new Date()), null);
});
