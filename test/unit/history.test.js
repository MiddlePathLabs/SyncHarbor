'use strict';
// Unit tests for lib/history.js: the count and age limits applied to
// history.jsonl, with the clock injected, and what the module serves.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createHistory, trimHistory, MAX_ENTRIES, MAX_AGE_DAYS } = require('../../lib/history.js');

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-11-30T12:00:00.000Z');
const at = (daysAgo) => new Date(NOW.getTime() - daysAgo * DAY).toISOString();
const entry = (daysAgo, extra = {}) => ({ timestamp: at(daysAgo), workflow: 'pull', ...extra });

test('the age limit keeps recent entries and drops older ones', () => {
  const entries = [entry(MAX_AGE_DAYS + 5), entry(MAX_AGE_DAYS), entry(MAX_AGE_DAYS - 1), entry(0)];
  assert.deepEqual(trimHistory(entries, { now: () => NOW }), entries.slice(1));
});

test('an entry exactly at the age limit stays; one second past it goes', () => {
  const edge = new Date(NOW.getTime() - MAX_AGE_DAYS * DAY);
  const justOver = new Date(edge.getTime() - 1000);
  const entries = [{ timestamp: justOver.toISOString() }, { timestamp: edge.toISOString() }];
  const kept = trimHistory(entries, { now: () => NOW });
  assert.deepEqual(kept, [{ timestamp: edge.toISOString() }]);
});

test('the count limit keeps the last entries in order', () => {
  // Chronological: oldest first, so the count limit keeps the newest.
  const entries = [5, 4, 3, 2, 1].map((n) => entry(n));
  assert.deepEqual(trimHistory(entries, { maxEntries: 2, now: () => NOW }), [entry(2), entry(1)]);
});

test('an entry whose timestamp does not parse is kept, not silently dropped', () => {
  const broken = { no: 'timestamp' };
  const kept = trimHistory([broken, entry(1)], { now: () => NOW });
  assert.deepEqual(kept, [broken, entry(1)]);
});

test('history.jsonl is appended per run, trimmed at startup, and served newest first with the legacy array behind', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-history-'));
  try {
    const legacyFile = path.join(dir, 'history.json');
    const jsonlFile = path.join(dir, 'history.jsonl');
    // The legacy array is newest first, the order the app always served.
    fs.writeFileSync(legacyFile, JSON.stringify([
      { timestamp: at(10), workflow: 'pull', status: 'success', bytesTransferred: 100 }
    ], null, 2));
    // A stale line and a current one on disk: the startup trim rewrites the file.
    fs.writeFileSync(jsonlFile, [
      JSON.stringify(entry(MAX_AGE_DAYS + 30, { status: 'failed' })),
      JSON.stringify(entry(0, { status: 'success' }))
    ].join('\n') + '\n');

    const history = createHistory({ legacyFile, jsonlFile, now: () => NOW });
    const first = history.all();
    assert.equal(first.length, 2, `expected the current line and the legacy entry, got ${first.length}`);
    assert.equal(first[0].timestamp, at(0));
    assert.equal(first[1].timestamp, at(10));
    const onDisk = fs.readFileSync(jsonlFile, 'utf8').trim().split('\n');
    assert.equal(onDisk.length, 1);
    assert.equal(JSON.parse(onDisk[0]).timestamp, at(0));

    // One line per run, including one that moved nothing.
    history.append({ timestamp: at(0), workflow: 'push', jobId: 'p1-push', status: 'success',
      outcome: 'no change', bytesTransferred: 0, speedMbps: 0, speedMBs: 0 });
    const second = history.all();
    assert.equal(second.length, 3);
    assert.equal(second[0].workflow, 'push');
    assert.equal(second[0].bytesTransferred, 0);
    assert.equal(second[2].timestamp, at(10));
    assert.equal(fs.readFileSync(jsonlFile, 'utf8').trim().split('\n').length, 2);

    // Clearing empties what is served and the file, and never writes the
    // legacy history.json.
    history.clear();
    assert.deepEqual(history.all(), []);
    assert.equal(fs.readFileSync(jsonlFile, 'utf8'), '');
    assert.ok(fs.readFileSync(legacyFile, 'utf8').includes('"bytesTransferred": 100'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a missing legacy file and a half-written last line are survived', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-history-'));
  try {
    const jsonlFile = path.join(dir, 'history.jsonl');
    fs.writeFileSync(jsonlFile, JSON.stringify(entry(1)) + '\n{"timestamp": "2026-11-30T');
    const history = createHistory({ legacyFile: path.join(dir, 'history.json'), jsonlFile, now: () => NOW });
    assert.equal(history.all().length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
