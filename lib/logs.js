'use strict';
// The log files and the live broadcast. The runner (lib/runs.js), the
// explorer transfers (lib/explorer.js), the notifications (lib/notify.js)
// and the routes in server.js all write log lines and push messages to the
// connected browsers; this module is the one place that owns both, so no
// require cycle grows between them. server.js creates the instance once,
// with the config directory and the WebSocket server, and hands the same
// appendLog()/logLine()/broadcast() to every side.
//
// One file per job (4.3): <config>/logs/<job id>.log, plus <config>/logs/app.log
// for the lines that belong to no job at all (a failed sign-in, a settings
// save, the connection-level cooldown notice). A line's owner is passed to
// every writer as { jobId, direction } - a run record or a job's run config is
// one - so a line can never land in another job's file. The two direction
// logs (push-sync.log, pull-sync.log) are no longer written: they stay on disk
// untouched for an installation that predates this, and nothing reads them.
//
// The pure text helpers below it (masking, filtering, formatting, trimming)
// are plain exports: they serve the log stream and the notifications alike
// and depend on no state.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

// Strips trailing `ch` characters in linear time. `str.replace(/\/+$/, '')`
// retries the match from every position, so a value of thousands of slashes
// followed by another character takes quadratic time (a ReDoS).
function trimTrailing(str, ch) {
  let end = str.length;
  while (end > 0 && str[end - 1] === ch) end--;
  return str.slice(0, end);
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// lftp echoes the full command it just ran back to stdout whenever
// cmd:interactive is set (which the main sync paths always do), including
// "open -u \"login,pass\"" with the real password in plaintext. This strips
// any of the given secret values out of arbitrary output text before it's
// ever logged or broadcast, regardless of log level - 'dummy' is the
// placeholder used for key-based auth and is never actually secret.
function maskSecrets(text, secrets) {
  let masked = text;
  for (const secret of secrets) {
    if (secret && secret !== 'dummy') {
      masked = masked.replace(new RegExp(escapeRegExp(secret), 'g'), '***');
    }
  }
  return masked;
}

// Optional, opt-in redaction for exported/downloaded logs (never applied to
// the live GUI stream or the on-disk file, which stay full-fidelity for the
// account's own debugging - see maskSecrets for the always-on password case).
// Host/username aren't secrets on their own, but a user sharing a log
// snippet publicly (a support forum, a GitHub issue) may not want their
// seedbox host/account exposed. Redacts every stored connection's
// host/login, so a connection that no job uses any more gets covered too.
function redactIdentifiers(text, fullConfig) {
  let redacted = text;
  const hosts = new Set();
  const logins = new Set();
  (fullConfig.connections || []).forEach((c) => {
    if (c.host) hosts.add(c.host);
    if (c.login) logins.add(c.login);
  });
  for (const host of hosts) {
    redacted = redacted.replace(new RegExp(escapeRegExp(host), 'g'), '[host]');
  }
  for (const login of logins) {
    redacted = redacted.replace(new RegExp(escapeRegExp(login), 'g'), '[user]');
  }
  return redacted;
}

function formatBytes(bytes) {
  if (isNaN(bytes) || bytes <= 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

function filterLogText(text, logLevel) {
  if (logLevel === 3) {
    return text;
  }
  if (logLevel === 2) {
    return text;
  }

  // lftp runs under a pty and repositions the cursor with carriage returns, so
  // one "line" of output routinely carries several unrelated segments - a live
  // progress bar and, appended after it, the mirror summary. Splitting on \r as
  // well as \n is what makes those segments individually classifiable; treating
  // a \r anywhere as proof of progress spam discarded the summary lines with it.
  const lines = text.split(/\r\n|[\r\n]/);
  const filteredLines = lines.filter(line => {
    const trimmed = line.trim();
    if (!trimmed) return false;

    // lftp's end-of-transfer byte accounting - the single most useful line in
    // the whole log. Checked before the speed filters below, since it carries
    // an average rate ("... in 458 seconds (4.14 MiB/s)") that reads as
    // progress spam to them.
    if (/\bbytes transferred\b/i.test(trimmed)) {
      return true;
    }

    if (trimmed.includes('%')) return false;
    if (/eta:/i.test(trimmed)) return false;
    if (/\b\d+(\.\d+)?[BKMGT]\/s\b/.test(trimmed)) return false;
    if (/\b\d+(\.\d+)?\s?[BKMGT]iB\/s\b/.test(trimmed)) return false;

    if (/copied:|moved:|transferring|failed|error|total:|skip/i.test(trimmed)) {
      return true;
    }

    // lftp's own mirror completion summary (e.g. "New: 1 file, 0 symlinks",
    // "To be removed: 1 directory, 1 file, 0 symlinks") - meaningful
    // what-changed signal that would otherwise be dropped as unrecognized text.
    if (/^(new|removed|to be removed|modified):/i.test(trimmed)) {
      return true;
    }

    // Every line the app writes itself opens with a [Tag] ([Storage],
    // [HostKey], [Safety], ...). Those are the lines that say why a run did
    // not happen, so the clean view must never be the one place they vanish.
    // A letter-initial tag, so lftp's numbered job lines ("[0] mirror ...")
    // are not caught by it.
    if (/^\[[A-Za-z][A-Za-z]*\]/.test(trimmed)) {
      return true;
    }

    if (trimmed.includes('====') || trimmed.includes('Sync started') || trimmed.includes('Sync completed') || trimmed.includes('Sync finished') || trimmed.includes('[Info]') || trimmed.includes('[Checking]') || trimmed.includes('[System]') || trimmed.includes('[Explorer]') || trimmed.includes('[Permissions]') || trimmed.includes('[Cooldown]') || trimmed.includes('[Queue]') || trimmed.includes('[Notifications]')) {
      return true;
    }

    return false;
  });

  if (filteredLines.length === 0) return null;
  return filteredLines.join('\n') + '\n';
}

// lftp's mirror ends with "To be removed: 0 directories, 22 files, 0
// symlinks" when it runs without --delete: a count of what --delete would have
// removed, of which nothing was. Read cold it says the opposite, so the run
// log follows it with what it means for this job. Returns the sentence, or
// null for any other line.
function explainMirrorRemovalLine(line, { direction, deleteEnabled = false, dryRun = false } = {}) {
  const match = /(?:^|\s)To be removed:\s*(.+?)\s*$/.exec(String(line || ''));
  if (!match) return null;
  const counts = match[1];
  if (!/[1-9]/.test(counts)) return null;
  const where = direction === 'push'
    ? 'in the remote destination but no longer in the local source'
    : 'in the local folder but no longer on the remote';
  if (dryRun) {
    return `[Info] Dry run: ${counts} are ${where}. Nothing was changed.`;
  }
  if (deleteEnabled) {
    return `[Info] ${counts} are ${where} and are listed for removal by "Delete target files".`;
  }
  return `[Info] Nothing was deleted. ${counts} are ${where}; they were kept because "Delete target files" is off for this job.`;
}

// The target of a line that belongs to no job: a failed sign-in, a settings
// save, the connection-level cooldown notice, a watcher refusing a folder.
const APP_TARGET = 'app';
const DEFAULT_MAX_LINES = 5000;
// The counts the history keeps, applied to log files: an installation that
// has been running for a year should not hold a year of every job's output.
const LOG_MAX_AGE_DAYS = 90;
const LOG_TRIM_INTERVAL_MS = 24 * 60 * 60 * 1000;
// A trim leaves this much room under the limit, so it does not run again on
// the next line written.
const LOG_TRIM_HEADROOM = 500;

// The log a line belongs to: the job id of its owner - a run record carries
// `jobId`, a job's run config carries `id` - the target string itself, or
// `app` when it belongs to no job. A direction is not a target: with one file
// per job there is no push or pull log to write to any more, so a caller that
// still has only a direction lands in the app log and says so, rather than
// quietly bringing a direction log back.
function logTargetOf(owner) {
  if (owner === undefined || owner === null) return APP_TARGET;
  if (typeof owner === 'string') {
    if (owner === '' || owner === 'push' || owner === 'pull') {
      if (owner === 'push' || owner === 'pull') {
        console.warn(`[Logs] A line was logged for the ${owner} direction rather than a job: it goes to the app log.`);
      }
      return APP_TARGET;
    }
    return owner;
  }
  if (typeof owner === 'object') {
    const id = owner.jobId || owner.id;
    if (typeof id === 'string' && id !== '') return id;
  }
  return APP_TARGET;
}

// The direction a line belongs to, for the consumers that colour by it. Never
// what decides the file.
function logDirectionOf(owner) {
  const direction = owner && typeof owner === 'object' ? owner.direction : null;
  return direction === 'push' || direction === 'pull' ? direction : null;
}

// A target's file name. A job id reaches this from a client (the config API
// takes the id as posted), so it is sanitised the way lib/ssh.js names a
// connection's directory: a safe id keeps its name, anything else - including
// one long enough to overrun a file name - gets a readable stem and a short
// hash so no two ids can share a file.
function logFileStem(target) {
  const name = target === undefined || target === null ? '' : String(target);
  const safe = name.replace(/[^A-Za-z0-9._-]/g, '_');
  const usable = safe !== '' && safe !== '.' && safe !== '..' && !/^\.+$/.test(safe);
  if (usable && safe === name && safe.length <= 40) return safe;
  const suffix = crypto.createHash('sha256').update(name).digest('hex').slice(0, 8);
  return `${safe.slice(0, 40) || 'job'}-${suffix}`;
}

function trimHeader(stamp, kept) {
  return `--- Log trimmed at ${stamp} (kept last ${kept} lines) ---`;
}

function trimStamp(now) {
  return new Date(now).toISOString().replace('T', ' ').substring(0, 19);
}

function isTrimHeader(line) {
  return typeof line === 'string' && line.startsWith('--- Log trimmed at ');
}

// Pure: what a log file holds once the limits are applied, or null when it
// needs no trimming.
//
// The count limit keeps the last `maxLines - 500` lines, under a header that
// says so. The age limit keeps the header alone: a log line carries no
// timestamp of its own (the file is what has one), so the file's last write
// is the only age there is - a job that has not written a line for the age
// limit has nothing in this file that the history has not kept instead.
function trimmedLogText(text, { maxLines = DEFAULT_MAX_LINES, stale = false, stamp = trimStamp(Date.now()) } = {}) {
  const source = text === undefined || text === null ? '' : String(text);
  const lines = source.split('\n');
  if (stale) {
    if (lines.length <= 2 && isTrimHeader(lines[0])) return null;
    return `${trimHeader(stamp, 0)}\n`;
  }
  if (lines.length <= maxLines) return null;
  const kept = Math.max(1, maxLines - LOG_TRIM_HEADROOM);
  return `${trimHeader(stamp, kept)}\n${lines.slice(-kept).join('\n')}`;
}

// One instance per app: the log file per job under <config>/logs, the append
// that writes them, the live broadcast, and the trim that keeps them bounded
// (count and age, applied at startup and on a daily timer - the history's own
// limits, applied to text instead of entries).
function createLogs({ configDir, wss }) {
  const logsDir = path.join(configDir, 'logs');
  // The file name of every target this process has written, so a live trim
  // header can be sent to the browsers watching that job. A file left by an
  // earlier process is unknown until something writes to it again; the
  // browsers get its trimmed content on their next read instead.
  const targetsByFile = new Map();

  function ensureLogsDir() {
    try {
      fs.mkdirSync(logsDir, { recursive: true });
    } catch (err) {
      console.error(`Error creating the log directory ${logsDir}:`, err);
    }
  }

  function logFileFor(owner) {
    const target = logTargetOf(owner);
    const file = path.join(logsDir, `${logFileStem(target)}.log`);
    targetsByFile.set(`${logFileStem(target)}.log`, target);
    return file;
  }

  // Append log helper
  function appendLog(owner, text) {
    const logFile = logFileFor(owner);
    try {
      fs.appendFileSync(logFile, text);
    } catch (err) {
      console.error(`Error appending to the log of ${logTargetOf(owner)}:`, err);
    }
  }

  // Broadcast helper for WS clients
  function broadcast(data) {
    const message = typeof data === 'string' ? data : JSON.stringify(data);
    wss.clients.forEach(client => {
      if (client.readyState === WebSocket.OPEN) {
        client.send(message);
      }
    });
  }

  // One line both written and shown: the file gets `text`, the browsers get
  // `text` raw and `clean` filtered (the log level's own filtering happens at
  // the call site, which is the only place that knows the level).
  function logLine(owner, text, clean = text) {
    appendLog(owner, text);
    broadcast({
      type: 'log',
      target: logTargetOf(owner),
      workflow: logDirectionOf(owner),
      textRaw: text,
      textClean: clean
    });
  }

  // The count and age limits, over every file in the log directory. Returns
  // the files it rewrote.
  function trimLogs({ maxLines = DEFAULT_MAX_LINES, maxAgeDays = LOG_MAX_AGE_DAYS, now = Date.now() } = {}) {
    let names;
    try {
      names = fs.readdirSync(logsDir);
    } catch (err) {
      if (err.code !== 'ENOENT') console.error(`Error reading the log directory ${logsDir}:`, err);
      return [];
    }
    const stamped = trimStamp(now);
    const trimmed = [];
    for (const name of names) {
      if (!name.endsWith('.log')) continue;
      const file = path.join(logsDir, name);
      try {
        const stat = fs.statSync(file);
        if (!stat.isFile()) continue;
        const text = fs.readFileSync(file, 'utf8');
        const stale = now - stat.mtimeMs > maxAgeDays * 24 * 60 * 60 * 1000;
        const next = trimmedLogText(text, { maxLines, stale, stamp: stamped });
        if (next === null) continue;
        fs.writeFileSync(file, next);
        trimmed.push(file);
        const target = targetsByFile.get(name);
        if (target !== undefined) {
          const header = `${next.split('\n')[0]}\n`;
          broadcast({ type: 'log', target, workflow: null, textRaw: header, textClean: header });
        }
      } catch (err) {
        console.error(`Error trimming ${file}:`, err);
      }
    }
    return trimmed;
  }

  ensureLogsDir();

  return { logFileFor, appendLog, logLine, broadcast, trimLogs, ensureLogsDir };
}

module.exports = {
  trimTrailing, escapeRegExp, maskSecrets, redactIdentifiers, formatBytes, filterLogText, explainMirrorRemovalLine,
  logTargetOf, logDirectionOf, logFileStem, trimmedLogText, trimStamp, createLogs,
  APP_TARGET, DEFAULT_MAX_LINES, LOG_MAX_AGE_DAYS, LOG_TRIM_INTERVAL_MS
};
