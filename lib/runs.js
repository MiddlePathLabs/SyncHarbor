'use strict';
// Run records: what the app knows about a sync while it runs, one live
// record per job, keyed by the job's id. This is the second step of taking
// the shared mutable state off a dozen module-level variables (finding A35):
// after 1.3 there were exactly two records, one per direction; 2.2 keys the
// same map per job, so several jobs run at once and each keeps its own
// state, its own tag and its own guard view.
//
// The record is plain data. The runner, the guard tick and the endpoints in
// server.js read and write it; jobsStatus() in the entry is the one place
// that turns the records into the per-job status objects the API and the
// WebSocket send, so the two can never disagree about a field again
// (finding A16).
//
// A record's frozen `config` is the job-shaped run config of lib/migrate.js's
// jobRunConfig(): the connection's fields with the job's own `direction`,
// `source`, `target` and behaviour over them, plus the globals a run reads.
//
// createRunner() below moves the runner and the run guard in: everything
// server.js used to interleave between its routes. The entry wires it with
// the pieces that stay there (the job resolver and the run config builder,
// the per-job status builder, the log/broadcast pair, the SSH and run-tag
// helpers, the scheduler's watcher) and with the progress parser from
// lib/explorer.js, so the runner, the routes and the broadcast never require
// each other in a circle.

const fs = require('fs');
const { spawn } = require('child_process');
const { syncScript, preCheckScript, remoteListingVerifyScript, cleanupScript, escapeLftpArg, CLEANUP_DIR_PRESENT_MARKER } = require('./lftp-script');
const { maskSecrets, filterLogText, explainMirrorRemovalLine } = require('./logs');
const { createDryRunPlan, describeDryRunPlan } = require('./dry-run');
const { readSecret } = require('./secrets');
const { readProcTable, getDescendantPids, signalTree, signalProcs, getNetworkBytes, coveringMountPoint } = require('./proc');
const { fixOwnershipAndPermissions, checkOwnershipCapability } = require('./ownership');
const { resolveAllowedLocalPath, checkLocalPathReadiness, localFolderForJob } = require('./local-paths');
const { parseRemoteListingProbe, remoteListingDirectories, inspectRemoteListing, preCheckProgress, describePreCheckTimeout } = require('./remote-listing');

const SYNC_DIRECTIONS = ['push', 'pull'];

// One record per job. `job.id` keys the map the record lives in; the tag
// (1.6) is the per-execution identity that shows up in /proc and in the run's
// script.
function newSyncRun(job) {
  return {
    id: job.id,
    jobId: job.id,
    direction: job.direction,
    // The job's connection, for the checks that group runs by it: the
    // per-connection run limit and the cooldown (2.6, 2.8).
    connectionId: job.connectionId || null,

    // The job's config as this run started it, frozen: the connection's
    // fields with this job's folders and behaviour over them
    // (jobRunConfig in lib/migrate.js). Set when the run starts; the run
    // keeps it even if the job is edited or deleted meanwhile.
    config: null,

    // What the API and the WebSocket report.
    isSyncing: false,
    status: 'idle',
    pausedAt: null,
    activeProcess: null,
    startTime: null,
    lastCompleted: null,

    // What the run ended as, and how much it moved: set when it ends
    // (the outcome model of 2.3; bytes are lftp's own accounting).
    outcome: null,
    bytes: 0,

    // Transfer accounting: lftp's own figure, with the container-wide
    // /proc/net/dev counters as the fallback for the runs lftp reports
    // nothing for (see the close handler).
    startBytes: null,

    // Why the close handler ran the way it did.
    abortedByUser: false,
    timedOut: false,
    spawnFailed: false,
    storageChecking: false,

    // Set when the SIGTERM shutdown path has already recorded this run as
    // interrupted: the close handler then stays out of the way, because the
    // shutdown path has both recorded the outcome and started the run's
    // bounded cleanup itself.
    interrupted: false,

    // The former run-guard fields: process tracking, the wall-clock limit and
    // the wedge state.
    // This run's process tag: `r17` while the run is live or anything of it
    // may still be watched, with the directory its lftp-r17/ssh-r17 symlinks
    // live in. The guard and the health check match a run's processes by it;
    // null once nothing of the run is left. A tag still set when a new run of
    // the direction begins is reused (a retry, or a start before the guard
    // tick retired it).
    tag: null,
    tagDir: null,
    tracked: new Map(),   // pid -> start time of every process seen in a run
    ignored: new Set(),   // `${pid}:${start}` released by a manual reset
    live: [],
    runStartedAt: null,
    lastTickAt: null,
    overdue: false,
    killStage: null,
    killAt: 0,
    skipLogged: false,
    wedged: null
  };
}

// The runs map for a stored job list: one record per job, keyed by job id
// (first one wins for a hand-edited file with duplicate ids, the same rule
// the profile translation applies). Called without jobs - the way the health
// classifier's unit tests build their records - the two direction stand-ins
// make the same two-record map the app kept before jobs existed.
function createRuns(jobs) {
  const runs = new Map();
  const list = Array.isArray(jobs) ? jobs : SYNC_DIRECTIONS.map((direction) => ({ id: direction, direction }));
  const seen = new Set();
  for (const job of list) {
    if (!job || typeof job !== 'object' || !job.id || seen.has(job.id)) continue;
    if (job.direction !== 'push' && job.direction !== 'pull') continue;
    seen.add(job.id);
    runs.set(job.id, newSyncRun(job));
  }
  return runs;
}

// Brings the runs map to the stored job list: a job that appeared gets its
// record, and a job that went away loses its record once nothing of it is
// left - a run in flight keeps its record (and its tag) until it has ended,
// so the guard still watches it to the exit.
function syncRunsToJobs(runs, jobs) {
  const present = new Set();
  for (const job of Array.isArray(jobs) ? jobs : []) {
    if (!job || typeof job !== 'object' || !job.id || present.has(job.id)) continue;
    if (job.direction !== 'push' && job.direction !== 'pull') continue;
    present.add(job.id);
    if (!runs.has(job.id)) runs.set(job.id, newSyncRun(job));
  }
  for (const [id, run] of runs) {
    if (!present.has(id) && !run.isSyncing && run.live.length === 0 && !run.tag) runs.delete(id);
  }
}

// The durable half of "a run still marked running" (2.4): the runs map lives
// in memory, so the only way the next process can learn a run was in flight
// when this one died is a file. One entry per job (a job runs one run at a
// time), written when a run starts and removed on every path that ends it; a
// leftover entry at boot is a run the app never saw end, which the boot marks
// `interrupted`. The file holds job ids, tags and timestamps only - no
// credentials - and is written through a temp file and a rename, so a crash
// mid-write cannot leave it half of an object.
function createInFlightStore({ file }) {
  let entries = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) entries = parsed;
    else if (fs.existsSync(file)) console.error('[Startup] The in-flight run file does not hold an object; assuming no run was in flight.');
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.error(`[Startup] Could not read the in-flight run file (${err.message}); assuming no run was in flight.`);
    }
  }

  function write() {
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(entries), { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  }

  return {
    // Called the moment a run's record says it is running, so a crash any
    // time after this leaves the job's entry behind.
    started(run) {
      entries[run.jobId] = {
        jobId: run.jobId,
        direction: run.direction,
        tag: run.tag || null,
        startedAt: run.startTime ? run.startTime.toISOString() : null
      };
      write();
    },
    // Called on every path that ends a run (the close handler, a failed
    // pre-check, a spawn failure) and by the SIGTERM shutdown path.
    ended(run) {
      if (!(run.jobId in entries)) return;
      delete entries[run.jobId];
      write();
    },
    // The boot half: everything left over is a run that never ended. Taking
    // them clears the file, so a second boot cannot record them twice.
    takeAll() {
      const out = Object.values(entries);
      if (out.length) {
        entries = {};
        write();
      }
      return out;
    }
  };
}

// The records of one direction, in insertion order. The surfaces that still
// speak directions (the direction log files, the guard snapshot, the
// explorer's transfer lists) read the direction through these.
function directionRuns(runs, direction) {
  const out = [];
  for (const run of runs.values()) {
    if (run.direction === direction) out.push(run);
  }
  return out;
}

// Why the health endpoint (/api/health, read by the image's HEALTHCHECK)
// would answer 503: a wedged or overdue run, more than one lftp carrying the
// run's tag, or the run's ssh processes outliving every lftp. That last
// reason is why ssh runs tagged at all (finding A10): an orphaned connection
// holding a process slot is otherwise invisible. Both inputs are plain data -
// the runs map and one pass over /proc - so the unit tests can feed a table
// directly instead of waiting for the situation inside a container.
function healthReasons(runs, table, maxRuntimeMinutes) {
  const reasons = [];
  for (const run of runs.values()) {
    const wf = run.direction;
    if (run.wedged) reasons.push(`${wf} sync is wedged: ${run.wedged.detail}`);
    else if (run.overdue) reasons.push(`${wf} sync has run longer than ${maxRuntimeMinutes} minutes`);
    // A run is one lftp. More than one carrying its tag means runs are piling
    // up; its ssh processes outliving every lftp means they are stuck. The
    // tag is retired only once nothing of the run is left, so a leftover of
    // an earlier run is still counted under the tag it made live.
    let lftps = 0;
    let sshs = 0;
    if (run.tag) {
      for (const p of table.values()) {
        if (p.state === 'Z') continue;
        if (p.comm === `lftp-${run.tag}`) lftps++;
        else if (p.comm === `ssh-${run.tag}`) sshs++;
      }
    }
    if (lftps > 1) reasons.push(`${lftps} ${wf} lftp processes are alive (expected at most 1)`);
    if (lftps === 0 && sshs > 0) reasons.push(`${sshs} ${wf} ssh processes are alive with no lftp left`);
  }
  return { healthy: reasons.length === 0, reasons };
}

function workflowLabel(workflow) {
  return workflow === 'push' ? 'Push' : 'Pull';
}

// When `quit` runs while any transfer job is still alive, lftp prints this and
// forks itself into the background to finish the work. The parent then exits 0
// while the real transfer carries on in a process we no longer own — so a close
// handler that trusts the exit code reports success for a run it stopped
// watching, at whatever percentage it happened to reach.
//
// Every transfer script now runs `wait all` before `quit`, which should stop
// this happening at all. This is the backstop: if a detach ever does occur, the
// run must not be reported as a success, because we genuinely do not know how it
// ended. Same family as the `script`-exits-0-on-SIGTERM trap.
const LFTP_DETACH_MARKER = /Moving to background to complete transfers/i;

function detachedToBackground(output) {
  return LFTP_DETACH_MARKER.test(output || '');
}

// ---------------------------------------------------------- the outcome model
//
// A run ends as success, no change, skipped (with a reason), failed (with a
// category), cancelled or interrupted. The category comes from what lftp
// reported, not from the exit code alone: lftp exits 0 when mirror fails on
// a file, so a nonzero "N errors detected" count, or a login that never
// succeeded, fails the run whatever the code says (finding A1). A run with
// some files failed is failed with the category partial and a count of the
// files that did not transfer - there is no separate partial outcome
// (decision from the Phase 0 review).
//
// A failed mv with no errors-detected count - the stranded-_lftp recovery
// the characterization tests pin - stays a success: lftp reports the failed
// command but not a failed run.

// One failed transfer, as lftp prints it: "mirror: Access failed:
// Permission denied (noperm.txt)". Only the transfer commands count - a
// pull that cannot read one file also fails the chmod and rmdir the script
// runs around the mirror, and lftp counts those as errors too, but they are
// not files that did not transfer. The name in parens is what the count
// counts.
const LFTP_FAILED_FILE_LINE = /^(?:mirror|get|put|pget|rget|rput): (?:Access failed|Login failed|Operation not permitted|No such file or directory)\b[^\r\n]*\([^()]+\)/i;

function countFailedFiles(output) {
  let count = 0;
  for (const line of String(output || '').split(/[\r\n]+/)) {
    if (LFTP_FAILED_FILE_LINE.test(line)) count++;
  }
  return count;
}

// What lftp itself reported about a run. `reported` is true only for the
// reports that the exit code hides - a failed transfer line, a refused
// login - which is what makes an exit-0 run a failure. lftp's own "N errors
// detected" count is NOT one of them: a run that leaves an excluded file
// behind fails the rmdir the script ends with, reports "1 error detected",
// and still moved everything it was asked to. The category also serves runs
// that failed the ordinary way (a nonzero exit, a watchdog stop): auth for
// a refused login, connect for the timeouts and refusals, remote for the
// server refusing an operation, partial when some files did not transfer.
function classifyLftpReport(output) {
  const text = String(output || '');
  if (/Login failed/i.test(text)) {
    return { reported: true, category: 'auth', failedFiles: 0 };
  }
  const failedFiles = countFailedFiles(text);
  if (failedFiles > 0) {
    return { reported: true, category: 'partial', failedFiles };
  }
  if (/timed?[- ]?out|connection (?:refused|reset|closed)|could not connect|no route to host/i.test(text)) {
    return { reported: false, category: 'connect', failedFiles: 0 };
  }
  if (/Access failed|Operation not permitted|No such file or directory/i.test(text)) {
    return { reported: false, category: 'remote', failedFiles: 0 };
  }
  return { reported: false, category: null, failedFiles: 0 };
}

// Parse speed stats from lftp logs
function parseLftpOutput(output) {
  const regex = /(\d+)\s+bytes\s+transferred\s+in\s+([\d.]+)\s+seconds?/gi;
  let match;
  let totalBytes = 0;
  let totalSeconds = 0;

  while ((match = regex.exec(output)) !== null) {
    totalBytes += parseInt(match[1], 10);
    let secs = parseFloat(match[2]);
    if (secs === 0) secs = 1;
    totalSeconds += secs;
  }

  if (totalBytes > 0) {
    const mbps = (totalBytes * 8) / (totalSeconds * 1000000);
    const mb_s = totalBytes / (totalSeconds * 1000000);
    const mib_s = totalBytes / (totalSeconds * 1048576);
    return {
      totalBytes,
      totalSeconds,
      speedMbps: parseFloat(mbps.toFixed(2)),
      speedMBs: parseFloat(mb_s.toFixed(2)),
      speedMiBs: parseFloat(mib_s.toFixed(2))
    };
  }
  return null;
}

// Counts files lftp's `mirror` reports as actually moved in its end-of-run
// summary ("New: 2 files, 0 symlinks" / "Modified: 1 file").
//
// This exists because parseLftpOutput() above can only see transfers that
// produced lftp's "N bytes transferred in S seconds" accounting line, and lftp
// simply doesn't emit that line for small/fast files. A run that successfully
// moved a handful of text files would otherwise be indistinguishable from one
// that moved nothing: no history record, no speed stat, and — the reason this
// was found — no syncSuccess notification, since every one of those is gated
// on the same hasTransfer flag.
//
// Callers must still gate on dry-run separately: `mirror --dry-run` prints the
// same summary describing what it *would* have done.
function countMirroredFiles(output) {
  let count = 0;
  const regex = /^\s*(?:New|Modified):\s+(\d+)\s+files?\b/gim;
  let match;
  while ((match = regex.exec(output)) !== null) {
    count += parseInt(match[1], 10);
  }
  return count;
}

// Extract current speed in real-time from chunks of console output
function extractCurrentSpeed(chunk) {
  // Matches speed indicators in lftp stdout/stderr progress output (e.g. "4.54 MiB/s", "12.3M/s", "120 B/s")
  const regex = /(\d+(?:\.\d+)?)\s*([BKMGTbkmgt])(i?B)?\/s/g;
  let match;
  let lastSpeedMbps = null;

  while ((match = regex.exec(chunk)) !== null) {
    const val = parseFloat(match[1]);
    const unit = match[2].toUpperCase();

    let bytesPerSecond = val;
    if (unit === 'K') bytesPerSecond = val * 1024;
    else if (unit === 'M') bytesPerSecond = val * 1024 * 1024;
    else if (unit === 'G') bytesPerSecond = val * 1024 * 1024 * 1024;
    else if (unit === 'T') bytesPerSecond = val * 1024 * 1024 * 1024 * 1024;

    const mbps = (bytesPerSecond * 8) / 1000000;
    lastSpeedMbps = parseFloat(mbps.toFixed(2));
  }
  return lastSpeedMbps;
}

function validatePushConfig(config) {
  if (!config.host || !config.host.trim()) {
    return { valid: false, error: 'Remote Host is required for transfer.' };
  }
  if (!config.login || !config.login.trim()) {
    return { valid: false, error: 'Login username is required for transfer.' };
  }
  if (!config.source || !config.source.trim()) {
    return { valid: false, error: 'Local source folder is required for Push workflow.' };
  }
  if (!config.target || !config.target.trim()) {
    return { valid: false, error: 'Remote destination folder is required for Push workflow.' };
  }
  return { valid: true };
}

function validatePullConfig(config) {
  if (!config.host || !config.host.trim()) {
    return { valid: false, error: 'Remote Host is required for transfer.' };
  }
  if (!config.login || !config.login.trim()) {
    return { valid: false, error: 'Login username is required for transfer.' };
  }
  if (!config.source || !config.source.trim()) {
    return { valid: false, error: 'Remote source folder is required for Pull workflow.' };
  }
  if (!config.target || !config.target.trim()) {
    return { valid: false, error: 'Local destination folder is required for Pull workflow.' };
  }
  return { valid: true };
}

// ------------------------------------------------- admission: limits and the queue
//
// Beyond one run per job at a time, a run may start only when three caps
// leave room for it (2.6, acceptance 4): the per-connection run limit
// (default 1 - the connection's login and the remote see one run at a
// time), the global run limit, and the ssh process cap. A run reserves
// nsegment x nfile ssh processes (finding A31: that is how many a run
// actually spawns at its peak, 32 by default) against the cap, from the
// moment it is accepted until nothing of it is left, the after-run cleanup
// included - the cleanup talks to the same remote through the same tag.
// Every limit is a setting next to maxLogLines, carried through the
// profile translation layer untouched; 0 means no cap, which is what the
// global limit and the ssh cap default to, so nothing changes for an
// existing install until the owner sets one. A run that does not fit is
// queued, FIFO; head-of-line blocking in one FIFO is the accepted tradeoff
// (a fair-share scheduler is added only if a test shows it is needed).
const DEFAULT_PER_CONNECTION_RUN_LIMIT = 1;

// The limits of a stored config, with the defaults for anything absent or
// not a non-negative integer. Pure, so the unit tests read it directly.
function runLimitsFromConfig(stored) {
  const num = (value, fallback) => {
    const n = parseInt(value, 10);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };
  return {
    perConnection: num(stored && stored.perConnectionRunLimit, DEFAULT_PER_CONNECTION_RUN_LIMIT),
    global: num(stored && stored.globalRunLimit, 0),
    sshCap: num(stored && stored.sshProcessCap, 0)
  };
}

// The admission arithmetic. `running` holds one entry per occupying run -
// its connection and its ssh reservation - and `candidate` the run asking
// in. The two run limits are counted in runs; the ssh cap is counted in
// reserved processes and only refuses when the total would PASS it, so
// reaching the cap exactly still starts. Pure: the unit tests drive it
// without a container.
function admissionDecision({ running, limits }, candidate) {
  if (limits.perConnection > 0) {
    const onConnection = running.filter((r) => r.connectionId === candidate.connectionId).length;
    if (onConnection >= limits.perConnection) {
      return {
        admit: false,
        reason: `the per-connection run limit (${limits.perConnection}) is already held by ${onConnection} run${onConnection === 1 ? '' : 's'} on connection ${candidate.connectionId}`
      };
    }
  }
  if (limits.global > 0 && running.length >= limits.global) {
    return { admit: false, reason: `the global run limit (${limits.global}) is already held` };
  }
  if (limits.sshCap > 0) {
    const reserved = running.reduce((sum, r) => sum + r.sshReserved, 0);
    if (reserved + candidate.sshReserved > limits.sshCap) {
      return {
        admit: false,
        reason: `the ssh process cap (${limits.sshCap}) would be passed (${reserved} reserved, this run reserves ${candidate.sshReserved})`
      };
    }
  }
  return { admit: true, reason: null };
}

// ---------------------------------------------- overlapping paths (2.7)
//
// A run is refused - queued, with the reason - when its source or target
// equals, contains or sits inside a running job's source or target
// (acceptance 5). Two jobs that move the same folders over one connection,
// or that write one local tree from two connections, are two runs stepping
// on each other's files: a move-mode pull renames its remote source out
// from under any other reader, and two mirrors into one local folder race
// on every file.
//
// Paths are compared after normalisation, textually and segment-wise.
// Symlinks on the remote cannot be resolved without a round trip per path
// segment, so the comparison there is textual and documented as such; the
// local side is resolved for real in 3.1, and until then it is the same
// textual rule. On the remote side the <dir>_lftp sibling counts as part
// of the job: that is where a move-mode pull's source lives while the run
// is going.

// One sync path as it is compared: absolute, no trailing or duplicate
// slashes, `.` dropped and `..` resolved textually. Empty and non-string
// paths compare as nothing.
function normalizeSyncPath(p) {
  if (typeof p !== 'string' || p.trim() === '') return null;
  const abs = p.startsWith('/');
  const out = [];
  for (const part of p.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (out.length && out[out.length - 1] !== '..') out.pop();
      else if (!abs) out.push('..');
      continue;
    }
    out.push(part);
  }
  return (abs ? '/' : '') + out.join('/');
}

// Whether `p` is `ancestor` or under it, segment-wise: /a/b is under /a,
// /a/bc is not, and / is under everything absolute.
function pathIsUnder(p, ancestor) {
  if (p === ancestor) return true;
  if (ancestor === '/') return p.startsWith('/');
  return p.startsWith(`${ancestor}/`);
}

// The relation two normalised paths stand in, for the reason's wording:
// 'equal', 'contains' (the first holds the second) or 'inside', or null
// when they are disjoint.
function pathRelation(a, b) {
  if (a === b) return 'equal';
  if (pathIsUnder(b, a)) return 'contains';
  if (pathIsUnder(a, b)) return 'inside';
  return null;
}

// The paths a job's run stands on, by side. The direction says which of
// source/target is which (the migration's inverted names): a pull reads
// its source remotely and writes its target locally, a push the other way
// round. On the remote side the <dir>_lftp sibling belongs to the job too.
function syncPathFootprint(direction, source, target) {
  const remote = normalizeSyncPath(direction === 'pull' ? source : target);
  const local = normalizeSyncPath(direction === 'pull' ? target : source);
  return {
    remote: remote ? [remote, `${remote}_lftp`] : [],
    local: local ? [local] : []
  };
}

// Why the candidate's run must wait behind a running job, or null. The
// local side always compares - every job writes the one filesystem - while
// the remote side only compares on the same connection: the same path on
// two servers is two folders. Pure: the unit tests drive it with job
// descriptors directly.
function overlapBlockReason(candidate, occupiers) {
  const mine = syncPathFootprint(candidate.direction, candidate.source, candidate.target);
  for (const other of occupiers || []) {
    if (!other || other.jobId === candidate.jobId) continue;
    const theirs = syncPathFootprint(other.direction, other.source, other.target);
    const sameConnection = !!candidate.connectionId && candidate.connectionId === other.connectionId;
    for (const side of ['local', 'remote']) {
      if (side === 'remote' && !sameConnection) continue;
      const mySide = side === 'local'
        ? (candidate.direction === 'pull' ? 'target' : 'source')
        : (candidate.direction === 'pull' ? 'source' : 'target');
      for (const a of mine[side]) {
        for (const b of theirs[side]) {
          const relation = pathRelation(a, b);
          if (relation) {
            return `its ${mySide} ${a} overlaps the ${side} folder ${b} of the running job ${other.jobId} (${relation})`;
          }
        }
      }
    }
  }
  return null;
}

// ------------------------------------- the wedge scope (2.9, A9, A38)
//
// A wedge used to halt every automatic sync in the app: one hung mount
// stopped scheduled pushes to a healthy one (A9). It now halts only the
// jobs that share the wedged run's connection, or whose local folder sits
// on the same filesystem as the wedged run's. Which filesystem a folder is
// on is decided from the job's config through /proc/mounts - never from the
// process, and never by touching the mount itself, which on a hung mount
// never answers (A38). The mount comparison is the fallback a job gets when
// its folder is elsewhere: a job that shares neither the storage nor the
// connection is not held at all.

// The local folder a job's run reads or writes on this machine: a pull's
// target, a push's source. `config` is the run's frozen job config (the
// job-shaped one of jobRunConfig), whose `direction` says which side is
// local.
function localFolderOf(config) {
  if (!config) return null;
  const p = config.direction === 'pull' ? config.target : config.source;
  return typeof p === 'string' && p.trim() !== '' ? p : null;
}

// The wedge scope one wedged run casts, and whether a job stands in it.
// Both sides are { connectionId, mount } - the job's mount computed by the
// caller - so this stays pure and the unit tests need no container. A
// missing mount or connection on either side can only narrow the scope, so
// it holds nothing back on its own.
function wedgeScopeHoldsJob(scope, job) {
  if (!scope || !job) return false;
  if (scope.connectionId && job.connectionId && scope.connectionId === job.connectionId) return true;
  return !!(scope.mount && job.mount && scope.mount === job.mount);
}

// -------------------------------------- the connection cooldown (2.8, A8)
//
// After a run fails on its connection - the login refused, the host
// unreachable, the remote refusing an operation - the automatic triggers of
// that connection's jobs back off for 30 minutes instead of hammering the
// host again right away: a failed sync is often a connection-rate soft-ban,
// and retrying immediately only extends it. Manual starts never ask.
//
// The cooldown is per connection (2.8): one sick host says nothing about
// another, and the old per-direction deadlines meant a push that could not
// reach the host said nothing about whether a pull could. It only starts on
// a failure of category connect, auth or remote - the categories that are
// the connection's own - and it now starts from the pull's pre-check too,
// which is where a wrong password or an unreachable host actually shows up
// and where it used to be invisible (finding A8). Retries are bounded: the
// pre-check's own retry counts toward the bound, and once it is spent the
// automatic triggers give up until a run of the connection succeeds again.
const CONNECTION_COOLDOWN_MS = 30 * 60 * 1000;
const CONNECTION_ATTEMPT_BOUND = 3;

// The arithmetic, pure so the unit tests can inject the clock. A failure
// adds its attempts and pushes the deadline out from now; a success clears
// everything; automatic triggers are held while the deadline stands or the
// attempt bound is spent.
function cooldownAfterFailure(state, attempts, now) {
  return { failures: state.failures + (attempts || 1), cooldownUntil: now + CONNECTION_COOLDOWN_MS };
}

function cooldownAfterSuccess() {
  return { failures: 0, cooldownUntil: 0 };
}

function cooldownHoldReason(state, now) {
  if (state.cooldownUntil > now) {
    return `still within post-failure connection cooldown (${Math.ceil((state.cooldownUntil - now) / 60000)} min left)`;
  }
  if (state.failures >= CONNECTION_ATTEMPT_BOUND) {
    return `giving up after ${state.failures} failed connection attempts without a success; start the job manually to try again`;
  }
  return null;
}

// The runner and the run guard. One instance per app; `deps` is what the
// entry keeps: the runs map, the in-flight run store, the job resolver and
// the run-config builder (both read the stored connections and jobs), the
// record a direction's API surface reports, the log/broadcast pair from
// lib/logs.js, the notification dispatch, the history helpers and file, the
// SSH and run-tag helpers, the explorer's progress parser and updater, the
// push watchers the guard stops and resumes while a sync is wedged, the
// boot decision to use /proc/net/dev, and the stored run limits.
function createRunner(deps) {
  const {
    runs,
    inFlight,
    resolveJob, getJobConfig, jobsStatus,
    logLine, broadcast, dispatchNotification,
    history, getAverageSpeed30Days,
    scriptInputs, logThrottleIfActive, sendLftpScriptToPty, sshFor,
    checkHostKey, hostKeyBlockDetail,
    lftpPtyArgsFor, lftpBinFor, beginRunTag, endRunTag,
    parseProgressLine, updateActiveTransfer,
    resumePushWatchers, stopPushWatchers,
    useNetworkStats, getRunLimits
  } = deps;

  // A raw process exit code means nothing to a user reading the sync log - this
  // turns it into the plain-language outcome the code above already computed
  // (isSuccess/hasTransfer), so "finished" always says what actually happened
  // instead of leaving the reader to guess what "Exit code: 0" implies.
  function describeSyncOutcome(isSuccess, hasTransfer, code, wasAborted, wasDetached, timedOut = false, failureDetail = null) {
    if (timedOut) return `Stopped — ran longer than SYNC_MAX_RUNTIME_MINUTES (${SYNC_MAX_RUNTIME_MINUTES})`;
    // `script` exits 0 when SIGTERM'd mid-run, so an aborted sync would otherwise
    // be indistinguishable from a clean success here - check this first.
    if (wasAborted) return 'Aborted by user';
    // Also exits 0. Reporting "exit code 0" as an error would be nonsense, so say
    // what actually happened: we stopped being able to see the transfer.
    if (wasDetached) return 'Outcome unknown — lftp moved the transfer to the background';
    if (!isSuccess) return `Completed with errors${failureDetail ? ` — ${failureDetail}` : ` (exit code ${code})`}`;
    return hasTransfer ? 'Completed successfully' : 'Completed successfully, no changes needed';
  }

  // Every line a run writes to the shared log file carries its job's id and
  // its own run id (the tag), so lines of concurrent runs can be told apart
  // in the one file all jobs still share; 4.3 gives each job a file of its
  // own. The tag is read per line, so the lines before beginRunTag() carry
  // the job id alone. The [DEBUG] script block is the one exception: the
  // snapshot tests slice it out of the log byte for byte.
  function runLogPrefix(run) {
    return `[job ${run.jobId}${run.tag ? ` ${run.tag}` : ''}] `;
  }

  function runLogMark(run) {
    return (text) => {
      if (!text) return text;
      const prefix = runLogPrefix(run);
      return text
        .replace(/([\r\n])(?=[^\r\n])/g, `$1${prefix}`)
        .replace(/^[^\r\n]/, (first) => prefix + first);
    };
  }

  const procKey = (p) => `${p.pid}:${p.start}`;

  // --- Run guard: one sync per workflow, a wall-clock limit, wedge detection ---
  //
  // A push or pull counts as running for as long as ANY process it started is
  // alive - not just until `script` exits. lftp can move itself to the
  // background and let `script` exit 0, and a timed-out pre-check can leave an
  // ssh behind that no signal reaches (a process stuck in uninterruptible I/O,
  // state D, ignores even SIGKILL). Releasing the lock on `script`'s exit is how
  // a hung storage pool turned into 22 piled-up runs in two hours. Ticks that
  // find the previous run alive are skipped; nothing is ever killed to make
  // room for a new run.
  //
  // A run that outlives SYNC_MAX_RUNTIME_MINUTES is stopped (SIGTERM, then
  // SIGKILL). If something still survives SIGKILL in state D, the workflow is
  // marked wedged: scheduled and watcher-triggered syncs stop, the dashboard
  // shows a red banner and a notification goes out. It clears on its own once
  // that process is gone, or by Reset on the dashboard.
  const SYNC_MAX_RUNTIME_MINUTES = (() => {
    const v = parseFloat(process.env.SYNC_MAX_RUNTIME_MINUTES);
    return Number.isFinite(v) && v >= 0 ? v : 240;
  })();
  const SYNC_MAX_RUNTIME_MS = SYNC_MAX_RUNTIME_MINUTES * 60 * 1000;
  const RUN_GUARD_INTERVAL_MS = 5000;
  const RUN_KILL_GRACE_MS = 15000;   // SIGTERM -> SIGKILL
  const RUN_WEDGE_GRACE_MS = 30000;  // SIGKILL -> anything left in state D is wedged
  // The after-run cleanup's own wall-clock limit (2.9, A11): the transfer's
  // timer ends when its process exits, and the cleanup runs against this
  // backstop instead - a backstop over the cleanup's own 45 s kill timer,
  // which settles the ordinary slow case long before this fires.
  const RUN_CLEANUP_LIMIT_MS = 60000;

  // Every live process belonging to one run: the tagged lftp/ssh processes
  // of its current tag, the running `script` wrapper, anything seen in this
  // record's runs before, and all of their descendants. The tracked map is
  // what still finds a leftover of an earlier run: its tag has been retired
  // from the record by then, so nothing names it, but it was tracked while
  // its tag was the live one and stays here until it exits.
  function runProcesses(run, table) {
    const childrenOf = new Map();
    for (const p of table.values()) {
      if (!childrenOf.has(p.ppid)) childrenOf.set(p.ppid, []);
      childrenOf.get(p.ppid).push(p.pid);
    }
    const roots = [];
    const tag = run.tag;
    for (const p of table.values()) {
      if (tag && (p.comm === `lftp-${tag}` || p.comm === `ssh-${tag}`)) roots.push(p.pid);
    }
    if (run.activeProcess && run.activeProcess.pid) roots.push(run.activeProcess.pid);
    for (const [pid, start] of run.tracked) {
      const p = table.get(pid);
      if (p && p.start === start) roots.push(pid);
      else run.tracked.delete(pid);
    }
    const seen = new Map();
    const stack = roots.slice();
    while (stack.length) {
      const pid = stack.pop();
      if (seen.has(pid) || pid === process.pid || pid <= 1) continue;
      const p = table.get(pid);
      if (!p) continue;
      seen.set(pid, p);
      (childrenOf.get(pid) || []).forEach(c => stack.push(c));
    }
    const live = [];
    for (const p of seen.values()) {
      if (p.state === 'Z') continue; // already dead, only waiting to be reaped
      if (run.ignored.has(procKey(p))) continue;
      run.tracked.set(p.pid, p.start);
      live.push(p);
    }
    return live;
  }

  function describeProcs(procs) {
    const shown = procs.slice(0, 4).map(p => `${p.comm} ${p.pid} (${p.state})`).join(', ');
    return procs.length > 4 ? `${shown} and ${procs.length - 4} more` : shown;
  }

  // The scope one wedged run casts, in the terms wedgeScopeHoldsJob reads:
  // its connection, and the filesystem its configured local folder sits on.
  function wedgeScopeOf(run) {
    const local = localFolderOf(run.config);
    return {
      connectionId: run.connectionId || null,
      mount: local ? coveringMountPoint(local) : null
    };
  }

  // A job's standing, in the same terms: its connection and the filesystem
  // its own local folder sits on.
  function jobStanding(job) {
    const local = localFolderOf(getJobConfig(job));
    return {
      connectionId: job.connectionId || null,
      mount: local ? coveringMountPoint(local) : null
    };
  }

  // Whether one wedged run halts this job's automatic triggers (2.9).
  function wedgeAffectsJob(run, job) {
    return wedgeScopeHoldsJob(wedgeScopeOf(run), jobStanding(job));
  }

  // Why this job's automatic triggers are held right now, or null when they
  // are free: the first wedged run whose scope the job stands in. The
  // scheduler's cron callbacks and the push watchers ask this; a manual
  // start never asks.
  function wedgeHoldFor(job) {
    if (!job) return null;
    for (const run of runs.values()) {
      if (!run.wedged) continue;
      if (wedgeAffectsJob(run, job)) {
        const where = run.connectionId && job.connectionId === run.connectionId
          ? `connection ${run.connectionId}`
          : `the local filesystem ${coveringMountPoint(localFolderOf(run.config))}`;
        return `a sync on ${where} is wedged (${run.wedged.detail})`;
      }
    }
    return null;
  }

  // A run guard line (a skipped start, a wedge, a reset) goes to the log of
  // the run it is about: the owner is the run record itself (4.3).
  function guardLog(run, text) {
    const msg = `${text}\n`;
    console.log(text);
    logLine(run, msg);
  }

  // Why a new run of this job must not start right now, or null if it may.
  // The reason is both the manual start endpoint's refusal and the queue's
  // explanation (2.9: a start in this window waits rather than being
  // dropped), so it is worded as what the new run is waiting for.
  function syncBlockReason(run) {
    if (run.wedged) {
      return `${workflowLabel(run.direction)} sync is wedged (${run.wedged.detail}). It resumes once that process is gone, or after Reset on the dashboard.`;
    }
    const live = runProcesses(run, readProcTable());
    if (live.length) {
      return `the previous ${run.direction} sync of job ${run.jobId} is still finishing (${describeProcs(live)})`;
    }
    return null;
  }

  // Logs a skipped start. The workflow log gets the first one of each episode;
  // the container log gets them all.
  function noteSkippedRun(run, reason) {
    if (run.skipLogged) {
      console.log(`[RunGuard] ${reason}`);
      return;
    }
    run.skipLogged = true;
    guardLog(run, `[RunGuard] ${reason}`);
  }

  // --- The queue (2.6, 2.7): a run that does not fit waits ----------------
  //
  // The queue is FIFO and it is one line: while its head cannot start,
  // nothing behind it starts either, even when a later entry would fit a
  // different connection. That head-of-line blocking is the tradeoff the
  // plan accepts; what it buys is that no job can starve another by always
  // arriving first.
  //
  // A queued run holds its job's one-run slot (isSyncing stays true, the
  // status reads "queued"), so a second trigger for the same job while it
  // waits is the usual "already in progress" skip. It reserves nothing yet:
  // no ssh processes, no connection slot, no folders and no in-flight
  // marker, because nothing has touched the remote. A queued run is also
  // outside the run guard's clock - it has no processes to watch and no
  // runtime to bound.
  const runQueue = [];

  // The candidate a job's admission is decided for: its connection, its
  // ssh reservation (nsegment x nfile, the connection's tuning - finding
  // A31) and the folders its run would stand on, in the job's own terms.
  function candidateDescriptor(job) {
    const config = getJobConfig(job);
    return {
      jobId: job.id,
      connectionId: job.connectionId || null,
      direction: job.direction,
      source: config.source,
      target: config.target,
      sshReserved: (parseInt(config.nsegment, 10) || 16) * (parseInt(config.nfile, 10) || 2)
    };
  }

  // The runs an admission decision is made against: every run that holds a
  // connection slot, a global slot, an ssh reservation and its folders -
  // accepted and still running, or winding down through its after-run
  // cleanup, which is why the check reads /proc rather than isSyncing
  // alone, and why the folders are the run's frozen config rather than the
  // job as it may have been edited since. A queued run holds nothing - with
  // one exception (2.9): a run queued behind this job's own winding-down
  // previous run keeps holding everything that previous run still holds,
  // because the start waited for it rather than replacing it.
  function occupyingRuns() {
    const table = readProcTable();
    const out = [];
    for (const run of runs.values()) {
      const live = runProcesses(run, table);
      if (run.status === 'queued') {
        if (live.length === 0) continue;
      } else if (!run.isSyncing && live.length === 0) continue;
      const config = run.config;
      out.push({
        jobId: run.jobId,
        connectionId: run.connectionId,
        direction: run.direction,
        source: config ? config.source : undefined,
        target: config ? config.target : undefined,
        sshReserved: config
          ? (parseInt(config.nsegment, 10) || 16) * (parseInt(config.nfile, 10) || 2)
          : 0
      });
    }
    return out;
  }

  // Why a job's run may not start right now, or null if it may: first the
  // folders it would stand on (2.7), which names the running job it would
  // collide with, then the caps (2.6).
  function admissionBlockReason(job) {
    const candidate = candidateDescriptor(job);
    const running = occupyingRuns();
    const overlap = overlapBlockReason(candidate, running);
    if (overlap) return overlap;
    const decision = admissionDecision({ running, limits: getRunLimits() }, candidate);
    return decision.admit ? null : decision.reason;
  }

  function enqueueRun(job, run, attempt, trigger, reason) {
    run.connectionId = job.connectionId || null;
    run.isSyncing = true;
    run.status = 'queued';
    runQueue.push({ jobId: job.id, attempt, trigger, reason: reason || null });
    const waiting = reason || 'another run is ahead of it in the queue';
    const msg = `[Queue] ${workflowLabel(run.direction)} sync of job ${run.jobId} is waiting: ${waiting}. It starts when its turn comes.\n`;
    console.log(msg.trim());
    logLine(run, runLogMark(run)(msg), msg);
    broadcastSyncStatus();
  }

  // Tries to start as much of the queue as fits, in order. Runs at the end
  // of every guard tick - the tick is what notices a slot has been freed,
  // because a run releases its slots only once nothing of it is left.
  function admitQueuedRuns() {
    while (runQueue.length > 0) {
      const entry = runQueue[0];
      const run = runs.get(entry.jobId);
      const job = resolveJob(entry.jobId);
      if (!run || run.status !== 'queued' || !job) {
        // The job was deleted while its run waited, or the run was resolved
        // some other way. A record that was only ever queued goes back to
        // idle so a later save can reap it; it never started, so there is
        // nothing to record about it.
        runQueue.shift();
        if (run && run.status === 'queued') {
          run.isSyncing = false;
          run.status = 'idle';
        }
        continue;
      }
      // The head also waits for its own job's leftovers (2.9, A12): a run
      // queued behind the previous run's after-run cleanup starts only once
      // that cleanup has exited, so the two never share one tag or one
      // remote folder.
      if (syncBlockReason(run)) break;
      if (admissionBlockReason(job)) break;   // FIFO: the head holds up everything behind it
      runQueue.shift();
      startAcceptedRun(job, run, entry.attempt, entry.trigger);
    }
  }

  function markRunStarted(run) {
    run.runStartedAt = Date.now();
    run.lastTickAt = run.runStartedAt;
    run.overdue = false;
    run.killStage = null;
  }

  // If the `script` wrapper has exited but a stuck grandchild still holds its
  // output pipe open, Node never fires 'close' and the run would stay "running"
  // forever. Closing our end lets the normal completion path run.
  function releaseExitedWrapper(run) {
    const proc = run.activeProcess;
    if (!proc || (proc.exitCode === null && proc.signalCode === null)) return;
    for (const stream of [proc.stdin, proc.stdout, proc.stderr]) {
      if (stream && !stream.destroyed) stream.destroy();
    }
  }

  function markWedged(run, live, stuck) {
    const workflow = run.direction;
    releaseExitedWrapper(run);
    run.wedged = { since: new Date().toISOString(), detail: describeProcs(stuck) };
    const detail = `${describeProcs(stuck)} survived SIGKILL and is stuck in uninterruptible I/O (state D). That usually means the storage under it is hung. Automatic syncs that share its connection or its local filesystem are halted until it is gone or you press Reset on the dashboard.`;
    guardLog(run, `[Watchdog] ${workflowLabel(workflow)} sync is WEDGED: ${detail}`);
    // Only the jobs the wedge can actually stop (2.9): a hang on one mount
    // no longer takes down the watchers of jobs that stand elsewhere.
    stopPushWatchers((job) => wedgeAffectsJob(run, job));
    dispatchNotification('syncStuck', { workflow, connectionId: run.connectionId, jobId: run.jobId, error: `Sync is wedged: ${detail}` });
  }

  function clearWedged(run, how) {
    const workflow = run.direction;
    if (!run.wedged) return;
    run.wedged = null;
    guardLog(run, `[Watchdog] ${workflowLabel(workflow)} sync is no longer wedged (${how}). Automatic syncs resume.`);
    dispatchNotification('syncStuck', { workflow, connectionId: run.connectionId, jobId: run.jobId, error: `No longer wedged (${how}). Automatic syncs resume.` });
    // Every job no wedge holds any more gets its watcher back; a job still
    // inside another wedge's scope stays without one.
    resumePushWatchers((job) => wedgeHoldFor(job) === null);
  }

  // The red banner and the health check both read this. Per direction, read
  // off the records of that direction: the first wedged one, any overdue one,
  // and the first leftover description among them.
  function runGuardSnapshot() {
    const out = { maxRuntimeMinutes: SYNC_MAX_RUNTIME_MINUTES };
    for (const wf of SYNC_DIRECTIONS) {
      let wedged = null;
      let overdue = false;
      let leftover = null;
      for (const run of directionRuns(runs, wf)) {
        if (!wedged && run.wedged) wedged = run.wedged;
        if (run.overdue) overdue = true;
        const lo = run.isSyncing ? [] : run.live;
        if (!leftover && lo.length) leftover = describeProcs(lo);
      }
      out[wf] = { wedged, overdue, leftover };
    }
    return out;
  }

  let lastRunGuardBroadcast = '';
  let healthState = { healthy: true, reasons: [] };

  // The classifier itself (healthReasons above) is fed the runs map and one
  // pass over /proc; this keeps the last answer for /api/health.
  function updateHealth(table) {
    healthState = healthReasons(runs, table, SYNC_MAX_RUNTIME_MINUTES);
  }

  function runGuardTick() {
    const table = readProcTable();
    const now = Date.now();
    for (const run of runs.values()) {
      for (const key of run.ignored) {
        const [pid, start] = key.split(':');
        const p = table.get(parseInt(pid, 10));
        if (!p || p.start !== start || p.state === 'Z') run.ignored.delete(key);
      }

      const live = runProcesses(run, table);
      run.live = live;

      if (!run.isSyncing && live.length === 0) {
        if (run.wedged) clearWedged(run, 'the stuck process has exited');
        run.runStartedAt = null;
        run.overdue = false;
        run.killStage = null;
        run.skipLogged = false;
        // Nothing of the run can exec through its tag directory any more. A
        // run whose processes were released by a manual reset keeps its
        // directory while any of them is alive - see endRunTag.
        if (run.tag && run.ignored.size === 0) endRunTag(run);
        continue;
      }

      // A queued run holds no processes and no runtime of its own (2.6); it
      // is waiting for a slot, and the admission pass at the end of this
      // tick is what moves it on.
      if (run.status === 'queued') continue;

      if (!run.runStartedAt) run.runStartedAt = now;
      // Time spent paused by the user doesn't count against the limit.
      if (run.status === 'paused' && run.lastTickAt) run.runStartedAt += now - run.lastTickAt;
      run.lastTickAt = now;

      // The wall-clock limit that applies is the phase the run is in: the
      // transfer's own limit while the transfer is what is alive, and the
      // cleanup backstop while the after-run cleanup is (2.9, A11 - the
      // transfer's timer ends when its process exits, and the close
      // handler restarts this clock for the cleanup phase).
      const cleaningUp = run.status === 'cleaning up';
      const limitMs = cleaningUp ? RUN_CLEANUP_LIMIT_MS : SYNC_MAX_RUNTIME_MS;
      if (run.wedged || (!cleaningUp && SYNC_MAX_RUNTIME_MS === 0) || run.status === 'paused') continue;
      if (now - run.runStartedAt < limitMs) continue;
      run.overdue = true;

      if (!run.killStage) {
        const wf = run.direction;
        const detail = cleaningUp
          ? `has been cleaning up for over ${RUN_CLEANUP_LIMIT_MS / 1000} seconds; stopping what is left of it.`
          : `has been running for over ${SYNC_MAX_RUNTIME_MINUTES} minutes (SYNC_MAX_RUNTIME_MINUTES); stopping it.`;
        guardLog(run, `[Watchdog] ${workflowLabel(wf)} sync ${detail}`);
        dispatchNotification('syncStuck', { workflow: wf, connectionId: run.connectionId, jobId: run.jobId, error: `Sync ${detail}` });
        if (run.activeProcess) {
          run.abortedByUser = true;
          run.timedOut = true;
        }
        signalProcs(live, 'SIGCONT');
        signalProcs(live, 'SIGTERM');
        run.killStage = 'term';
        run.killAt = now;
      } else if (run.killStage === 'term' && now - run.killAt >= RUN_KILL_GRACE_MS) {
        guardLog(run, `[Watchdog] ${workflowLabel(run.direction)} sync ignored SIGTERM; sending SIGKILL to ${describeProcs(live)}.`);
        signalProcs(live, 'SIGKILL');
        run.killStage = 'kill';
        run.killAt = now;
      } else if (run.killStage === 'kill' && now - run.killAt >= RUN_WEDGE_GRACE_MS) {
        const stuck = live.filter(p => p.state === 'D');
        if (stuck.length) {
          markWedged(run, live, stuck);
        } else {
          signalProcs(live, 'SIGKILL');
          run.killAt = now;
        }
      }
    }

    // The tick is what notices a run has fully finished (its cleanup
    // included), so it is also what admits the queue (2.6).
    admitQueuedRuns();

    updateHealth(table);

    // A guard change (a wedge declared or cleared, an overdue run) is a
    // per-job status change too, so the jobs broadcast goes out beside the
    // guard snapshot: the dashboard's banner and its job rows read the same
    // record and never disagree.
    const snapshot = runGuardSnapshot();
    const serialized = JSON.stringify(snapshot);
    if (serialized !== lastRunGuardBroadcast) {
      lastRunGuardBroadcast = serialized;
      broadcast({ type: 'run_guard', guard: snapshot });
      broadcast({ type: 'status', jobs: jobsStatus() });
    }
  }

  // Manual reset from the dashboard: stop waiting for whatever is alive now.
  // Those processes are left alone (nothing can kill a D-state process) and are
  // just no longer counted; anything a new run starts is watched as usual.
  // Resets the one job's record, which is what the dashboard's one button
  // per job asks for.
  function resetRunGuard(jobId) {
    const run = runs.get(jobId);
    if (!run) return;
    const workflow = run.direction;
    for (const p of runProcesses(run, readProcTable())) {
      if (run.activeProcess && p.pid === run.activeProcess.pid) continue;
      run.ignored.add(procKey(p));
      run.tracked.delete(p.pid);
    }
    run.runStartedAt = null;
    run.overdue = false;
    run.killStage = null;
    run.skipLogged = false;
    releaseExitedWrapper(run);
    if (run.wedged) {
      clearWedged(run, 'reset from the dashboard');
    } else {
      guardLog(run, `[RunGuard] ${workflowLabel(workflow)} run lock of job ${jobId} reset from the dashboard.`);
    }
    runGuardTick();
  }

  // Terminates this run's process tree (script + lftp + any ssh children).
  // If currently paused, the tree is continued first since a stopped process
  // won't act on SIGTERM until resumed. SIGKILL follows after a grace period
  // if it hasn't exited (SIGKILL always takes effect, even while stopped).
  // Nothing but this run's own tree is signalled: with several runs alive at
  // once, cancelling one leaves the others alone (acceptance 10).
  function killSyncProcessTree(run) {
    const proc = run.activeProcess;
    if (!proc || !proc.pid) return;
    // Only the user-facing stop endpoint calls this, so a kill here always means
    // a deliberate abort. The close handler needs to know that: `script` exits 0
    // when SIGTERM'd mid-run, which would otherwise be reported as a clean
    // "Completed successfully" - and an abort is neither a success worth
    // notifying about nor a remote-host failure worth starting a cooldown for.
    run.abortedByUser = true;
    // Include anything of this run's that has left the tree (a lftp that
    // moved itself to the background, an ssh handed to PID 1).
    const tree = [...new Set([
      ...getDescendantPids(proc.pid),
      ...runProcesses(run, readProcTable()).map(p => p.pid)
    ])];
    if (run.status === 'paused') {
      signalTree(tree, 'SIGCONT');
    }
    signalTree(tree, 'SIGTERM');
    setTimeout(() => {
      if (run.activeProcess === proc) {
        signalTree(tree, 'SIGKILL');
      }
    }, 5000);
  }

  // The cooldown state, per connection: the failed-attempt count (for the
  // bound) and the deadline automatic triggers wait out. Keyed by the
  // connection id the run's record carries.
  const cooldowns = new Map();

  function cooldownStateOf(connectionId) {
    let state = cooldowns.get(connectionId);
    if (!state) cooldowns.set(connectionId, state = { failures: 0, cooldownUntil: 0 });
    return state;
  }

  // Starts or extends a connection's cooldown. Only the connection's own
  // failure categories start it: a partial transfer or a timeout the
  // watchdog handled says nothing about the connection's health. `attempts`
  // is how many connection tries the failure cost - a pull's pre-check that
  // retried once inside itself cost two.
  const COOLDOWN_CATEGORIES = new Set(['connect', 'auth', 'remote']);

  function startConnectionCooldown(run, attempts, category) {
    const connectionId = run.connectionId;
    if (!connectionId || !COOLDOWN_CATEGORIES.has(category)) return;
    const state = cooldownStateOf(connectionId);
    cooldowns.set(connectionId, cooldownAfterFailure(state, attempts, Date.now()));
    const msg = `[Cooldown] ${category} failure on connection ${connectionId} — automatic retries of its jobs (scheduler/watcher) paused for 30 minutes to avoid repeatedly hitting the remote host.\n`;
    console.log(msg.trim());
    logLine(run, msg);
    dispatchNotification('cooldownActivated', { workflow: run.direction, connectionId, jobId: run.jobId });
  }

  // A success anywhere on the connection - including a pre-check that
  // listed an empty folder, which is a login that worked - proves the
  // connection healthy and clears both the deadline and the count.
  function clearConnectionCooldown(connectionId) {
    if (!connectionId) return;
    const state = cooldowns.get(connectionId);
    if (state && (state.failures !== 0 || state.cooldownUntil !== 0)) {
      cooldowns.set(connectionId, cooldownAfterSuccess());
    }
  }

  // Why the automatic triggers of a connection are held back right now, or
  // null. Manual starts never ask.
  function connectionTriggerHold(connectionId) {
    if (!connectionId) return null;
    const state = cooldowns.get(connectionId);
    if (!state) return null;
    return cooldownHoldReason(state, Date.now());
  }

  // A spawn() that never produced a process is a problem on THIS machine - no
  // PIDs left, no memory, no file descriptors, binary missing - not the remote
  // host refusing us. It must never start the connection cooldown, or the app
  // locks itself out of a host that was never the problem. EAGAIN in particular
  // is what a container out of process slots returns, and it is explicitly
  // temporary, so it is worth retrying rather than failing the run outright.
  const LOCAL_SPAWN_ERRNOS = new Set(['EAGAIN', 'ENOMEM', 'EMFILE', 'ENFILE', 'ENOENT']);
  const RETRYABLE_SPAWN_ERRNOS = new Set(['EAGAIN', 'ENOMEM', 'EMFILE', 'ENFILE']);

  function isLocalSpawnFailure(err) {
    return !!err && LOCAL_SPAWN_ERRNOS.has(err.code);
  }

  function isRetryableSpawnFailure(err) {
    return !!err && RETRYABLE_SPAWN_ERRNOS.has(err.code);
  }

  // Backoff for retryable spawn failures. Deliberately short and finite: if the
  // container is genuinely out of resources, spinning makes it worse.
  const SPAWN_RETRY_DELAYS_MS = [5000, 15000, 45000];
  // A failed or timed-out remote pre-check is retried once before the pull is
  // reported as failed, so a single dropped connection does not raise an alert.
  const PRECHECK_RETRY_DELAY_MS = 15000;
  const PRECHECK_MAX_RETRIES = 1;
  // The pre-check lists the whole remote tree twice and reads every folder's
  // details, so its length grows with the tree: one fixed 30s budget failed a
  // healthy login on a large library. A probe that prints nothing for
  // PRECHECK_IDLE_MS is hung (lftp streams find output as it goes); the total
  // cap only stops a listing that never ends.
  const PRECHECK_IDLE_MS = 60 * 1000;
  const PRECHECK_TOTAL_MS = 15 * 60 * 1000;

  function describeSpawnFailure(err) {
    if (!isLocalSpawnFailure(err)) return err.message;
    if (err.code === 'ENOENT') {
      return `lftp could not be found in the container (ENOENT). This is a problem with the image, not the remote host.`;
    }
    return `Could not start the transfer — this container is out of local resources (${err.code}), so no new process could be created. This is a local limit, not a problem with the remote host. Check for accumulated processes with: docker exec <container> ps -eo pid,ppid,stat,comm`;
  }

  function broadcastSyncStatus() {
    broadcast({
      type: 'status',
      jobs: jobsStatus()
    });
  }

  // Shared handling for a sync whose process never started. Kept in one place
  // because every job's path must agree on the two things that matter:
  // the run is marked as never-started (so the 'close' event that Node fires
  // straight after 'error' can't run the whole completion path a second time),
  // and the connection cooldown is never touched.
  function handleSyncSpawnFailure(run, err, retry, attempt) {
    // The SIGTERM shutdown path already recorded this run as interrupted and
    // took over what is left to do for it.
    if (run.interrupted) return;
    const workflow = run.direction;
    run.spawnFailed = true;
    run.isSyncing = false;
    run.status = 'idle';
    run.pausedAt = null;
    run.activeProcess = null;
    stopSpeedTicker();
    // No run of this job is in flight from here on; a retry that does start
    // one writes the marker again when it begins.
    inFlight.ended(run);

    if (isRetryableSpawnFailure(err) && attempt < SPAWN_RETRY_DELAYS_MS.length) {
      const delay = SPAWN_RETRY_DELAYS_MS[attempt];
      const retryMsg = `[System] Could not start the ${workflow} sync (${err.code}) — this container has no free process slots. Retrying in ${Math.round(delay / 1000)}s (attempt ${attempt + 2} of ${SPAWN_RETRY_DELAYS_MS.length + 1}).\n`;
      console.warn(retryMsg.trim());
      logLine(run, retryMsg);
      broadcastSyncStatus();
      setTimeout(() => retry(attempt + 1), delay);
      return;
    }

    const detail = describeSpawnFailure(err);
    const failMsg = `[System] ${workflow === 'push' ? 'Push' : 'Pull'} sync could not start: ${detail}\n`;
    console.error(failMsg.trim());
    logLine(run, failMsg);
    dispatchNotification('syncFailure', { workflow, connectionId: run.connectionId, jobId: run.jobId, error: detail });

    run.lastCompleted = {
      timestamp: new Date().toISOString(),
      status: isLocalSpawnFailure(err) ? 'failed (local resources)' : 'failed',
      detail
    };

    // No startConnectionCooldown() on purpose. Nothing ever reached the remote
    // host, so backing off from it would punish the wrong machine - and that is
    // exactly the bug this path was written to fix.
    broadcastSyncStatus();
  }

  let speedTicker = null;
  let lastNetBytes = null;
  let lastSpeedTime = null;

  function directionSyncing(direction) {
    return directionRuns(runs, direction).some(run => run.isSyncing);
  }

  function startSpeedTicker() {
    if (!useNetworkStats) return;
    if (speedTicker) return;

    lastNetBytes = getNetworkBytes();
    lastSpeedTime = Date.now();

    speedTicker = setInterval(() => {
      const now = Date.now();
      const currentNetBytes = getNetworkBytes();
      const durationSec = (now - lastSpeedTime) / 1000;

      // /proc/net/dev counts the whole container - every job at once, the
      // app's own traffic included (A30) - so it is good for exactly one
      // aggregate figure, and that is all it is used for now (2.10): the
      // message type says what it is, while each job's own live speed comes
      // from its lftp output as a current_speed carrying the job's id.
      if (durationSec > 0.1 && (directionSyncing('push') || directionSyncing('pull'))) {
        const diff = Math.max(0, currentNetBytes.txBytes - lastNetBytes.txBytes) +
          Math.max(0, currentNetBytes.rxBytes - lastNetBytes.rxBytes);
        const speedMbps = parseFloat(((diff * 8) / (durationSec * 1000000)).toFixed(2));
        broadcast({ type: 'container_speed', speedMbps });
      }

      lastNetBytes = currentNetBytes;
      lastSpeedTime = now;
    }, 1000);
  }

  function stopSpeedTicker() {
    if (!directionSyncing('push') && !directionSyncing('pull') && speedTicker) {
      clearInterval(speedTicker);
      speedTicker = null;
    }
  }

  // `attempt` is only ever non-zero when handleSyncSpawnFailure re-enters after a
  // transient spawn failure; every ordinary caller (cron, watcher, API) omits it.
  // `trigger` says what started the run - 'manual' (the API's Start button),
  // 'schedule' (the job's cron) or 'watcher' (the job's folder watcher) - and
  // only shapes the log line that opens the run, so the log can be read for
  // what started what (2.5, finding A15). `target` is a job id.
  function runSync(target, attempt = 0, trigger = 'manual') {
    const job = resolveJob(target);
    if (!job) {
      // A cron entry that outlived its job.
      console.log(`[Runner] No job found for "${target}"; nothing to run.`);
      return;
    }
    let run = runs.get(job.id);
    if (!run) {
      run = newSyncRun(job);
      runs.set(job.id, run);
    }
    const direction = job.direction;
    const label = workflowLabel(direction);
    if (run.isSyncing || run.storageChecking) {
      console.log(`[${label}] Sync already in progress. Skipping...`);
      return;
    }
    const blocked = syncBlockReason(run);
    if (blocked) {
      // The job's own run is wedged: nothing of it may start until the
      // stuck process is gone or the guard is reset (a manual start is
      // refused with this reason before it ever reaches here).
      if (run.wedged) {
        noteSkippedRun(run, blocked);
        return;
      }
      // The previous run is still finishing - its after-run cleanup holds
      // the tag and the folders (A12). The start waits for it in the queue
      // (2.9) instead of being dropped: a scheduled tick in this window is
      // delayed rather than skipped, and a manual start is queued.
      enqueueRun(job, run, attempt, trigger, blocked);
      return;
    }
    // Admission (2.6, 2.7): the job's own run slot is free (the two checks
    // above), so what is left is the folders the run would stand on and the
    // caps. A run that does not fit waits in the queue rather than being
    // dropped; while anything is waiting, a new arrival waits behind it, so
    // nothing jumps the line.
    if (runQueue.length === 0) {
      const reason = admissionBlockReason(job);
      if (reason === null) {
        startAcceptedRun(job, run, attempt, trigger);
        return;
      }
      enqueueRun(job, run, attempt, trigger, reason);
      return;
    }
    enqueueRun(job, run, attempt, trigger, null);
  }

  function finishStorageCheck(run) {
    run.storageChecking = false;
    run.isSyncing = false;
    run.status = 'idle';
    run.startTime = null;
  }

  function blockStorageCheck(run, direction, error) {
    finishStorageCheck(run);
    const endedAt = new Date();
    const detail = error || 'The local folder is not ready.';
    const message = `\n[Storage] Sync blocked before transfer: ${detail}\n`;
    logLine(run, message);
    run.outcome = { outcome: 'failed', category: 'local-storage' };
    run.bytes = 0;
    run.lastCompleted = {
      timestamp: endedAt.toISOString(),
      status: 'failed (storage check)',
      outcome: 'failed',
      category: 'local-storage',
      detail
    };
    history.append({
      timestamp: endedAt.toISOString(),
      workflow: direction,
      jobId: run.jobId,
      durationSeconds: 0,
      exitCode: null,
      status: 'failed (storage check)',
      outcome: 'failed',
      category: 'local-storage',
      detail,
      bytesTransferred: 0,
      speedMbps: 0,
      speedMBs: 0
    });
    broadcastSyncStatus();
  }

  // A run whose connection's host key is not settled does not connect at all
  // (4.1). It ends the way a blocked storage check does - a recorded run with
  // its own category, so the job list and the history say why - because the
  // user has to act (confirm the fingerprint, or investigate a changed key)
  // before this can succeed.
  function blockHostKeyCheck(run, direction, detail) {
    finishStorageCheck(run);
    const endedAt = new Date();
    const message = `\n[HostKey] Sync blocked before transfer: ${detail}\n`;
    logLine(run, message);
    run.outcome = { outcome: 'failed', category: 'host-key' };
    run.bytes = 0;
    run.lastCompleted = {
      timestamp: endedAt.toISOString(),
      status: 'failed (host key check)',
      outcome: 'failed',
      category: 'host-key',
      detail
    };
    history.append({
      timestamp: endedAt.toISOString(),
      workflow: direction,
      jobId: run.jobId,
      durationSeconds: 0,
      exitCode: null,
      status: 'failed (host key check)',
      outcome: 'failed',
      category: 'host-key',
      detail,
      bytesTransferred: 0,
      speedMbps: 0,
      speedMBs: 0
    });
    broadcastSyncStatus();
  }

  // The run of a job that has been accepted: its own run slot is free and
  // the caps left room (or it is the front of the queue being admitted by
  // admitQueuedRuns). From here on this is what runSync did before the
  // queue existed.
  function startAcceptedRun(job, run, attempt, trigger, pathChecked = false) {
    const direction = job.direction;
    const label = workflowLabel(direction);
    run.connectionId = job.connectionId || null;
    run.spawnFailed = false;
    // A fresh run of a job whose previous one was recorded as interrupted
    // (at boot, or by the SIGTERM path) starts from a clean record; the flag
    // exists to keep that earlier run's close handler out, not this one's.
    run.interrupted = false;
    const mark = runLogMark(run);

    // The run's config is frozen on the record: a run keeps the job as it
    // was when it started, even if the job is edited or deleted meanwhile.
    const config = getJobConfig(job);
    run.config = config;
    const validation = direction === 'push' ? validatePushConfig(config) : validatePullConfig(config);
    if (!validation.valid) {
      const errorMsg = `\n[Validation Error] ${label} Sync failed to start: ${validation.error}\n`;
      console.error(validation.error);
      logLine(run, mark(errorMsg));
      run.lastCompleted = {
        timestamp: new Date().toISOString(),
        status: 'failed (validation error)'
      };
      broadcastSyncStatus();
      return;
    }

    // A password that names a file is read now, at use time (4.2): the value
    // lftp is offered and the value every log line masks. A file that cannot be
    // read fails the run before it starts - naming the file, never anything it
    // might have held - rather than trying to log in with nothing.
    const secret = readSecret(config.pass);
    if (secret.error) {
      const errorMsg = `\n[Validation Error] ${label} Sync failed to start: ${secret.error}\n`;
      console.error(secret.error);
      logLine(run, mark(errorMsg));
      run.lastCompleted = {
        timestamp: new Date().toISOString(),
        status: 'failed (validation error)'
      };
      broadcastSyncStatus();
      return;
    }

    if (!pathChecked) {
      if (run.storageChecking) return;
      run.storageChecking = true;
      run.isSyncing = true;
      run.status = 'checking storage';
      run.startTime = new Date();
      broadcastSyncStatus();
      resolveAllowedLocalPath(localFolderForJob(config), config.allowedLocalRoots).then(async (result) => {
        if (run.interrupted) return;
        if (!result.allowed) {
          const error = result.error || 'The local folder is outside the configured allowed roots.';
          blockStorageCheck(run, direction, error);
          return;
        }
        const readiness = await checkLocalPathReadiness(result);
        if (run.interrupted) return;
        if (!readiness.ready) {
          blockStorageCheck(run, direction, readiness.error);
          return;
        }
        finishStorageCheck(run);
        const localField = direction === 'pull' ? 'target' : 'source';
        const resolvedJob = { ...job, [localField]: result.realPath };
        // The connection's host key has to be settled before anything connects
        // (4.1): an unconfirmed key is a first contact the user has to approve,
        // and a changed one is refused. A server that cannot be reached at all
        // is not a host-key verdict - the run goes ahead and reports what the
        // connection says, as it did before.
        checkHostKey(config).then((report) => {
          if (run.interrupted) return;
          if (report && (report.state === 'unknown' || report.state === 'changed')) {
            blockHostKeyCheck(run, direction, hostKeyBlockDetail(report));
            return;
          }
          startAcceptedRun(resolvedJob, run, attempt, trigger, true);
        }).catch((err) => {
          if (run.interrupted) return;
          // Nothing could be asked, so nothing is claimed: the run's own login
          // attempt reports the connection problem.
          console.error(`[HostKey] Could not check the host key of ${config.host}: ${err.message}`);
          startAcceptedRun(resolvedJob, run, attempt, trigger, true);
        });
      }).catch((err) => {
        if (run.interrupted) return;
        blockStorageCheck(run, direction, err.message);
      });
      return;
    }

    beginRunTag(run);
    run.isSyncing = true;
    run.status = 'running';
    run.pausedAt = null;
    run.startTime = new Date();
    markRunStarted(run);
    // Durable from here: a crash after this point leaves the job's entry in
    // the in-flight file, and the next boot records the run as interrupted.
    inFlight.started(run);
    if (useNetworkStats) {
      run.startBytes = getNetworkBytes()[direction === 'push' ? 'txBytes' : 'rxBytes'];
    }
    startSpeedTicker();
    broadcastSyncStatus();

    const startMsg = `\n=============================================\n${label} Sync started ${trigger === 'manual' ? 'manually' : `by ${trigger}`} at: ${run.startTime.toLocaleString()}\n=============================================\n`;
    logLine(run, mark(startMsg));

    // A password that names a file was read above, before the run started:
    // this is the value lftp is offered and every log line masks (4.2).
    const pass = secret.value ? escapeLftpArg(secret.value) : (sshFor(config).hasKey ? 'dummy' : '');

    const remoteDir = direction === 'pull' ? (config.source || '/remote-push') : (config.target || '/remote-pull');
    const localDir = direction === 'pull' ? (config.target || '/local-pull') : (config.source || '/local-push');
    const normalizedRemoteDir = remoteDir.replace(/\/+$/, '') || '/';
    const syncSource = direction === 'push' ? localDir : normalizedRemoteDir;
    const syncTarget = direction === 'push' ? remoteDir : localDir;

    if (direction === 'push' && config.dryRun) {
      startMainSync(run, config, pass, syncSource, syncTarget, attempt, trigger);
      return;
    }

    const remoteLabel = direction === 'pull' ? 'source' : 'destination';
    const checkMsg = `[Checking] Verifying the remote ${remoteLabel} listing in ${remoteDir}...\n`;
    logLine(run, mark(checkMsg));

    const runPreCheck = (checkAttempt) => {
      let checkProcess = null;
      let resolved = false;

      const retryPreCheck = (reason) => {
        if (checkAttempt >= PRECHECK_MAX_RETRIES) return false;
        const retryMsg = `[Info] Remote pre-check failed (${reason}). Retrying in ${Math.round(PRECHECK_RETRY_DELAY_MS / 1000)}s.\n`;
        logLine(run, mark(retryMsg));
        setTimeout(() => {
          if (!run.isSyncing) return;
          runPreCheck(checkAttempt + 1);
        }, PRECHECK_RETRY_DELAY_MS);
        return true;
      };

      // One place ends a run that never reached its transfer. Clearing the
      // record's startTime here is what fixes A16: the old hand-built broadcast
      // sent startTime: null while the record kept the run's start Date, so
      // /api/status and the WebSocket's init message disagreed about it until
      // the next run overwrote the field.
      //
      // The run still ends with an outcome (2.3): skipped with a reason when
      // remote folder was empty or its listing was unsafe, failed with a
      // category when the check itself could not run - and either way one
      // line in history.jsonl.
      const failPreCheck = (status, outcome, detail = null) => {
        // The SIGTERM shutdown path already recorded this run as interrupted.
        if (run.interrupted) return;
        const endedAt = new Date();
        const durationSec = run.startTime ? Math.max(0, Math.floor((endedAt - run.startTime) / 1000)) : 0;
        run.isSyncing = false;
        run.status = 'idle';
        run.pausedAt = null;
        run.startTime = null;
        inFlight.ended(run);
        run.outcome = outcome;
        run.bytes = 0;
        run.lastCompleted = {
          timestamp: endedAt.toISOString(),
          status,
          outcome: outcome.outcome,
          ...(outcome.category ? { category: outcome.category } : {}),
          ...(detail ? { detail } : {})
        };
        history.append({
          timestamp: endedAt.toISOString(),
          workflow: direction,
          jobId: run.jobId,
          durationSeconds: durationSec,
          exitCode: null,
          status,
          outcome: outcome.outcome,
          ...(outcome.category ? { category: outcome.category } : {}),
          ...(detail ? { detail } : {}),
          bytesTransferred: 0,
          speedMbps: 0,
          speedMBs: 0
        });
        // The check is where a wrong password or an unreachable host shows
        // up, and its failure used to be invisible to the cooldown (finding
        // A8): one failed login every cron tick, indefinitely. A check
        // failure of the connection's own categories now starts the
        // connection's cooldown, its own retry counted among the attempts;
        // a skipped-empty check is a login that worked, so it clears it.
        if (outcome.outcome === 'failed') {
          startConnectionCooldown(run, checkAttempt + 1, outcome.category);
        } else {
          clearConnectionCooldown(run.connectionId);
        }
        broadcastSyncStatus();
      };

      // What the running probe has printed, for the timeout to report how far
      // it got. Reset by each probe.
      const progressState = { probe: 'first', stdout: '', stderr: '', directoryCount: 0 };
      const checkStartedAt = Date.now();
      let idleTimer = null;
      let totalTimer = null;
      const clearTimers = () => {
        clearTimeout(idleTimer);
        clearTimeout(totalTimer);
      };

      const onTimeout = (reason) => {
        if (resolved) return;
        resolved = true;
        clearTimers();
        // Kill the whole tree, not just lftp: with sftp:connect-program set,
        // lftp drives a real ssh child per connection. Killing the parent alone
        // reparents those to PID 1, where they linger as unreaped processes and
        // eat the very process slots the next sync needs.
        if (checkProcess && checkProcess.pid) signalTree(getDescendantPids(checkProcess.pid), 'SIGKILL');

        const progress = preCheckProgress(progressState);
        const detail = maskSecrets(describePreCheckTimeout({
          reason,
          idleMs: PRECHECK_IDLE_MS,
          totalMs: Date.now() - checkStartedAt,
          progress,
          stderr: progressState.stderr
        }), [pass]);

        if (retryPreCheck(detail)) return;

        logLine(run, mark(`[Error] ${detail}\n`));
        dispatchNotification('syncFailure', { workflow: direction, connectionId: run.connectionId, jobId: run.jobId, error: detail });

        // Entries listed means the login worked and the folder answered: a
        // tree too slow to list is not a connection failure, and must not
        // pause the connection's other jobs for 30 minutes.
        failPreCheck('failed (check timeout)', {
          outcome: 'failed',
          category: progress.loggedIn ? 'remote-listing' : 'connect'
        }, detail);
      };

      const touchProgress = () => {
        if (resolved) return;
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => onTimeout('idle'), PRECHECK_IDLE_MS);
      };
      touchProgress();
      totalTimer = setTimeout(() => onTimeout('total'), PRECHECK_TOTAL_MS);

      const handleCheckError = (err) => {
        clearTimers();
        if (resolved) return;
        resolved = true;

        console.error('Failed to run remote directory pre-check:', err);

        // This is where "spawn lftp EAGAIN" surfaced in the field. It is a local
        // resource failure, so it gets the same honest reporting and retry as a
        // failed sync spawn - and, like that path, never a connection cooldown.
        if (isLocalSpawnFailure(err)) {
          handleSyncSpawnFailure(run, err, (a) => runSync(run.jobId, a, trigger), attempt);
          return;
        }

        const errorMsg = `[Error] Remote listing pre-check failed: ${err.message}\n`;
        logLine(run, mark(errorMsg));
        dispatchNotification('syncFailure', { workflow: direction, connectionId: run.connectionId, jobId: run.jobId, error: err.message });

        failPreCheck('failed (check error)', { outcome: 'failed', category: classifyLftpReport(err.message).category || 'remote-listing' }, `Remote listing pre-check failed: ${err.message}`);
      };

      const handleListingResult = (listing, checkStderr) => {
        clearTimers();
        if (resolved) return;
        resolved = true;

        if (listing.state === 'failed') {
          const safeError = maskSecrets(listing.error, [pass]);
          if (retryPreCheck(safeError)) return;
          const errorMsg = `[Error] Remote listing pre-check failed: ${safeError}\n`;
          logLine(run, mark(errorMsg));
          dispatchNotification('syncFailure', { workflow: direction, connectionId: run.connectionId, jobId: run.jobId, error: safeError });
          failPreCheck('failed (check error)', {
            outcome: 'failed',
            category: classifyLftpReport(`${listing.error}\n${checkStderr}`).category || 'remote-listing'
          }, `Remote listing pre-check failed: ${safeError}`);
          return;
        }

        if (listing.state === 'ambiguous') {
          const errorMsg = `[Safety] Remote listing is ambiguous: ${listing.error} Destructive sync blocked.\n`;
          logLine(run, mark(errorMsg));
          failPreCheck('failed (ambiguous remote listing)', { outcome: 'failed', category: 'remote-listing' }, `Remote listing is ambiguous: ${listing.error}`);
          return;
        }

        if (listing.state === 'empty') {
          if (direction === 'push') {
            const message = `[Safety] Remote destination ${remoteDir} is empty${listing.missing ? ' or missing' : ''}; performing a first copy without source removal or --delete.\n`;
            logLine(run, mark(message));
            startMainSync(run, config, pass, syncSource, syncTarget, attempt, trigger, { firstPushCopy: true });
            return;
          }

          const skipReason = `No non-dot regular files found in remote source ${remoteDir}`;
          const skipMsg = `[Info] Pull Sync skipped: ${skipReason}; local files were preserved.\n`;
          logLine(run, mark(skipMsg));
          const endMsg = `Pull Sync finished at: ${new Date().toLocaleString()} (Skipped - empty)\n=============================================\n`;
          logLine(run, mark(endMsg));
          failPreCheck('success (skipped - empty)', { outcome: 'skipped', reason: 'empty' });
          return;
        }

        startMainSync(run, config, pass, syncSource, syncTarget, attempt, trigger);
      };

      const runProbe = (commands, onClose, { probe: probeName = 'first', directoryCount = 0 } = {}) => {
        const probe = spawn(lftpBinFor(run));
        checkProcess = probe;
        let stdout = '';
        let stderr = '';
        progressState.probe = probeName;
        progressState.directoryCount = directoryCount;
        progressState.stdout = '';
        progressState.stderr = '';
        touchProgress();

        probe.stdout.on('data', (data) => {
          stdout += data.toString();
          progressState.stdout = stdout;
          touchProgress();
        });
        probe.stderr.on('data', (data) => {
          stderr += data.toString();
          progressState.stderr = stderr;
          touchProgress();
        });
        probe.on('error', handleCheckError);
        probe.on('close', (code) => {
          if (resolved) return;
          onClose({ code, stdout, stderr });
        });

        if (probe.stdin) {
          probe.stdin.on('error', (err) => {
            console.error('checkProcess stdin error:', err);
          });
          try {
            probe.stdin.write(commands);
            probe.stdin.end();
          } catch (e) {
            console.error('Error writing to checkProcess stdin:', e);
          }
        }
      };

      const listingInputs = { ...scriptInputs(run, config), remoteDir: normalizedRemoteDir };
      runProbe(preCheckScript(listingInputs), (firstResult) => {
        const first = parseRemoteListingProbe({ ...firstResult, direction, remoteDir: normalizedRemoteDir });
        if (first.state === 'failed' || first.state === 'ambiguous') {
          handleListingResult(first, firstResult.stderr);
          return;
        }

        const listingRoot = first.remoteDir || normalizedRemoteDir;
        const directories = first.state === 'listed'
          ? remoteListingDirectories(first.entries, listingRoot)
          : [];
        const verificationInputs = { ...listingInputs, remoteDir: listingRoot };
        runProbe(remoteListingVerifyScript(verificationInputs, directories), (secondResult) => {
          const listing = inspectRemoteListing({
            first,
            ...secondResult,
            direction,
            remoteDir: listingRoot,
            directories
          });
          handleListingResult(listing, `${firstResult.stderr}\n${secondResult.stderr}`);
        }, { probe: 'verify', directoryCount: directories.length });
      });
    };
    runPreCheck(0);
  }

  // Spawns the pty-wrapped lftp of a run whose go-ahead is already decided,
  // feeds it the script and handles its output and its close. Shared by both
  // directions; everything that differs is `run.direction`, the source and
  // target pair, and which local folder the permissions step walks.
  function startMainSync(run, config, pass, source, target, attempt, trigger, options = {}) {
    const direction = run.direction;
    const mark = runLogMark(run);
    const args = lftpPtyArgsFor(run);
    run.activeProcess = spawn('script', args, { detached: true });
    let processBuffer = '';

    run.activeProcess.on('error', (err) => {
      console.error(`Failed to start ${direction} sync process:`, err);
      // Retries re-enter from the top of runSync, so a pull repeats its remote
      // pre-check rather than reusing a directory listing from before the stall.
      handleSyncSpawnFailure(run, err, (a) => runSync(run.jobId, a, trigger), attempt);
    });

    const inputs = scriptInputs(run, config);
    const syncFlags = options.firstPushCopy ? { ...inputs.flags, syncDelete: false } : inputs.flags;
    const lftpCommands = syncScript({
      ...inputs,
      direction,
      source,
      target,
      removeSourceFiles: !options.firstPushCopy,
      flags: syncFlags
    });
    const removalContext = {
      direction,
      deleteEnabled: !!(syncFlags && syncFlags.syncDelete),
      dryRun: !!(syncFlags && syncFlags.syncDryRun),
      // Only a job set to move removes its source files: a pull with
      // --Move, a push with --Remove-source-files unless this is its first
      // copy (lib/lftp-script.js, syncScript).
      moveSource: inputs.transferMode === 'move' && (direction === 'pull' || !options.firstPushCopy)
    };
    // A dry run's own output, collected into the plan the run log ends with.
    const dryRunPlan = removalContext.dryRun ? createDryRunPlan() : null;
    logThrottleIfActive(run, config, inputs.throttle, mark);

    const logLevel = config.logLevel || 2;
    if (logLevel === 3) {
      const maskedCommands = maskSecrets(lftpCommands, [pass]);
      // Written verbatim, without the run's ids: the snapshot tests slice
      // this block out of the log byte for byte.
      const dbgMsg = `\n[DEBUG] Executing LFTP script:\n-------------------------------------\n${maskedCommands}\n-------------------------------------\n`;
      logLine(run, dbgMsg);
    }

    if (run.activeProcess.stdin) {
      run.activeProcess.stdin.on('error', (err) => {
        console.error(`${direction} activeProcess.stdin error:`, err);
      });
      try {
        sendLftpScriptToPty(run.activeProcess, lftpCommands);
      } catch (e) {
        console.error(`Error writing to ${direction} activeProcess.stdin:`, e);
      }
    }

    // One handler per stream, each with its own partial-line buffer: a chunk can
    // end mid-line, and the rest of that line arrives on the same stream. The
    // file and broadcast copy carries the run's ids on every line; the parser
    // below reads the unmarked text, as lftp wrote it.
    const markOutputStream = () => {
      let atLineStart = true;
      return (text) => {
        const prefix = runLogPrefix(run);
        const body = text.replace(/([\r\n])(?=[^\r\n])/g, `$1${prefix}`);
        const out = atLineStart && body ? prefix + body : body;
        atLineStart = /[\r\n]$/.test(text);
        return out;
      };
    };
    const onOutputData = (partial, markStream) => (data) => {
      const text = data.toString();
      processBuffer += text;

      const marked = markStream(maskSecrets(text, [pass]));
      const cleaned = filterLogText(marked, 1);
      logLine(run, marked, cleaned || '');

      // This run's live speed is its own lftp's figure (2.10, A30), read
      // from the output of this run alone and carrying the job's id, so a
      // speed reading belongs to the job that produced it. The
      // container-wide /proc/net/dev figure the speed ticker broadcasts is
      // separate and labelled as such (container_speed).
      const currentSpeed = extractCurrentSpeed(text);
      if (currentSpeed !== null) {
        broadcast({ type: 'current_speed', workflow: direction, jobId: run.jobId, speedMbps: currentSpeed });
      }

      const lines = (partial.value + text).split(/[\r\n]+/);
      partial.value = lines.pop();
      for (const line of lines) {
        const progress = parseProgressLine(line);
        if (progress) {
          updateActiveTransfer(direction, progress);
        }
        if (dryRunPlan) {
          dryRunPlan.feed(line);
        } else {
          const explanation = explainMirrorRemovalLine(line, removalContext);
          if (explanation) logLine(run, mark(`${explanation}\n`));
        }
      }
    };
    const stdoutPartial = { value: '' };
    const stderrPartial = { value: '' };

    if (run.activeProcess.stdout) {
      run.activeProcess.stdout.on('error', (err) => {
        console.error(`${direction} activeProcess.stdout error:`, err);
      });
      run.activeProcess.stdout.on('data', onOutputData(stdoutPartial, markOutputStream()));
    }

    if (run.activeProcess.stderr) {
      run.activeProcess.stderr.on('error', (err) => {
        console.error(`${direction} activeProcess.stderr error:`, err);
      });
      run.activeProcess.stderr.on('data', onOutputData(stderrPartial, markOutputStream()));
    }

    run.activeProcess.on('close', (code) => {
      // Node emits 'close' after a failed spawn too, carrying the negative errno
      // as the exit code (-11 for EAGAIN). Without this guard that lands in the
      // generic failure branch below and starts a 30-minute cooldown against a
      // remote host the process never even tried to contact.
      if (run.spawnFailed) return;

      // The SIGTERM shutdown path already recorded this run as interrupted,
      // removed its in-flight marker and started this run's bounded cleanup
      // itself; there is no completion left to handle.
      if (run.interrupted) {
        inFlight.ended(run);
        return;
      }

      const endTime = new Date();
      const startedAt = run.startTime;
      run.isSyncing = false;
      run.pausedAt = null;
      // The record keeps no start time once the run is over, so the status
      // broadcast, /api/status and the WebSocket all read the same null.
      run.startTime = null;
      run.activeProcess = null;
      stopSpeedTicker();

      // The run is not reported finished until its after-run cleanup has
      // exited (A12): a pull first reads `cleaning up` - isSyncing is
      // already false, so a start in the window queues behind the cleanup
      // rather than being refused - and the outcome, the history line and
      // the summary all wait for it. The wall-clock timer that bounds the
      // cleanup phase restarts here (A11): the transfer's timer ended with
      // its process. A push and a copying pull (which never renamed
      // anything) have no after-run cleanup and report at once.
      if (direction === 'pull' && inputs.transferMode === 'move') {
        run.status = 'cleaning up';
        markRunStarted(run);
        broadcastSyncStatus();
        cleanupRemotePullDir(run, config, source)
          .then(() => completeRun(code, processBuffer, endTime, startedAt));
        return;
      }
      run.status = 'idle';
      completeRun(code, processBuffer, endTime, startedAt);
    });

    // The completion half of a run whose transfer process has exited and,
    // for a pull, whose after-run cleanup has exited too (2.9, A12): the
    // outcome, the history line, the summary and the permissions step. The
    // status goes back to idle only when the record still reads `cleaning
    // up`: a start that queued in that window owns the record's status from
    // the moment it queued, while everything reported here is this run's.
    function completeRun(code, processBuffer, endTime, startedAt) {
      // The run counts as in flight until its reporting is done, not just
      // until its transfer exited: a crash inside the cleanup window leaves
      // the entry behind, so the next boot records the run as interrupted
      // instead of losing it silently.
      inFlight.ended(run);
      // Back to idle only when the record still reads `cleaning up`: a
      // start that queued in the window owns the record's status from the
      // moment it queued, while everything reported below is this run's.
      if (run.status === 'cleaning up') run.status = 'idle';
      let stats = parseLftpOutput(processBuffer);
      const durationMs = endTime - startedAt;
      const durationSec = Math.floor(durationMs / 1000);

      // lftp omits its byte-accounting line for small/fast transfers, so fall
      // back to mirror's own file-count summary before concluding nothing moved.
      const mirroredFiles = countMirroredFiles(processBuffer);
      let hasTransfer = !config.dryRun && ((stats && stats.totalBytes > 0) || mirroredFiles > 0);

      // The run's bytes and speed are lftp's own accounting (2.3). The old
      // /proc/net/dev override counted the whole container - every concurrent
      // run at once, and the app's own traffic with it (A30) - so it is now
      // only the fallback for the runs lftp reports nothing for: small, fast
      // transfers get no "N bytes transferred" line, and a run that moved
      // files still records something rather than nothing.
      if (!stats && hasTransfer && useNetworkStats && run.startBytes !== null) {
        const endBytes = getNetworkBytes()[direction === 'push' ? 'txBytes' : 'rxBytes'];
        const totalBytesTransferred = Math.max(0, endBytes - run.startBytes);
        if (totalBytesTransferred > 0) {
          const secs = Math.max(1, durationSec);
          stats = {
            totalBytes: totalBytesTransferred,
            totalSeconds: secs,
            speedMbps: parseFloat(((totalBytesTransferred * 8) / (secs * 1000000)).toFixed(2)),
            speedMBs: parseFloat((totalBytesTransferred / (secs * 1000000)).toFixed(2)),
            speedMiBs: parseFloat((totalBytesTransferred / (secs * 1048576)).toFixed(2))
          };
        }
      }

      // hasTransfer can be true off the file-count fallback alone, with no byte
      // accounting behind it - make sure the stats object every downstream
      // consumer dereferences actually exists.
      if (hasTransfer && !stats) {
        stats = { totalBytes: 0, totalSeconds: Math.max(1, durationSec), speedMbps: 0, speedMBs: 0, speedMiBs: 0 };
      }

      const wasAborted = !!run.abortedByUser;
      run.abortedByUser = false;
      // Stopped by the run guard's wall-clock limit, which already logged and
      // notified; recorded as a failure rather than a user abort.
      const timedOut = !!run.timedOut;
      run.timedOut = false;
      // A detach exits 0 while the transfer carries on outside our control, so it
      // must never count as success - see LFTP_DETACH_MARKER.
      const wasDetached = detachedToBackground(processBuffer);
      // What lftp itself reported: "N errors detected" or a refused login
      // fail the run even when lftp exits 0 (A1).
      const report = classifyLftpReport(processBuffer);
      const isSuccess = !wasAborted && !wasDetached && !report.reported &&
        ((code === 0) || (code === 1 && stats && stats.totalBytes > 0));

      // The outcome (2.3): success, no change, failed with a category,
      // cancelled - with the failure's detail phrased from the report rather
      // than an exit code that says nothing.
      let outcome;
      let failureDetail = null;
      if (timedOut) {
        outcome = { outcome: 'failed', category: 'timeout', failedFiles: 0 };
      } else if (wasAborted) {
        outcome = { outcome: 'cancelled', category: null, failedFiles: 0 };
      } else if (wasDetached) {
        outcome = { outcome: 'failed', category: 'unknown', failedFiles: 0 };
      } else if (isSuccess) {
        outcome = { outcome: hasTransfer ? 'success' : 'no change', category: null, failedFiles: 0 };
      } else {
        outcome = { outcome: 'failed', category: report.category || 'unknown', failedFiles: report.failedFiles };
        if (report.category === 'partial') {
          failureDetail = `${report.failedFiles} file${report.failedFiles === 1 ? '' : 's'} did not transfer`;
        } else if (report.category === 'auth') {
          failureDetail = 'login failed';
        } else if (report.category === 'connect') {
          failureDetail = 'the connection timed out or was refused';
        } else if (report.category === 'remote') {
          failureDetail = 'the remote refused an operation';
        }
      }
      run.outcome = outcome;
      run.bytes = hasTransfer && stats ? stats.totalBytes : 0;

      if (wasAborted) {
        // Deliberate user action: not a success to announce, and not a remote-host
        // failure that should trigger the connection cooldown.
        hasTransfer = false;
      } else if (wasDetached) {
        // The remote host is fine - lftp is still talking to it - so no cooldown.
        // Byte totals stop at whatever we last saw, so don't record them as a
        // finished transfer either.
        hasTransfer = false;
        dispatchNotification('syncFailure', { workflow: direction, connectionId: run.connectionId, jobId: run.jobId, error: 'lftp moved the transfer to the background; the sync could not be confirmed as complete.' });
      } else if (isSuccess) {
        clearConnectionCooldown(run.connectionId);
        if (hasTransfer) {
          dispatchNotification('syncSuccess', { workflow: direction, connectionId: run.connectionId, jobId: run.jobId, bytesTransferred: stats.totalBytes, durationSeconds: durationSec });
        }
      } else {
        // Category-gated: only the connection's own failures cool it down
        // (2.8) - a partial transfer or a watchdog timeout does not.
        startConnectionCooldown(run, 1, outcome.category);
        dispatchNotification('syncFailure', { workflow: direction, connectionId: run.connectionId, jobId: run.jobId, error: failureDetail || `lftp exited with code ${code}` });
      }

      // The plan a finished dry run adds up to, in words (lib/dry-run.js).
      const dryRunReport = dryRunPlan && isSuccess && !wasAborted && !wasDetached && dryRunPlan.hasData()
        ? describeDryRunPlan(dryRunPlan, removalContext)
        : null;

      const lastCompleted = {
        timestamp: endTime.toISOString(),
        status: timedOut ? 'failed (timed out)' : wasAborted ? 'aborted'
          : isSuccess ? 'success' : (outcome.category === 'partial' ? 'failed (partial)' : 'failed'),
        outcome: outcome.outcome
      };
      if (dryRunReport) lastCompleted.detail = dryRunReport.short;
      if (outcome.outcome === 'failed') {
        lastCompleted.category = outcome.category;
        if (outcome.failedFiles) lastCompleted.failedFiles = outcome.failedFiles;
      }
      run.lastCompleted = lastCompleted;

      // Every run appends one line to history.jsonl (2.3), including the ones
      // that moved nothing; the fields the average-speed code and the UI's
      // chart read stay in every line.
      history.append({
        timestamp: endTime.toISOString(),
        workflow: direction,
        jobId: run.jobId,
        durationSeconds: durationSec,
        exitCode: code,
        status: lastCompleted.status,
        outcome: outcome.outcome,
        ...(outcome.outcome === 'failed'
          ? { category: outcome.category, ...(outcome.failedFiles ? { failedFiles: outcome.failedFiles } : {}) }
          : {}),
        ...(lastCompleted.detail ? { detail: lastCompleted.detail } : {}),
        bytesTransferred: hasTransfer && stats ? stats.totalBytes : 0,
        speedMbps: hasTransfer && stats ? stats.speedMbps : 0,
        speedMBs: hasTransfer && stats ? stats.speedMBs : 0
      });

      let summaryText;
      if (dryRunReport) {
        summaryText = `\n---------------------------------------------\n` +
                      dryRunReport.lines.map((line) => `${line}\n`).join('') +
                      `---------------------------------------------\n`;
      } else if (hasTransfer) {
        summaryText = `\n---------------------------------------------\n` +
                      `${workflowLabel(direction)} Transfer Summary:\n` +
                      `  Total Transferred: ${(stats.totalBytes / 1000000).toFixed(2)} MB (${(stats.totalBytes / 1048576).toFixed(2)} MiB)\n` +
                      `  Duration: ${stats.totalSeconds} seconds\n` +
                      `  Average Speed: ${stats.speedMbps} Mbps (${stats.speedMBs} MB/s)\n` +
                      `---------------------------------------------\n`;
      } else {
        summaryText = `\n---------------------------------------------\n` +
                      `No files were transferred or speed could not be calculated.\n` +
                      `---------------------------------------------\n`;
      }

      const endMsg = `${summaryText}${workflowLabel(direction)} Sync finished at: ${endTime.toLocaleString()} — ${describeSyncOutcome(isSuccess, hasTransfer, code, wasAborted, wasDetached, timedOut, failureDetail)} (Runtime: ${durationSec}s)\n=============================================\n`;
      logLine(run, mark(endMsg));

      const puid = process.env.PUID || '99';
      const pgid = process.env.PGID || '100';
      const localDir = direction === 'push' ? (config.source || '/local-push') : (config.target || '/local-pull');

      // A dry run moved nothing, so there is nothing to fix: running this step
      // anyway re-owned and re-moded files that were already there (A5). The
      // capability check is bounded (A38), and non-root jobs return before
      // touching the filesystem at all.
      if (config.fixOwnership === true && !config.dryRun && localDir) {
        checkOwnershipCapability(localDir).then((capability) => {
          if (!capability.available) {
            const skipMsg = `[Permissions] Skipping ownership fix: ${capability.reason}\n`;
            logLine(run, mark(skipMsg));
            return;
          }

          const permMsg = `[Permissions] Fixing ownership and permissions in ${localDir}...\n`;
          logLine(run, mark(permMsg));

          fixOwnershipAndPermissions(localDir, puid, pgid, (err) => {
            if (err) {
              const errorMsg = `[Permissions] Error fixing permissions: ${err.message}\n`;
              logLine(run, mark(errorMsg));
            } else {
              const successMsg = `[Permissions] Successfully set owner to ${puid}:${pgid} and permissions to ug+rwX,o+rX.\n`;
              logLine(run, mark(successMsg));
            }
          });
        }).catch((err) => {
          const skipMsg = `[Permissions] Skipping ownership fix: ${err.message}\n`;
          logLine(run, mark(skipMsg));
        });
      }

      broadcastSyncStatus();

      broadcast({
        type: 'history_update',
        history: history.all(),
        pushAverageSpeed30Days: getAverageSpeed30Days('push'),
        pullAverageSpeed30Days: getAverageSpeed30Days('pull')
      });
    }
  }

  // The after-run cleanup belongs to the run that spawned it: it keeps the
  // run's tag, which is why a pull started before the cleanup has exited
  // waits in the queue behind it (the guard still sees its tagged lftp).
  // Returns a promise that settles once the attempt is over - exited, timed
  // out or never spawned - which is what the SIGTERM shutdown path waits for
  // (bounded by the 45 s kill timer below); the close handler waits for it
  // so the run is not reported finished until it has exited (A12).
  function cleanupRemotePullDir(run, config, remoteDir) {
    console.log('[Pull] Starting remote directory cleanup and file reversion...');

    return new Promise((resolveSettled) => {
      const lftpProcess = spawn(lftpBinFor(run));
      let resolved = false;
      const settle = () => {
        if (resolved) return;
        resolved = true;
        clearTimeout(timeoutId);
        resolveSettled();
      };
      const timeoutId = setTimeout(() => {
        if (!resolved) {
          // The whole tree, so its ssh isn't left behind holding a process slot.
          signalTree(getDescendantPids(lftpProcess.pid), 'SIGKILL');
          console.error('[Pull] Remote directory cleanup timed out after 45s.');
          settle();
        }
      }, 45000);

      lftpProcess.on('error', (err) => {
        console.error('[Pull] Remote directory cleanup spawn error:', err);
        settle();
      });

      // The script's own comments (the marker, the dotfile pattern) live with it
      // in lib/lftp-script.js.
      const cmd = cleanupScript({ ...scriptInputs(run, config), remoteDir });

      let stdout = '';
      lftpProcess.stdout.on('data', (data) => {
        stdout += data.toString();
      });

      let stderr = '';
      lftpProcess.stderr.on('data', (data) => {
        stderr += data.toString();
      });

      lftpProcess.on('close', (code) => {
        if (resolved) return;

        if (code !== 0) {
          // lftp echoes the commands it runs, `open -u "login,password"`
          // included, so its stderr goes through the mask like every other
          // line (finding A29, 4.2). The secret is read here rather than taken
          // from the run: this line can fire for a cleanup started by the
          // shutdown path, long after the run's own copy was made.
          const secret = readSecret(config.pass).value;
          const detail = maskSecrets(stderr.trim(), [secret, escapeLftpArg(secret)]);
          console.error('[Pull] Remote directory cleanup failed (exit code:', code, '):', detail);
        } else if (!stdout.includes(CLEANUP_DIR_PRESENT_MARKER)) {
          console.log('[Pull] No temporary _lftp directory on the remote; nothing to clean up.');
        } else {
          console.log('[Pull] Remote directory cleanup and file reversion completed successfully.');
        }
        settle();
      });

      if (lftpProcess.stdin) {
        lftpProcess.stdin.on('error', (err) => {
          console.error('cleanupRemotePullDir stdin error:', err);
        });
        try {
          lftpProcess.stdin.write(cmd);
          lftpProcess.stdin.end();
        } catch (e) {
          console.error('Error writing to cleanupRemotePullDir stdin:', e);
        }
      }
    });
  }

  // The bounded after-run cleanup for a run the SIGTERM shutdown path has
  // recorded as interrupted: the pull's _lftp reversion, with its own 45 s
  // kill timer (cleanupRemotePullDir above). Whatever it does not finish, the
  // next boot's startup reconciliation completes.
  function cleanupAfterInterrupt(run) {
    if (run.direction !== 'pull' || !run.config || run.config.transferMode !== 'move') return Promise.resolve();
    return cleanupRemotePullDir(run, run.config, run.config.source || '/remote-push');
  }

  return {
    runSync, broadcastSyncStatus,
    syncBlockReason, resetRunGuard, runGuardSnapshot, runGuardTick, killSyncProcessTree,
    cleanupAfterInterrupt,
    connectionTriggerHold, wedgeHoldFor, healthSnapshot: () => healthState,
    RUN_GUARD_INTERVAL_MS
  };
}

module.exports = {
  SYNC_DIRECTIONS, newSyncRun, createRuns, createInFlightStore, syncRunsToJobs, directionRuns,
  healthReasons, workflowLabel, detachedToBackground, parseLftpOutput, countMirroredFiles,
  extractCurrentSpeed, classifyLftpReport, countFailedFiles, createRunner,
  runLimitsFromConfig, admissionDecision,
  normalizeSyncPath, pathRelation, syncPathFootprint, overlapBlockReason,
  localFolderOf, wedgeScopeHoldsJob,
  CONNECTION_COOLDOWN_MS, CONNECTION_ATTEMPT_BOUND, cooldownAfterFailure, cooldownAfterSuccess, cooldownHoldReason
};
