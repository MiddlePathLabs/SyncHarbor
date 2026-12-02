'use strict';
// Unit tests for lib/logs.js's per-job files (4.3): which log a line belongs
// to, the file name a job id becomes, the count and age limits, and what the
// one write-and-show call does with an owner, a filtered copy and no owner
// at all.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  logTargetOf, logDirectionOf, logFileStem, trimmedLogText, trimStamp, createLogs,
  DEFAULT_MAX_LINES, filterLogText
} = require('../../lib/logs.js');

const STAMP = trimStamp(Date.UTC(2026, 10, 30, 12, 0, 0));

// A log directory of its own, thrown away afterwards: /config's own logs are
// never touched by a unit test.
function tempConfigDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-logs-'));
}

// The WebSocket server the logger broadcasts to, with one connected client.
function fakeServer() {
  const messages = [];
  const wss = {
    clients: new Set([{
      readyState: 1,   // WebSocket.OPEN
      send: (message) => messages.push(JSON.parse(message))
    }])
  };
  return { wss, messages };
}

test('a line belongs to the job its owner names, or to the app log', () => {
  // A run record carries jobId, a job's run config carries id, and a run is
  // what almost every writer has in hand.
  assert.equal(logTargetOf({ jobId: 'p1-pull', direction: 'pull' }), 'p1-pull');
  assert.equal(logTargetOf({ id: 'p2-push', direction: 'push' }), 'p2-push');
  // A line from no job at all: a failed sign-in, a settings save, a cleanup
  // after a restart with no job in scope.
  assert.equal(logTargetOf(null), 'app');
  assert.equal(logTargetOf(undefined), 'app');
  assert.equal(logTargetOf({}), 'app');
  assert.equal(logTargetOf('app'), 'app');
  assert.equal(logTargetOf('p1-pull'), 'p1-pull');
});

test('a direction is not a log target: it lands in the app log, never in a file of its own', () => {
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (line) => warnings.push(line);
  try {
    assert.equal(logTargetOf('push'), 'app');
    assert.equal(logTargetOf('pull'), 'app');
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(warnings.length, 2, 'a direction in a log call is said out loud');
});

test('the direction is carried for the reader, and is never what picks the file', () => {
  assert.equal(logDirectionOf({ jobId: 'p1-pull', direction: 'pull' }), 'pull');
  assert.equal(logDirectionOf({ direction: 'push' }), 'push');
  assert.equal(logDirectionOf(null), null);
  assert.equal(logDirectionOf({ direction: 'sideways' }), null);
});

test('a plain job id keeps its name, and no id can name a file outside the log directory', () => {
  assert.equal(logFileStem('p1-pull'), 'p1-pull');
  assert.equal(logFileStem('a.b_c-d'), 'a.b_c-d');
  // Anything that could climb out of the directory, or collide after
  // sanitising, gets a readable stem and a hash of the id.
  for (const nasty of ['../etc/passwd', 'a/b', 'a\\b', '..', '.', '', '....', 'x'.repeat(120)]) {
    const stem = logFileStem(nasty);
    assert.equal(stem.includes('/'), false, `${nasty} kept a slash`);
    assert.equal(stem.includes('\\'), false, `${nasty} kept a backslash`);
    assert.equal(stem === '.' || stem === '..' || /^\.+$/.test(stem), false, `${nasty} is a relative name`);
    assert.ok(stem.length > 0 && stem.length <= 49, `${nasty} became ${stem.length} characters`);
  }
  // Two ids that sanitise alike do not share a file.
  assert.notEqual(logFileStem('a/b'), logFileStem('a_b'));
  // The same id always names the same file.
  assert.equal(logFileStem('../etc/passwd'), logFileStem('../etc/passwd'));
});

test('the count limit keeps the newest lines under a header that says so', () => {
  const lines = Array.from({ length: DEFAULT_MAX_LINES + 10 }, (_, i) => `line ${i}`);
  const trimmed = trimmedLogText(lines.join('\n'), { maxLines: DEFAULT_MAX_LINES, stamp: STAMP });
  const out = trimmed.split('\n');
  assert.equal(out[0], `--- Log trimmed at ${STAMP} (kept last ${DEFAULT_MAX_LINES - 500} lines) ---`);
  assert.equal(out.length, DEFAULT_MAX_LINES - 500 + 1);
  assert.equal(out[out.length - 1], `line ${DEFAULT_MAX_LINES + 9}`, 'the newest line is the one kept last');
});

test('a file under the limit is left alone, and the header still counts', () => {
  assert.equal(trimmedLogText('a\nb\nc', { maxLines: 10, stamp: STAMP }), null);
  // Exactly at the limit, header line included, is not over it.
  const atLimit = ['--- Log trimmed at 2026-01-01 00:00:00 (kept last 4500 lines) ---',
    ...Array.from({ length: 9 }, (_, i) => `line ${i}`)].join('\n');
  assert.equal(trimmedLogText(atLimit, { maxLines: 10, stamp: STAMP }), null);
});

test('the age limit leaves the header alone, because a line carries no date of its own', () => {
  const stale = trimmedLogText('a\nb\nc', { stale: true, stamp: STAMP });
  assert.equal(stale, `--- Log trimmed at ${STAMP} (kept last 0 lines) ---\n`);
  // A file that is already nothing but a header is not rewritten again.
  assert.equal(trimmedLogText(stale, { stale: true, stamp: STAMP }), null);
});

test('one write-and-show call files the line by its owner and shows both forms', () => {
  const configDir = tempConfigDir();
  try {
    const { wss, messages } = fakeServer();
    const logs = createLogs({ configDir, wss });
    const pullRun = { jobId: 'p1-pull', direction: 'pull' };
    const pushJob = { id: 'p2-push', direction: 'push' };

    logs.logLine(pullRun, '[Pull] one\n');
    logs.logLine(pushJob, '[Push] raw\n', '[Push] clean\n');
    logs.logLine(null, '[Auth] sign-in failed\n');

    assert.equal(fs.readFileSync(path.join(configDir, 'logs', 'p1-pull.log'), 'utf8'), '[Pull] one\n');
    assert.equal(fs.readFileSync(path.join(configDir, 'logs', 'p2-push.log'), 'utf8'), '[Push] raw\n');
    assert.equal(fs.readFileSync(path.join(configDir, 'logs', 'app.log'), 'utf8'), '[Auth] sign-in failed\n');

    assert.deepEqual(messages.map((m) => [m.type, m.target, m.workflow, m.textRaw, m.textClean]), [
      ['log', 'p1-pull', 'pull', '[Pull] one\n', '[Pull] one\n'],
      ['log', 'p2-push', 'push', '[Push] raw\n', '[Push] clean\n'],
      ['log', 'app', null, '[Auth] sign-in failed\n', '[Auth] sign-in failed\n']
    ]);
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('the trim touches the files that are over a limit and reports the header to their readers', () => {
  const configDir = tempConfigDir();
  try {
    const { wss, messages } = fakeServer();
    const logs = createLogs({ configDir, wss });
    const big = Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n');
    logs.logLine({ jobId: 'big', direction: 'pull' }, big);
    logs.logLine({ jobId: 'small', direction: 'pull' }, 'a\nb');
    messages.length = 0;

    const trimmed = logs.trimLogs({ maxLines: 20 });
    assert.deepEqual(trimmed, [path.join(configDir, 'logs', 'big.log')]);
    const out = fs.readFileSync(path.join(configDir, 'logs', 'big.log'), 'utf8').split('\n');
    assert.match(out[0], /^--- Log trimmed at .* \(kept last 1 lines\) ---$/);
    assert.equal(out[out.length - 1], 'line 29');
    assert.equal(fs.readFileSync(path.join(configDir, 'logs', 'small.log'), 'utf8'), 'a\nb');
    // The header reaches the browser watching that job, and nothing else does.
    assert.equal(messages.length, 1);
    assert.equal(messages[0].target, 'big');
    assert.match(messages[0].textRaw, /^--- Log trimmed at /);
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('a file from an earlier process is trimmed without being announced to a reader that cannot be named', () => {
  const configDir = tempConfigDir();
  try {
    const { wss, messages } = fakeServer();
    const logs = createLogs({ configDir, wss });
    const old = path.join(configDir, 'logs', 'from-before.log');
    fs.writeFileSync(old, Array.from({ length: 10 }, (_, i) => `line ${i}`).join('\n'));
    // A file nothing has written since the process started: its target is
    // unknown here, so it is trimmed on disk and no live header is sent.
    assert.deepEqual(logs.trimLogs({ maxLines: 5 }), [old]);
    assert.match(fs.readFileSync(old, 'utf8'), /^--- Log trimmed at /);
    assert.equal(messages.length, 0);
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

test('a log written by no job of this app is still trimmed by its age', () => {
  const configDir = tempConfigDir();
  try {
    const { wss } = fakeServer();
    const logs = createLogs({ configDir, wss });
    const file = path.join(configDir, 'logs', 'stale.log');
    fs.writeFileSync(file, 'old line\n');
    const later = Date.now() + 91 * 24 * 60 * 60 * 1000;
    logs.trimLogs({ maxLines: DEFAULT_MAX_LINES, maxAgeDays: 90, now: later });
    assert.equal(fs.readFileSync(file, 'utf8'), `--- Log trimmed at ${trimStamp(later)} (kept last 0 lines) ---\n`);
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
});

// The clean view is what the log drawer loads. A run blocked before transfer
// writes one [Storage] or [HostKey] line and nothing else; dropping it there
// left the job's log showing "No log lines yet" for a failed run.
test('the clean log keeps the lines the app writes itself', () => {
  const text = [
    '[Storage] Sync blocked before transfer: The local root /local-pull is not writable.',
    '[HostKey] Sync blocked before transfer: the host key of sftp has not been confirmed yet',
    '[Safety] Refusing to mirror into an empty folder.',
    '[0] mirror -c /remote /local-pull',
    'some unrelated lftp chatter',
    '[Storage] 45% done 3.2MiB/s'
  ].join('\n');
  const cleaned = filterLogText(text, 1);
  assert.match(cleaned, /\[Storage\] Sync blocked before transfer/);
  assert.match(cleaned, /\[HostKey\] Sync blocked before transfer/);
  assert.match(cleaned, /\[Safety\]/);
  assert.doesNotMatch(cleaned, /\[0\] mirror/);
  assert.doesNotMatch(cleaned, /unrelated lftp chatter/);
  assert.doesNotMatch(cleaned, /45% done/);
});

// lftp's "To be removed" count reads as a threat when --delete is off; the run
// log follows it with what actually happened.
test('a "To be removed" line without --delete is explained as kept', () => {
  const { explainMirrorRemovalLine } = require('../../lib/logs.js');
  const line = 'To be removed: 0 directories, 22 files, 0 symlinks';
  assert.equal(
    explainMirrorRemovalLine(line, { direction: 'pull' }),
    '[Info] Nothing was deleted. 0 directories, 22 files, 0 symlinks are in the local folder but no longer on the remote; they were kept because "Delete target files" is off for this job.'
  );
  assert.match(explainMirrorRemovalLine(line, { direction: 'push' }), /in the remote destination but no longer in the local source/);
  assert.match(explainMirrorRemovalLine(line, { direction: 'pull', dryRun: true }), /^\[Info\] Dry run: .*Nothing was changed\.$/);
  assert.match(explainMirrorRemovalLine(line, { direction: 'pull', deleteEnabled: true }), /listed for removal/);
});

test('other mirror lines and an all-zero count get no explanation', () => {
  const { explainMirrorRemovalLine } = require('../../lib/logs.js');
  assert.equal(explainMirrorRemovalLine('To be removed: 0 directories, 0 files, 0 symlinks', { direction: 'pull' }), null);
  assert.equal(explainMirrorRemovalLine('Removed: 0 directories, 3 files, 0 symlinks', { direction: 'pull' }), null);
  assert.equal(explainMirrorRemovalLine('New: 4 files, 0 symlinks', { direction: 'pull' }), null);
});
