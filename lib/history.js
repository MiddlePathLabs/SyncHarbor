'use strict';
// history.jsonl (decision 3): one line per run, appended, where the old
// history.json was one JSON array rewritten in full on every run that
// transferred bytes - so runs that moved nothing, were skipped or were
// aborted were never recorded at all.
//
// The count and age limits are applied at startup and daily. The age limit
// is 90 days, the ceiling of averageSpeedDays, so the average-speed window
// is always covered however the user sets it; the count limit bounds the
// file now that every run appends a line. trimHistory() is pure - the unit
// tests inject the clock.
//
// The legacy history.json is read once, here, to carry its entries into
// what /api/history serves (and so into the average-speed display), and is
// never written again.

const fs = require('fs');

const MAX_ENTRIES = 5000;
const MAX_AGE_DAYS = 90;
const TRIM_INTERVAL_MS = 24 * 60 * 60 * 1000;

// The jsonl file, one JSON object per line. A last line left half written
// by a crash stays out rather than failing the whole file.
function parseHistoryJsonl(data) {
  const out = [];
  for (const line of String(data || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed));
    } catch (err) { /* a corrupt line is skipped, not fatal */ }
  }
  return out;
}

// The count and age limits over chronological entries: an entry older than
// maxAgeDays goes, and whatever is left keeps only the last maxEntries. An
// entry whose timestamp does not parse is kept - the count limit still
// bounds it - because dropping a line silently is worse than keeping it.
function trimHistory(entries, { maxEntries = MAX_ENTRIES, maxAgeDays = MAX_AGE_DAYS, now = () => new Date() } = {}) {
  const at = now().getTime();
  const ageMs = maxAgeDays * 24 * 60 * 60 * 1000;
  const kept = [];
  for (const entry of entries) {
    const t = entry && typeof entry === 'object' ? Date.parse(entry.timestamp) : NaN;
    if (Number.isFinite(t) && at - t > ageMs) continue;
    kept.push(entry);
  }
  return kept.slice(-maxEntries);
}

function createHistory({ legacyFile, jsonlFile, maxEntries = MAX_ENTRIES, maxAgeDays = MAX_AGE_DAYS,
  trimIntervalMs = TRIM_INTERVAL_MS, now = () => new Date() }) {
  // Read once; the app never writes this file again.
  let legacy = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(legacyFile, 'utf8'));
    if (Array.isArray(parsed)) legacy = parsed;
  } catch (err) { /* missing or unreadable: nothing to carry over */ }

  let entries = [];
  try {
    entries = parseHistoryJsonl(fs.readFileSync(jsonlFile, 'utf8'));
  } catch (err) { /* no history yet */ }

  function writeEntries() {
    const data = entries.map((e) => JSON.stringify(e)).join('\n') + (entries.length ? '\n' : '');
    const tmp = `${jsonlFile}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, jsonlFile);
  }

  function applyLimits() {
    const trimmed = trimHistory(entries, { maxEntries, maxAgeDays, now });
    if (trimmed.length !== entries.length) {
      entries = trimmed;
      try {
        writeEntries();
        console.log(`[History] Trimmed history.jsonl to ${entries.length} entries (limits: ${maxEntries} entries, ${maxAgeDays} days).`);
      } catch (err) {
        console.error('[History] Could not write the trimmed history file:', err.message);
      }
    }
  }

  applyLimits();
  const timer = setInterval(applyLimits, trimIntervalMs);
  if (typeof timer.unref === 'function') timer.unref();

  return {
    // One line per run, including the ones that moved nothing.
    append(record) {
      entries.push(record);
      try {
        fs.appendFileSync(jsonlFile, `${JSON.stringify(record)}\n`);
      } catch (err) {
        console.error('Error appending to history file:', err.message);
      }
    },

    // Newest first, the order the app has always served: the jsonl entries
    // reversed, then the legacy array (already newest first) behind them.
    all() {
      return entries.slice().reverse().concat(legacy);
    },

    // The clear button empties what the app serves and the jsonl it writes.
    // The legacy history.json stays on disk, untouched by rule.
    clear() {
      entries = [];
      legacy = [];
      try {
        fs.writeFileSync(jsonlFile, '');
      } catch (err) {
        console.error('Error clearing history file:', err.message);
      }
    }
  };
}

module.exports = { createHistory, trimHistory, parseHistoryJsonl, MAX_ENTRIES, MAX_AGE_DAYS };
