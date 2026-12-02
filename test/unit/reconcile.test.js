'use strict';
// Unit tests for lib/reconcile.js, the pure half of the startup
// reconciliation (2.4): which entries of a stranded <dir>_lftp go back, and
// how the probe script's stdout is read. The listings here are the shapes
// `cls -1` prints; the lftp round trips are covered by the integration suite.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  RECONCILE_SOURCE_LISTED, RECONCILE_TEMP_MISSING, RECONCILE_TEMP_LISTED
} = require('../../lib/lftp-script.js');
const { planReconciliation, parseReconcileProbe } = require('../../lib/reconcile.js');

test('planReconciliation moves back only names that are not in the source again', () => {
  const { moves, collisions } = planReconciliation(['new.txt', 'keep'], ['new.txt', 'one.bin', 'sub']);
  assert.deepEqual(moves, ['one.bin', 'sub']);
  assert.deepEqual(collisions, ['new.txt']);
});

test('planReconciliation with disjoint folders moves everything and collides on nothing', () => {
  assert.deepEqual(planReconciliation([], ['.hidden', 'one.bin']), { moves: ['.hidden', 'one.bin'], collisions: [] });
  assert.deepEqual(planReconciliation(['a'], []), { moves: [], collisions: [] });
});

test('parseReconcileProbe reads a stranded _lftp with entries and a source folder', () => {
  // `cls -B` prints basenames; a directory still carries a trailing slash.
  const out = parseReconcileProbe([
    'new.txt', 'kept/', RECONCILE_SOURCE_LISTED,
    'A_lftp/', 'one.bin', 'sub/', '.hidden', RECONCILE_TEMP_LISTED
  ].join('\n'));
  assert.deepEqual(out, { ok: true, sourceNames: ['new.txt', 'kept'], tempExists: true, tempNames: ['one.bin', 'sub', '.hidden'] });
});

test('parseReconcileProbe tells an empty _lftp from a missing one', () => {
  const empty = parseReconcileProbe([RECONCILE_SOURCE_LISTED, 'A_lftp/', RECONCILE_TEMP_LISTED].join('\n'));
  assert.deepEqual(empty, { ok: true, sourceNames: [], tempExists: true, tempNames: [] });
  const missing = parseReconcileProbe([
    'one.bin', RECONCILE_SOURCE_LISTED, RECONCILE_TEMP_MISSING, RECONCILE_TEMP_LISTED
  ].join('\n'));
  assert.deepEqual(missing, { ok: true, sourceNames: ['one.bin'], tempExists: false, tempNames: [] });
});

test('parseReconcileProbe survives a source folder that does not exist', () => {
  // A failed `cls -1` prints its error on stderr and nothing on stdout, so
  // the source section is simply empty.
  const out = parseReconcileProbe([
    RECONCILE_SOURCE_LISTED, 'A_lftp/', 'one.bin', RECONCILE_TEMP_LISTED
  ].join('\n'));
  assert.deepEqual(out, { ok: true, sourceNames: [], tempExists: true, tempNames: ['one.bin'] });
});

test('parseReconcileProbe rejects output the script never finished writing', () => {
  // A login that never succeeded prints nothing at all; a killed run can stop
  // anywhere. Without the closing marker there is nothing to trust.
  assert.deepEqual(parseReconcileProbe(''), { ok: false });
  assert.deepEqual(parseReconcileProbe(`one.bin\n${RECONCILE_SOURCE_LISTED}\n/downloads/A_lftp\n`), { ok: false });
});
