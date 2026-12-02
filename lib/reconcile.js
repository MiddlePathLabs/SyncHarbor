'use strict';
// The pure half of the startup reconciliation (2.4): what goes back out of a
// stranded <dir>_lftp, and how the probe script's stdout is read. Both take
// plain data, so the unit tests feed them listings directly; the lftp round
// trips and the retry cadence live in server.js, which owns every other
// one-off lftp spawn too.

const {
  RECONCILE_SOURCE_LISTED, RECONCILE_TEMP_MISSING, RECONCILE_TEMP_LISTED
} = require('./lftp-script');

// Which top-level entries of <dir>_lftp go back to <dir>: every name that is
// not already there again. A name that exists on both sides is a collision -
// moving it would overwrite whatever arrived in <dir> after the run died, so
// it stays in _lftp and the caller reports it (and leaves _lftp in place).
function planReconciliation(sourceNames, tempNames) {
  const source = new Set(sourceNames || []);
  const collisions = [];
  const moves = [];
  for (const name of tempNames || []) {
    if (source.has(name)) collisions.push(name);
    else moves.push(name);
  }
  return { moves, collisions };
}

// Reads what reconcileProbeScript printed. The sections are separated by the
// echo markers; between the first and second marker the first line is `cls -d`
// naming <dir>_lftp itself when the directory exists, or the MISSING marker
// when it does not. `cls -B` prints basenames, but a directory still carries
// a trailing slash, which is stripped here so a name compares equal to the
// same entry on the source side. A stdout without the closing marker is a
// script that never ran to the end (a login that never succeeded prints
// nothing at all), which the caller treats as a failure and retries.
function parseReconcileProbe(stdout) {
  const lines = String(stdout || '').split(/[\r\n]+/).map((s) => s.trim()).filter(Boolean);
  const entryName = (line) => line.replace(/\/+$/, '');
  const sourceNames = [];
  let temp = null;
  let section = 'source';
  for (const line of lines) {
    if (line === RECONCILE_SOURCE_LISTED) {
      section = 'temp';
      temp = [];
      continue;
    }
    if (line === RECONCILE_TEMP_LISTED) {
      section = 'end';
      continue;
    }
    if (section === 'source') sourceNames.push(entryName(line));
    else if (section === 'temp') temp.push(line);
  }
  if (section !== 'end') return { ok: false };
  let tempExists = true;
  if (temp.length === 1 && temp[0] === RECONCILE_TEMP_MISSING) {
    tempExists = false;
    temp = [];
  } else if (temp.length > 0) {
    temp = temp.slice(1).map(entryName);   // the `cls -d` line naming <dir>_lftp itself
  }
  return { ok: true, sourceNames, tempExists, tempNames: temp };
}

module.exports = { planReconciliation, parseReconcileProbe };
