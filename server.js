'use strict';
const {
  LFTP_SSH_TRANSFER_OPTS,
  LFTP_SFTP_TRANSFER_SETTINGS,
  escapeLftpArg,
  sanitizeLftpHost,
  hostKeyOptions,
  isFtps,
  connectionProtocol,
  defaultPortFor,
  connectLines,
  throttleLimitBytes,
  isThrottleActive,
  reconcileProbeScript,
  reconcileMoveScript
} = require('./lib/lftp-script');
const { createSsh } = require('./lib/ssh');
const { isTrustedHost, parseAllowedHosts } = require('./lib/host-check');
const { CHANNEL_SECRET_FIELDS, readSecret, resolveChannelSecrets } = require('./lib/secrets');
const {
  createRuns, createInFlightStore, syncRunsToJobs, directionRuns, workflowLabel,
  createRunner, detachedToBackground, runLimitsFromConfig, normalizeSyncPath
} = require('./lib/runs');
const { planReconciliation, parseReconcileProbe } = require('./lib/reconcile');
const { createConfigStore, deepFreeze } = require('./lib/config');
const {
  migrateConfig, migrateConfigFile, jobRunConfig, deriveJobEnabled, normalizeJobName
} = require('./lib/migrate');
const { nextCronDate } = require('./lib/cron-next');
const {
  createLogs, trimTrailing, maskSecrets, redactIdentifiers, filterLogText,
  APP_TARGET, LOG_TRIM_INTERVAL_MS
} = require('./lib/logs');
const { ownershipRuntimeCapability, checkOwnershipCapability } = require('./lib/ownership');
const { createHistory } = require('./lib/history');
const {
  getDescendantPids, signalTree, resumeSyncProcessTree, getNetworkBytes
} = require('./lib/proc');
const { createNotify } = require('./lib/notify');
const { createAuth } = require('./lib/auth');
const { createExplorer } = require('./lib/explorer');
const {
  DEFAULT_ALLOWED_LOCAL_ROOTS,
  DEFAULT_PATH_CHECK_TIMEOUT_MS,
  normalizeAllowedLocalRoots,
  resolveAllowedLocalPath,
  resolveExplorerPath,
  validateJobLocalPaths,
  validateLocalPathLexically,
  applyLocalPathPolicy,
  applySentinelEnv,
  localFolderForJob,
  checkLocalPathFilesystemType
} = require('./lib/local-paths');
const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const cron = require('node-cron');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const helmet = require('helmet');
const chokidar = require('chokidar');
const crypto = require('crypto');
const net = require('net');
const rateLimit = require('express-rate-limit');

// Core application and server initialization
const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({
  server,
  verifyClient: (info, callback) => {
    // Reject cross-site WebSocket handshakes (a malicious page on another origin
    // opening a WS connection here to piggyback on a logged-in browser's cookies,
    // or — when authEnabled is off — simply connecting from anywhere on the
    // internet). Browsers always send an Origin header for WS handshakes; only
    // skip this check for non-browser clients that omit it entirely.
    if (isCrossOriginRequest(info.req)) {
      return callback(false, 403, 'Forbidden: origin mismatch');
    }

    const currentConfig = getConfig();
    if (!currentConfig.authEnabled) {
      return isAllowedWithoutAuth(info.req) ? callback(true) : callback(false, 403, 'Forbidden: set a password first');
    }

    const cookieHeader = info.req.headers.cookie || '';
    const token = auth.parseCookie(cookieHeader, 'lftp_session');
    const username = auth.verifyToken(token);

    if (username && username === currentConfig.authUser) {
      return callback(true);
    }

    callback(false, 401, 'Unauthorized');
  }
});

const PORT = process.env.PORT || 9342;
const CONFIG_DIR = process.env.CONFIG_DIR || path.join(__dirname, 'config');
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');
const HISTORY_FILE = path.join(CONFIG_DIR, 'history.json');
const HISTORY_JSONL_FILE = path.join(CONFIG_DIR, 'history.jsonl');
const IN_FLIGHT_FILE = path.join(CONFIG_DIR, 'runs-in-flight.json');

// Ensure directories and default files exist
if (!fs.existsSync(CONFIG_DIR)) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
}

// The globals a fresh install starts from. The connection and job a fresh
// install gets are built by the boot migration (lib/migrate.js's
// flatToProfile path), whose own fallbacks carry the empty host and the
// default folders, so they are not repeated here.
const defaultConfig = {
  maxLogLines: 5000,
  logLevel: 2,
  averageSpeedDays: 7,
  // Concurrency limits (2.6). The per-connection run limit defaults to 1;
  // 0 on the others means no cap, which is what they default to.
  perConnectionRunLimit: 1,
  globalRunLimit: 0,
  sshProcessCap: 0,
  allowedLocalRoots: structuredClone(DEFAULT_ALLOWED_LOCAL_ROOTS),
  authEnabled: false,
  authUser: '',
  authPass: '',
  mfaEnabled: false,
  mfaSecret: ''
};

// config.json holds the session-signing key, the MFA secret, and every profile's
// plaintext SFTP password, so it must not be world-readable: /config is normally
// a bind-mounted host directory (e.g. Unraid appdata) that other containers or
// local users can read, and sessionSecret alone is enough to forge an admin
// session cookie. Created 0600, and existing installs are tightened on boot.
if (!fs.existsSync(CONFIG_FILE)) {
  const freshConfig = migrateConfig(defaultConfig);
  for (const job of freshConfig.jobs || []) job.fixOwnership = false;
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(freshConfig, null, 2), { mode: 0o600 });
} else {
  try {
    fs.chmodSync(CONFIG_FILE, 0o600);
  } catch (err) {
    console.error('Could not restrict permissions on config file:', err.message);
  }
}

if (!fs.existsSync(HISTORY_FILE)) {
  fs.writeFileSync(HISTORY_FILE, JSON.stringify([], null, 2));
}

// history.jsonl, one line per run (decision 3). The legacy history.json is
// read once, to carry its entries into what /api/history serves, and never
// written again; the count and age limits are applied here at startup and
// daily (lib/history.js).
const history = createHistory({ legacyFile: HISTORY_FILE, jsonlFile: HISTORY_JSONL_FILE });

// Which jobs had a run in flight when the previous process died (2.4): the
// runs map is memory, so this small file is what a restart learns it from.
// Entries appear when a run starts and go when it ends; a leftover at boot is
// recorded as an interrupted run (lib/runs.js).
const inFlight = createInFlightStore({ file: IN_FLIGHT_FILE });

// The config is read once, here, and kept in memory for the process's
// lifetime: getConfig() serves the frozen cache and saveConfig() is the only
// thing that changes it (lib/config.js). A hand edit of config.json while
// the app runs is picked up at the next restart - the lockout procedure in
// the README already stops the container first.
//
// Before the store caches anything, config.json becomes the connections and
// jobs schema (2.1): whatever it holds today — profiles, or the flat layout
// older still — is backed up and translated once (lib/migrate.js), and the
// result is handed to the store as its initialConfig so the new shape reaches
// the disk through the store's one atomic write path.
const migratedConfig = migrateConfigFile({ configFile: CONFIG_FILE, historyFile: HISTORY_FILE });
const configStore = createConfigStore({
  configFile: CONFIG_FILE,
  defaults: defaultConfig,
  initialConfig: migratedConfig
});

// The mount sentinels the environment sets (LOCAL_PULL_SENTINEL,
// LOCAL_PUSH_SENTINEL) go into the stored roots before anything checks a
// path, so the first boot-time storage check already uses them. A bad value
// stops the app here, with the reason, rather than leaving a share unguarded.
{
  let sentinelEnv;
  try {
    sentinelEnv = applySentinelEnv(configStore.getConfig().allowedLocalRoots);
  } catch (err) {
    console.error(`[Storage] ${err.message}`);
    process.exit(1);
  }
  for (const { name, root } of sentinelEnv.missing) {
    console.warn(`[Storage] ${name} is set, but ${root} is not one of the allowed local roots in config.json, so it guards nothing.`);
  }
  if (sentinelEnv.changed) {
    const draft = structuredClone(configStore.getConfig());
    draft.allowedLocalRoots = sentinelEnv.roots;
    configStore.saveConfig(draft);
  }
  for (const { name, root, sentinel } of sentinelEnv.applied) {
    console.log(sentinel
      ? `[Storage] ${root} is guarded by the sentinel ${sentinel} (${name}).`
      : `[Storage] ${root} has no sentinel (${name} is empty).`);
  }
}

// Old config files can already contain job folders outside the new default
// roots. Keep their settings for repair, but disable their triggers before
// the scheduler sees them and make the reason visible in the saved config.
const bootPathConfig = structuredClone(configStore.getConfig());
const bootPathPolicy = applyLocalPathPolicy(bootPathConfig);
if (bootPathPolicy.changed) configStore.saveConfig(bootPathConfig);
for (const blocked of bootPathPolicy.blocked) {
  console.warn(`[Storage] Disabled job ${blocked.jobId}: ${blocked.reason}`);
}

// The API speaks the stored schema (2.11): connections and jobs, honestly,
// with no profile shape re-derived anywhere. getConfig() is the store's own
// frozen cache; every save goes through saveConfig() below, which keeps the
// runs map and the per-job triggers in step with what was written.
const getConfig = () => configStore.getConfig();

// The one save path: mutate a clone of the stored config, persist it
// atomically, then bring the runs map to the new job set and rebuild
// exactly the jobs that changed - an untouched job keeps its cron entry and
// its watcher, and a run of it that is in flight keeps running (2.5).
const saveConfig = (mutate) => {
  const before = configStore.getConfig();
  const draft = structuredClone(before);
  mutate(draft);
  const saved = configStore.saveConfig(draft);
  if (saved) {
    const after = configStore.getConfig();
    // The job set a save produces (same ids for edited jobs, new ids for new
    // ones) is what the runs map holds records for.
    syncRunsToJobs(runs, after.jobs);
    rebuildChangedJobs(before, after);
    broadcast({ type: 'config_update' });
  }
  return saved;
};

// --- SSH key material and tagged binaries, kept off the /config share ---
//
// Every lftp connection starts an ssh that opens a private key and a
// known_hosts. With those under /config, every sync (and every pull
// pre-check) reads files on whatever /config is mounted from - on Unraid
// often a ZFS dataset, and in the field a ZFS panic first hit exactly such an
// ssh opening a file under /config. Keep this: each connection's own files are
// copied into the container's own filesystem (<runtime dir>/conn/<connection>,
// 700/600) at boot, after a key is generated and after a host key is
// confirmed, and ssh is pointed at the copies. Nothing writes known_hosts
// during a run any more (4.1): a host key is confirmed once, by the user.
//
// lib/ssh.js owns the per-connection paths, the runtime copies, key
// generation, and reading the server's host key for a confirmation.
const SSH_RUNTIME_DIR = process.env.SSH_RUNTIME_DIR || '/tmp/lftp';
const SSH_AUTHORIZED_KEYS_TEMP = path.join(CONFIG_DIR, 'authorized_keys.temp');
const ssh = createSsh({ configDir: CONFIG_DIR, runtimeDir: SSH_RUNTIME_DIR, log: console });

// What the scripts of one connection read: its own key (when it has one) and
// its own known_hosts. A run config carries the connection id; an id the
// store has never seen still gets a state, so a listing cannot fall back to
// another connection's material.
function sshFor(config) {
  const connectionId = config && config.connectionId !== undefined && config.connectionId !== null
    ? config.connectionId
    : '';
  return ssh.stateFor(connectionId);
}

// The connection a settings-form request names. The SSH endpoints take one
// from the client; a request without one is a bad request, not a guess.
function connectionByIdOf(connectionId) {
  if (typeof connectionId !== 'string' || connectionId === '') return null;
  return (configStore.getConfig().connections || []).find((c) => c && c.id === connectionId) || null;
}

// The host key check a run does before it starts, and the one the settings
// drawer's "check" button does: what the server presents, against what this
// connection has stored. Returns the state ('confirmed', 'unknown', 'changed',
// 'error') and the fingerprints, never a secret.
function hostKeyReport(connection, connectionId) {
  const host = connection && connection.host ? sanitizeLftpHost(connection.host) : '';
  const port = parseInt(connection && connection.port, 10) || 22;
  if (!host) {
    return Promise.resolve({
      state: 'error', host, port, hostField: '', stored: [], presented: [],
      error: 'The connection has no host address to check.'
    });
  }
  return ssh.checkHostKey(connectionId, host, port);
}

// What a run is told when its connection's host key is not settled: the
// fingerprints, so the line in the log is enough to verify one out of band.
function hostKeyBlockDetail(report) {
  const presented = (report.presented || []).map((entry) => `${entry.fingerprint} (${entry.keyType})`).join(', ');
  if (report.state === 'changed') {
    const stored = (report.stored || []).map((entry) => `${entry.fingerprint} (${entry.keyType})`).join(', ');
    return `the host key of ${report.hostField} has changed. Stored: ${stored || 'nothing'}. Presented: ${presented || 'nothing'}. ` +
      'Refusing to connect; if the change is expected, confirm the new key in the connection settings.';
  }
  if (report.state === 'unknown') {
    return `the host key of ${report.hostField} has not been confirmed yet. Presented: ${presented || 'nothing'}. ` +
      'Confirm its fingerprint in the connection settings before this connection runs.';
  }
  return `the host key of ${report.hostField || 'the remote host'} could not be read: ${report.error || 'no answer'}.`;
}

// Every process a sync starts is launched through a symlink that names its
// run: lftp-r17, ssh-r17. The kernel names a process after the file it was
// started from and truncates that name to 15 characters, so the tag is short;
// it is unique to the run, so "more than one lftp for one run" is a countable
// thing and a leftover process of an earlier run cannot hide behind the
// current one's name. The names show in /proc/<pid>/stat for as long as the
// process lives - even after lftp moves itself to the background or its
// parent is gone and it has been handed to PID 1. That is what lets the run
// guard below see a previous sync that is still alive, which is how 22 runs
// could pile up in two hours before. The sync, pre-check and cleanup scripts
// point sftp:connect-program at the tagged ssh for password logins too, so
// their ssh children carry the name (finding A10); only the Explorer and
// one-off handlers stay untagged.
const RUN_TAG_DIR = path.join(SSH_RUNTIME_DIR, 'bin');
let runTagsReady = false;
let taggedLftpTarget = null;
let taggedSshTarget = null;
let runTagSeq = 0;

function findExecutable(name) {
  for (const dir of (process.env.PATH || '/usr/local/bin:/usr/bin:/bin').split(':')) {
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch (e) { /* keep looking */ }
  }
  return null;
}

// Prepares the parent directory only; each run gets a subdirectory of its
// own, created by beginRunTag() when the run is committed and removed by
// endRunTag() once nothing of the run is left.
function prepareRunTags() {
  try {
    const lftp = findExecutable('lftp');
    const sshBin = findExecutable('ssh');
    if (!lftp || !sshBin) throw new Error('lftp or ssh not found on PATH');
    // A container restart can leave the last runs' directories behind when
    // /run is not tmpfs, and the sequence restarts along with them.
    fs.rmSync(RUN_TAG_DIR, { recursive: true, force: true });
    fs.mkdirSync(RUN_TAG_DIR, { recursive: true, mode: 0o700 });
    fs.chmodSync(RUN_TAG_DIR, 0o700);
    taggedLftpTarget = lftp;
    taggedSshTarget = sshBin;
    runTagsReady = true;
  } catch (err) {
    runTagsReady = false;
    console.error(`[RunGuard] Could not prepare the run-tag directory (${err.message}); a run's processes will be plain lftp/ssh and overlap detection falls back to the sync's own process tree.`);
  }
}

// Gives the run its tag and the directory its tagged binaries live in.
// Reuses the tag already on the record when there is one: a retry after a
// spawn failure, or the next run of the direction started before the guard
// tick retired the last one's tag - by then nothing of that run is alive, or
// the start would have been refused.
function beginRunTag(run) {
  if (run.tag) return;
  run.tag = `r${++runTagSeq}`;
  run.tagDir = null;
  if (!runTagsReady) return;
  try {
    const dir = path.join(RUN_TAG_DIR, run.tag);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.symlinkSync(taggedLftpTarget, path.join(dir, `lftp-${run.tag}`));
    fs.symlinkSync(taggedSshTarget, path.join(dir, `ssh-${run.tag}`));
    run.tagDir = dir;
  } catch (err) {
    console.error(`[RunGuard] Could not create the tagged links for run ${run.tag} (${err.message}); its processes will be plain lftp/ssh.`);
  }
}

// Retires the tag once no process of the run is left: a symlink is resolved
// at exec time, so nothing may exec through the directory after this, and
// nothing does once the run's processes are all gone. A run whose processes
// were released by a manual reset keeps its directory while any of them is
// still alive, because that lftp can still open a new connection through the
// connect program its script named.
function endRunTag(run) {
  if (!run.tag) return;
  if (run.tagDir) {
    try {
      fs.rmSync(run.tagDir, { recursive: true, force: true });
    } catch (err) {
      console.error(`[RunGuard] Could not remove the tag directory of run ${run.tag}:`, err.message);
    }
  }
  run.tag = null;
  run.tagDir = null;
}

function lftpBinFor(run) {
  return run && run.tagDir ? path.join(run.tagDir, `lftp-${run.tag}`) : 'lftp';
}

function sshBinFor(run) {
  return run && run.tagDir ? path.join(run.tagDir, `ssh-${run.tag}`) : 'ssh';
}

// `script` arguments for running a run's tagged lftp under a pty.
function lftpPtyArgsFor(run) {
  return ['-q', '-e', '-f', '/dev/null', '-c', `stty cols 1000 2>/dev/null; exec ${lftpBinFor(run)}`];
}

// 4.1: the one key and one known_hosts an install had become each
// connection's own copy - once, and only where a connection has none, so a key
// that was already authorized keeps working without being authorized again.
// Then every connection's files are copied into the container's filesystem,
// which is what the scripts read.
ssh.migrateGlobalMaterial(configStore.getConfig().connections);
ssh.refreshAll(configStore.getConfig().connections);
prepareRunTags();

// One run record per job: the state a run of that job is in, what it is
// running, and the run guard's view of its processes, keyed by job id. See
// lib/runs.js.
const runs = createRuns(configStore.getConfig().jobs || []);

// A run target is a job id.
function resolveJob(jobId) {
  return (configStore.getConfig().jobs || []).find((j) => j && j.id === jobId) || null;
}

// The records of one direction, for the surfaces that aggregate them (the
// direction log files and the explorer's transfer lists).
const runsOf = (direction) => directionRuns(runs, direction);

// The job-shaped run config of one job (lib/migrate.js's jobRunConfig),
// frozen on the record when its run starts (lib/runs.js).
const getJobConfig = (job) => deepFreeze(jobRunConfig(configStore.getConfig(), job));

// The next time a job's cron fires, for the job list's "next run" column.
// A watch-only push job has no fixed next run, and neither has a job that
// is not scheduled at all.
function nextRunAtFor(job) {
  if (!job || !job.enabled) return null;
  const isPull = job.direction === 'pull';
  const cronEnabled = isPull ? job.pullCronEnabled : job.pushCronEnabled;
  const schedule = isPull ? job.pullCronSchedule : job.pushCronSchedule;
  if (!cronEnabled || !schedule) return null;
  return nextCronDate(schedule);
}

// The per-job status the API and the WebSocket serve: the stored job with
// its run record's state, its guard view and its next run over it. Built
// from the record, never the other way round, so /api/status and the
// WebSocket's init message cannot disagree about a field (finding A16). A
// queued run reads as queued here, so the job list shows it waiting rather
// than syncing (2.6's recorded gap).
function jobsStatus() {
  return (configStore.getConfig().jobs || [])
    .filter((job) => job && (job.direction === 'push' || job.direction === 'pull'))
    .map((job) => {
      const run = runs.get(job.id);
      return {
        id: job.id,
        connectionId: job.connectionId || null,
        direction: job.direction,
        transferMode: job.transferMode,
        enabled: !!job.enabled,
        source: job.source,
        target: job.target,
        isSyncing: run ? run.isSyncing : false,
        status: run ? run.status : 'idle',
        pausedAt: run ? run.pausedAt : null,
        startTime: run ? run.startTime : null,
        lastCompleted: run ? run.lastCompleted : null,
        wedged: run ? run.wedged : null,
        overdue: run ? run.overdue : false,
        nextRunAt: nextRunAtFor(job)
      };
    });
}

// Network stats tracking state
let useNetworkStats = false;

// Start tracking speed using /proc/net/dev if supported
try {
  const initialStats = getNetworkBytes();
  if (initialStats.rxBytes > 0 || initialStats.txBytes > 0) {
    useNetworkStats = true;
    console.log('[System] Raw network tracking enabled using /proc/net/dev.');
  } else {
    console.log('[System] /proc/net/dev returned zero bytes. Falling back to LFTP transfer logs.');
  }
} catch (e) {
  console.log('[System] /proc/net/dev not readable. Falling back to LFTP transfer logs.');
}

// `script` arguments for running lftp under a pty. The pty starts with no
// size, so lftp assumes 80 columns and shortens every filename in its progress
// lines to "...end-of-name" - which is all the Active Transfers list ever saw.
// A wide pty keeps the full name (and the speed/eta fields after it) intact.
const LFTP_PTY_ARGS = ['-q', '-e', '-f', '/dev/null', '-c', 'stty cols 1000 2>/dev/null; exec lftp'];

// The modules the split made, wired together here in dependency order:
// lib/logs.js owns the log append and the WebSocket broadcast, so the runner,
// the explorer, the notifications and the routes below all write through one
// pair instead of requiring each other in a circle. lib/auth.js and
// lib/notify.js only read the config and log; lib/explorer.js also owns the
// per-file progress machinery the runner feeds; lib/runs.js's createRunner()
// takes what stays in this entry (the config store's readers, the log and
// broadcast pair, the SSH and run-tag helpers, the scheduler's watcher, the
// explorer's progress parser, the boot decision to use /proc/net/dev).
const logs = createLogs({ configDir: CONFIG_DIR, wss });
const { logLine, broadcast, trimLogs, logFileFor } = logs;

// The log files' own limits (4.3): the history's count and age rules, applied
// at startup and daily to every job's log and to the app log. A job's log is
// written only by that job's runs, so nothing else has to trim it.
const trimLogsNow = () => trimLogs({ maxLines: configStore.getConfig().maxLogLines });
trimLogsNow();
setInterval(trimLogsNow, LOG_TRIM_INTERVAL_MS).unref();

const auth = createAuth({ getConfig });
const notify = createNotify({ getConfig, logLine });
const { dispatchNotification } = notify;
const explorer = createExplorer({
  runsOf, logLine, broadcast,
  sshFor,
  scriptInputs, logThrottleIfActive, sendLftpScriptToPty, LFTP_PTY_ARGS,
  detachedToBackground
});
const runner = createRunner({
  runs,
  inFlight,
  resolveJob, getJobConfig, jobsStatus,
  logLine, broadcast, dispatchNotification,
  history, getAverageSpeed30Days,
  scriptInputs, logThrottleIfActive, sendLftpScriptToPty, sshFor,
  // An FTPS connection has no SSH host key to settle; its TLS certificate is
  // checked by lftp itself when it logs in. null lets the run go ahead.
  checkHostKey: (config) => (config && isFtps(config.protocol)
    ? Promise.resolve(null)
    : hostKeyReport(config, config && config.connectionId)),
  hostKeyBlockDetail,
  lftpPtyArgsFor, lftpBinFor, beginRunTag, endRunTag,
  parseProgressLine: explorer.parseProgressLine, updateActiveTransfer: explorer.updateActiveTransfer,
  resumePushWatchers, stopPushWatchers,
  useNetworkStats,
  // The stored run limits (2.6), read from the store the runner never owns.
  getRunLimits: () => runLimitsFromConfig(configStore.getConfig())
});

// The 1-second live-transfer broadcast (lib/explorer.js) and the run guard's
// 5-second tick (lib/runs.js) run for the app's whole lifetime.
setInterval(explorer.transferTick, 1000);
setInterval(runner.runGuardTick, runner.RUN_GUARD_INTERVAL_MS);

let cronJobs = new Map();   // job id -> cron task
// One watcher per enabled push job with a watch on (2.5): job id -> state.
// The profile era's direction-level watcher watched only the active
// profile's push folder; a job's own folder is what its watcher watches now.
const pushWatchers = new Map();

try {
  // Each job's record starts from the newest history entry that is its own.
  // Entries from before jobs existed carry a workflow but no jobId; the
  // first stored job of that direction claims those, which is the closest
  // any job can come to owning a run nothing recorded an owner for.
  const historyOnStart = getHistory();
  const legacyOf = (direction) => historyOnStart.find((r) =>
    (r.workflow === direction || (direction === 'pull' && !r.workflow)) && !r.jobId);
  const claimedLegacy = new Set();
  for (const job of configStore.getConfig().jobs || []) {
    if (!job || (job.direction !== 'push' && job.direction !== 'pull')) continue;
    const run = runs.get(job.id);
    if (!run) continue;
    const mine = historyOnStart.find((r) => r.jobId === job.id);
    const legacy = !mine && !claimedLegacy.has(job.direction) ? legacyOf(job.direction) : null;
    const newest = mine || legacy;
    if (newest) {
      run.lastCompleted = { timestamp: newest.timestamp, status: newest.status };
      if (typeof newest.detail === 'string' && newest.detail) run.lastCompleted.detail = newest.detail;
    }
    if (legacy) claimedLegacy.add(job.direction);
  }
} catch (e) {
  console.error('Failed to initialize lastCompleted states:', e);
}

// Hands an lftp script to an lftp running under `script` (the pty wrapper).
//
// The script is written to a private temp file and lftp is only sent a short
// `source` line, instead of piping the whole script into the pty. Long
// scripts piped in were being cut off part way through (a push hung forever
// on half a mirror command) once lftp stopped reading while it waited on a
// slow remote, so nothing the pty is fed may be longer than one short line.
// The file holds the password, so it is 0600 and removed when lftp exits.
function sendLftpScriptToPty(proc, commands) {
  let dir = null;
  let input = commands;
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-lftp-'));
    const file = path.join(dir, 'script.lftp');
    fs.writeFileSync(file, commands, { mode: 0o600 });
    input = `source "${escapeLftpArg(file)}"\n`;
  } catch (e) {
    console.error('Could not write lftp script file, piping it instead:', e);
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = null;
  }
  if (dir) {
    const cleanup = () => fs.rm(dir, { recursive: true, force: true }, () => {});
    proc.once('close', cleanup);
    proc.once('error', cleanup);
  }
  proc.stdin.write(input);
  proc.stdin.end();
}

// Converts a simple glob (`*`/`?` wildcards, as already used for lftp's -X/-I
// filters) into an anchored, case-insensitive RegExp for basename matching.
function globToRegExp(glob) {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i');
}

// Used by the push directory watcher so partial/in-progress downloads (e.g. a
// torrent client's .torrent/.!qB/.part files) never trigger an automatic push
// sync just because the profile's excludePatterns already excludes them from
// the transfer itself — without this, the watcher would still open a full
// sync (and its connections) every time such a file is rewritten.
function isExcludedFilename(filename, excludePatternsCsv) {
  if (!excludePatternsCsv) return false;
  const patterns = excludePatternsCsv.split(',').map(p => p.trim()).filter(Boolean);
  return patterns.some(p => globToRegExp(p).test(filename));
}

// True when a browser says this request comes from a page on another origin.
// SameSite=Lax cookies already keep a signed-in session out of cross-site POSTs,
// but with authentication off there is no cookie to withhold: any web page the
// user visits could otherwise submit a form to http://<lan-ip>:9342/api/... and
// delete files or point Test Connection at its own server. Browsers always send
// Origin on cross-origin POSTs and WebSocket handshakes, and Sec-Fetch-Site on
// every request, so a request carrying neither is a non-browser client (curl, a
// script), which has no ambient credentials to abuse. X-Forwarded-Host is
// accepted alongside Host for reverse proxies that rewrite Host; a page can't
// set it on a cross-site request without a CORS preflight, which never succeeds.
function isCrossOriginRequest(req) {
  const origin = req.headers.origin;
  if (origin) {
    let originHost;
    try {
      originHost = new URL(origin).host;
    } catch (e) {
      return true; // includes the opaque "null" origin of sandboxed frames
    }
    const forwardedHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
    return originHost !== req.headers.host && originHost !== forwardedHost;
  }
  const fetchSite = req.headers['sec-fetch-site'];
  return !!fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none';
}

// Loopback, RFC 1918, link-local, CGNAT/Tailscale (100.64.0.0/10) and IPv6
// ULA/link-local: the addresses a browser on the user's own network connects from.
function isPrivateAddress(address) {
  if (!address) return false;
  const addr = address.startsWith('::ffff:') ? address.slice(7) : address;
  if (net.isIPv4(addr)) {
    const [a, b] = addr.split('.').map(Number);
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
  }
  if (net.isIPv6(addr)) {
    const lower = addr.toLowerCase();
    return lower === '::1' || /^f[cd]/.test(lower) || /^fe[89ab]/.test(lower);
  }
  return false;
}

// With web authentication off, anyone who reaches the port can read stored
// connections, delete files and run transfers. That's fine on a home network,
// not through a reverse proxy or a port forward to the internet - so until a
// password is set, only direct connections from a private address get in. The
// socket address is used rather than req.ip because forwarded headers are
// exactly what can't be trusted here, and any request that carries them came
// through a proxy and so may come from anywhere. Users who already put their
// own authentication in front (Authelia, Cloudflare Access, ...) can opt out.
const ALLOW_REMOTE_WITHOUT_AUTH = /^(1|true|yes)$/i.test(process.env.ALLOW_REMOTE_WITHOUT_AUTH || '');

// Host names the app answers to without a password, beyond IP addresses,
// localhost, single-label and local-only names (see lib/host-check.js, which
// is what keeps a DNS rebinding page out).
const ALLOWED_HOSTS = parseAllowedHosts(process.env.ALLOWED_HOSTS);

// True when the Host header is one a DNS rebinding page cannot arrive as.
function hasTrustedHost(req) {
  return isTrustedHost(req.headers.host, ALLOWED_HOSTS);
}

function isAllowedWithoutAuth(req) {
  if (ALLOW_REMOTE_WITHOUT_AUTH) return true;
  const h = req.headers;
  if (h['x-forwarded-for'] || h['forwarded'] || h['x-real-ip'] || h['cf-connecting-ip']) return false;
  if (!hasTrustedHost(req)) return false;
  return isPrivateAddress(req.socket && req.socket.remoteAddress);
}

// Placeholder substituted for any stored secret on its way out to a client.
// Chosen to be visually obvious in a password field and effectively untypeable
// by accident; a client echoing it back on save means "keep what you have".
const SECRET_MASK = '••••••••';

function maskSecretValue(value) {
  return value ? SECRET_MASK : '';
}

// Notification channel fields that are bearer credentials in their own right:
// the list lives in lib/secrets.js with the rule that a field may hold a
// `file:<path>` instead of the value (4.2).

function sanitizeChannelsForClient(channels) {
  if (!Array.isArray(channels)) return channels;
  return channels.map(ch => {
    if (!ch || typeof ch !== 'object') return ch;
    const safe = { ...ch };
    for (const field of CHANNEL_SECRET_FIELDS) {
      if (field in safe) safe[field] = maskSecretValue(safe[field]);
    }
    return safe;
  });
}

// Replace stored SFTP passwords and notification credentials in a connections
// array with the mask. Returns new objects so the caller's live config is
// never mutated.
function sanitizeConnectionsForClient(connections) {
  if (!Array.isArray(connections)) return connections;
  return connections.map(c => {
    if (!c || typeof c !== 'object') return c;
    const safe = { ...c, pass: maskSecretValue(c.pass) };
    if (safe.notifications && Array.isArray(safe.notifications.channels)) {
      safe.notifications = {
        ...safe.notifications,
        channels: sanitizeChannelsForClient(safe.notifications.channels)
      };
    }
    return safe;
  });
}

// The stored config as a client reads it: the globals with the server-internal
// secrets stripped and the MFA secret masked, the connections with their
// passwords and channel credentials masked, the jobs verbatim (a job holds no
// secret). sessionSecret is the HMAC key that signs session cookies and must
// never leave the server; authPass is a one-way hash with no legitimate
// client-side use. SFTP passwords and mfaSecret are replaced with SECRET_MASK
// rather than dropped: the settings form round-trips the whole config back on
// save, so a dropped value would read as "the user cleared this field".
// restoreMaskedSecrets() undoes this on the way back in.
function configForClient() {
  const stored = getConfig();
  const { sessionSecret, authPass, connections, jobs, ...globals } = stored;
  if ('pass' in globals) globals.pass = maskSecretValue(globals.pass);
  if ('mfaSecret' in globals) globals.mfaSecret = maskSecretValue(globals.mfaSecret);
  if (globals.notifications && Array.isArray(globals.notifications.channels)) {
    globals.notifications = {
      ...globals.notifications,
      channels: sanitizeChannelsForClient(globals.notifications.channels)
    };
  }
  return {
    ...globals,
    connections: sanitizeConnectionsForClient(connections),
    jobs: Array.isArray(jobs) ? jobs : []
  };
}

// Inverse of the masking for inbound saves. Any secret field still holding
// SECRET_MASK (or missing entirely) means the user never touched it, so the
// stored value is carried forward. An empty string is a real clear, and a
// genuinely new value passes through untouched. Connections are matched by id,
// so renaming or reordering them cannot shuffle passwords between them.
function restoreMaskedSecrets(incoming, stored) {
  if (incoming.mfaSecret === SECRET_MASK || incoming.mfaSecret === undefined) {
    incoming.mfaSecret = stored.mfaSecret || '';
  }
  if (Array.isArray(incoming.connections)) {
    const storedById = new Map((stored.connections || []).map(c => [c.id, c]));
    for (const connection of incoming.connections) {
      if (!connection || typeof connection !== 'object') continue;
      const prior = storedById.get(connection.id);
      if (connection.pass === SECRET_MASK || connection.pass === undefined) {
        connection.pass = (prior && prior.pass) || '';
      }
      restoreMaskedChannelSecrets(connection, prior);
    }
  }
  return incoming;
}

// Same carry-forward rule as connection passwords, one level deeper. Channels
// are matched by their own id, so adding, removing or reordering channels
// can't move a webhook URL onto the wrong one.
function restoreMaskedChannelSecrets(connection, priorConnection) {
  const channels = connection.notifications && connection.notifications.channels;
  if (!Array.isArray(channels)) return;
  const priorChannels = (priorConnection && priorConnection.notifications && priorConnection.notifications.channels) || [];
  const priorById = new Map(priorChannels.filter(c => c && c.id).map(c => [c.id, c]));
  for (const channel of channels) {
    if (!channel || typeof channel !== 'object') continue;
    const prior = priorById.get(channel.id);
    for (const field of CHANNEL_SECRET_FIELDS) {
      if (channel[field] === SECRET_MASK) {
        channel[field] = (prior && prior[field]) || '';
      }
    }
  }
}

// Swap any masked credential on an inbound channel object for the stored value,
// looked up by channel id across every connection. Returns a copy; the
// caller's object is left alone.
function resolveMaskedChannelSecrets(channel) {
  const resolved = { ...channel };
  const needsLookup = CHANNEL_SECRET_FIELDS.some(f => resolved[f] === SECRET_MASK);
  if (!needsLookup) return resolved;

  let stored = null;
  for (const connection of getConfig().connections || []) {
    const channels = (connection.notifications && connection.notifications.channels) || [];
    stored = channels.find(c => c && c.id === channel.id);
    if (stored) break;
  }
  for (const field of CHANNEL_SECRET_FIELDS) {
    if (resolved[field] === SECRET_MASK) {
      resolved[field] = (stored && stored[field]) || '';
    }
  }
  return resolved;
}

// The Test Connection and Authorize SSH Key buttons post whatever is currently
// in the settings form, which for an untouched password field is the mask. Look
// the real secret back up by the connection it belongs to - only ever handing a
// stored password to the host it was saved for. A stored `file:<path>` password
// is read here too (4.2), so the form never has to know it is file-backed.
function resolveMaskedPassword(pass, host, login) {
  const stored = pass !== SECRET_MASK
    ? pass
    : (() => {
      const match = (getConfig().connections || []).find(c => c && c.host === host && c.login === login);
      return (match && match.pass) || '';
    })();
  return readSecret(stored).value;
}

// Get log file path helper
function getLogFilePath(workflow, profileId) {
  const suffix = profileId ? `-${profileId}` : '';
  return workflow === 'push' ? 
    path.join(CONFIG_DIR, `push-sync${suffix}.log`) : 
    path.join(CONFIG_DIR, `pull-sync${suffix}.log`);
}

// Read history helper: the jsonl entries the app has appended plus the
// legacy array behind them, newest first.
function getHistory() {
  return history.all();
}

// Calculate average speed of actual transfers over user-configured days (default 7)
function getAverageSpeed30Days(workflow) {
  const history = getHistory();
  const currentConfig = getConfig();
  const days = parseInt(currentConfig.averageSpeedDays, 10) || 7;
  const thirtyDaysAgo = new Date();
  thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - days);
  
  // Filter for actual transfers within 30 days
  const activeRuns = history.filter(run => {
    const isMatchingWorkflow = workflow === 'push' ? run.workflow === 'push' : (run.workflow === 'pull' || !run.workflow);
    return run.bytesTransferred > 0 && new Date(run.timestamp) >= thirtyDaysAgo && isMatchingWorkflow;
  });
  
  if (activeRuns.length === 0) {
    return { speedMbps: 0, speedMBs: 0 };
  }
  
  const sumMbps = activeRuns.reduce((sum, run) => sum + (run.speedMbps || 0), 0);
  const sumMBs = activeRuns.reduce((sum, run) => sum + (run.speedMBs || 0), 0);
  
  return {
    speedMbps: parseFloat((sumMbps / activeRuns.length).toFixed(2)),
    speedMBs: parseFloat((sumMBs / activeRuns.length).toFixed(2))
  };
}

// The number of runs currently holding a transfer slot (2.10): the runs
// whose lftp processes the configured limit has to be divided among. A
// queued run holds nothing yet, and a run cleaning up after its transfer no
// longer moves file data.
function runningTransferCount() {
  let n = 0;
  for (const run of runs.values()) {
    if (run.isSyncing && run.status !== 'queued') n++;
  }
  return n;
}

// The configured limit divided among the running jobs (2.10, A30): each
// lftp process applies net:limit-total-rate to itself, so N concurrent runs
// would otherwise get N times the configured limit. A run's share is fixed
// when its script is built - a running lftp cannot be resized - so the
// divisor is the count of transferring runs at that moment, the run being
// scripted included. 0 stays 0: no limit means no division.
function sharedThrottleBytes(bytes) {
  if (!bytes) return 0;
  return Math.max(1, Math.floor(bytes / runningTransferCount()));
}

// Everything the script builders take as a parameter, gathered from one
// job-shaped run config (a run record's frozen `config`, or the one a
// caller builds for a job) plus that connection's SSH state (4.1): its own
// key, when it has one, and its own known_hosts either way. `run` supplies the
// tag the tagged binaries are named after; the Explorer callers pass null and
// their scripts use the plain binaries, as before. The throttle's "active" is
// decided here so the [Throttle] log line and the script agree.
function scriptInputs(run, config) {
  const connectionSsh = sshFor(config);
  const protocol = connectionProtocol(config.protocol);
  const ftps = isFtps(protocol);
  return {
    protocol,
    // An FTPS login is password-only: an SSH key the connection still holds
    // from an SFTP past is not offered, and no "dummy" password stands in.
    verifyCertificate: config.ftpsVerifyCertificate !== false,
    sshBin: sshBinFor(run),
    key: !ftps && connectionSsh.hasKey ? { keyPath: connectionSsh.keyPath } : null,
    knownHosts: connectionSsh.knownHosts,
    sshTransferOpts: LFTP_SSH_TRANSFER_OPTS,
    sftpSettings: LFTP_SFTP_TRANSFER_SETTINGS,
    host: config.host,
    port: parseInt(config.port, 10) || defaultPortFor(protocol),
    login: config.login,
    // A password that names a file is read here, so the file's content is what
    // lftp is offered and what the log masking knows about (4.2). A file that
    // cannot be read offers no password, and the run says so before it gets
    // this far (lib/runs.js).
    pass: readSecret(config.pass).value,
    tuning: {
      minchunk: parseInt(config.minchunk, 10) || 1,
      nsegment: parseInt(config.nsegment, 10) || 16,
      nfile: parseInt(config.nfile, 10) || 2
    },
    throttle: {
      active: isThrottleActive(config, new Date()),
      downBytes: sharedThrottleBytes(throttleLimitBytes(config.throttleDownloadLimit, 1024)),
      upBytes: sharedThrottleBytes(throttleLimitBytes(config.throttleUploadLimit, 512))
    },
    // Copy unless the job asks to move: nothing is removed from the source
    // by default (lib/lftp-script.js, syncScript).
    transferMode: config.transferMode === 'move' ? 'move' : 'copy',
    flags: {
      syncDelete: config.delete,
      syncDryRun: config.dryRun,
      syncIgnoreTime: config.syncIgnoreTime,
      syncOnlyMissing: config.syncOnlyMissing,
      excludePatterns: config.excludePatterns,
      includePatterns: config.includePatterns
    }
  };
}

function logThrottleIfActive(owner, config, throttle, mark = null) {
  if (!throttle.active) return;
  // The share this run was given (2.10), not the configured figure: with
  // another job transferring beside it, this run's lftp is limited to half.
  const kb = (bytes) => (bytes % 1024 === 0 ? String(bytes / 1024) : (bytes / 1024).toFixed(2));
  const limitMsg = `[Throttle] Bandwidth limits active: Download ${kb(throttle.downBytes)} KB/s, Upload ${kb(throttle.upBytes)} KB/s\n`;
  const text = mark ? mark(limitMsg) : limitMsg;
  logLine(owner, text);
}

// One chokidar watcher per enabled push job with a watch on (2.5). The
// direction-level watcher this replaces watched the active profile's push
// folder only, so a second job's folder was never watched and a profile
// switch rebuilt the one watcher for whichever folder was selected then.
//
// A job whose folder does not exist yet is NOT dropped (finding A14): the
// watch is re-evaluated every few seconds until the folder appears, which is
// the case the brief calls out - a container that starts before its mount.
const WATCHER_DIR_RETRY_MS = 5 * 1000;
const WATCHER_DEBOUNCE_MS = 5 * 1000;
const WATCHER_BUSY_POLL_MS = 1500;

function stopWatcherFor(jobId) {
  const state = pushWatchers.get(jobId);
  if (!state) return;
  pushWatchers.delete(jobId);
  state.closed = true;
  if (state.retryTimer) clearTimeout(state.retryTimer);
  if (state.debounce) clearTimeout(state.debounce);
  if (state.watcher) {
    state.watcher.close();
    console.log(`[Watcher] Closed the push directory watcher of job ${jobId}.`);
  }
}

// Stops the watchers of the jobs `affected` accepts. The run guard's wedge
// path passes the jobs the wedge can actually stop (2.9); the boot and
// shutdown paths stop them all.
function stopPushWatchers(affected = () => true) {
  for (const job of configStore.getConfig().jobs || []) {
    if (!job || job.direction !== 'push') continue;
    if (affected(job)) stopWatcherFor(job.id);
  }
}

// Rebuilds the watchers of every stored job that should have one and that
// `startable` accepts. The run guard calls this when a wedge clears
// (markWedged stopped the affected ones); saving a job rebuilds only that
// job's triggers, through rebuildChangedJobs below.
function resumePushWatchers(startable = () => true) {
  for (const job of configStore.getConfig().jobs || []) {
    if (!job || job.direction !== 'push' || !job.enabled || !job.pushWatchEnabled) continue;
    if (startable(job)) setupJobWatcher(job);
  }
}

function setupJobWatcher(job) {
  stopWatcherFor(job.id);
  if (job.direction !== 'push' || !job.enabled || !job.pushWatchEnabled) return;
  if (bootPathChecks.has(job.id)) {
    console.log(`[Watcher] Push directory watcher of job ${job.id} waits for local path validation.`);
    return;
  }

  // A wedged sync that this job shares a connection or a local filesystem
  // with means the storage or the remote under it is likely hung; the
  // watcher would keep scanning it. clearWedged() rebuilds the watchers
  // once it's over. A job the wedge does not reach keeps its watcher (2.9).
  const wedgeHold = runner.wedgeHoldFor(job);
  if (wedgeHold) {
    console.log(`[Watcher] Push directory watcher of job ${job.id} stays off: ${wedgeHold}.`);
    return;
  }

  const state = {
    watcher: null,
    debounce: null,
    retryTimer: null,
    dir: job.source || '/local-push',
    excludePatterns: job.excludePatterns,
    arrived: false,
    closed: false,
    missingLogged: false,
    filesystemErrorLogged: false
  };
  pushWatchers.set(job.id, state);
  checkWatcherFilesystemAndStart(state, job);
}

async function checkWatcherFilesystemAndStart(state, job) {
  const filesystem = await checkLocalPathFilesystemType(state.dir, {
    timeoutMs: DEFAULT_PATH_CHECK_TIMEOUT_MS
  });
  // A watcher may have been stopped or replaced while statfs waited on a
  // hard mount. Never let a stale setup attach a watcher after that await.
  if (state.closed || pushWatchers.get(job.id) !== state) return;
  if (!filesystem.available) {
    if (filesystem.code === 'ENOENT' || filesystem.code === 'ENOTDIR') {
      if (!state.missingLogged) {
        console.error(`[Watcher] Local Push directory of job ${job.id} does not exist yet: ${state.dir}; re-checking every ${WATCHER_DIR_RETRY_MS / 1000}s.`);
        state.missingLogged = true;
      }
      retryWatcherDir(state, job);
      return;
    }
    if (!state.filesystemErrorLogged) {
      refusePushWatcher(state, job,
        `the filesystem type could not be verified (${filesystem.error}); the watcher stays off and will retry`);
      state.filesystemErrorLogged = true;
    }
    retryWatcherDir(state, job);
    return;
  }
  if (state.missingLogged) {
    console.log(`[Watcher] The push folder of job ${job.id} appeared: ${state.dir}`);
    state.missingLogged = false;
  }
  if (filesystem.isNfs) {
    refusePushWatcher(state, job,
      `${state.dir} is on NFS, where inotify does not report changes from other clients; the watcher stays off`);
    return;
  }
  startWatching(state, job);
}

function refusePushWatcher(state, job, reason) {
  if (state.closed || pushWatchers.get(job.id) !== state) return;
  const text = `[Watcher] Push directory watcher of job ${job.id} refused: ${reason}. Manual and scheduled pushes remain available.\n`;
  console.warn(text.trim());
  logLine(job, text);
}

// The folder-appears half of finding A14: re-evaluate the watch until the
// folder is there, then hand over to the real watcher. Asynchronous for the
// same reason as the first check (A38).
function retryWatcherDir(state, job) {
  if (state.closed || pushWatchers.get(job.id) !== state) return;
  state.retryTimer = setTimeout(() => {
    state.retryTimer = null;
    if (state.closed || pushWatchers.get(job.id) !== state) return;
    checkWatcherFilesystemAndStart(state, job);
  }, WATCHER_DIR_RETRY_MS);
}

function startWatching(state, job) {
  if (state.closed || pushWatchers.get(job.id) !== state) return;
  console.log(`[Watcher] Initializing real-time watcher on: ${state.dir} (job ${job.id})`);
  state.watcher = chokidar.watch(state.dir, {
    ignored: (watchedPath) => {
      const base = path.basename(watchedPath);
      if (base.startsWith('.') || base.endsWith('.lftp')) return true;
      return isExcludedFilename(base, state.excludePatterns);
    },
    persistent: true,
    ignoreInitial: true,
    depth: 99
  });
  state.watcher
    .on('ready', () => console.log(`[Watcher] Watching for changes on: ${state.dir} (job ${job.id})`))
    .on('add', (filePath) => onWatchEvent(state, job, filePath, 'add'))
    .on('change', (filePath) => onWatchEvent(state, job, filePath, 'change'))
    .on('unlink', (filePath) => onWatchEvent(state, job, filePath, 'unlink'))
    .on('error', (error) => console.error(`[Watcher] Watch error on ${state.dir} (job ${job.id}): ${error}`));
}

// True while the job's own run occupies the trigger: transferring, or winding
// down through the after-run cleanup the guard still counts (a start in that
// window would be refused as still running).
function watchRunBusy(job) {
  const run = runs.get(job.id);
  if (!run) return false;
  if (run.isSyncing) return true;
  return !!runner.syncBlockReason(run);
}

function onWatchEvent(state, job, filePath, eventType) {
  console.log(`[Watcher] Event "${eventType}" detected on: ${filePath} (job ${job.id})`);

  if (eventType === 'add' || eventType === 'change') state.arrived = true;

  if (watchRunBusy(job)) {
    // The job's own push is running (or winding down): its unlink events are
    // the run removing the files it uploaded, and they never start anything
    // (finding A15 - each watcher push used to be followed by an empty
    // second one exactly this way). A file that arrived meanwhile is
    // remembered and pushed once the run has fully finished - never
    // swallowed - which the debounced evaluation below waits out.
    return;
  }

  if (state.debounce) clearTimeout(state.debounce);
  state.debounce = setTimeout(() => evaluateWatchTrigger(state, job), WATCHER_DEBOUNCE_MS);
}

function evaluateWatchTrigger(state, job) {
  state.debounce = null;
  if (state.closed) return;
  if (watchRunBusy(job)) {
    // A file arrived while the job's own run was active. Re-arm until the
    // run (and its after-run cleanup) has finished, then push once.
    state.debounce = setTimeout(() => evaluateWatchTrigger(state, job), WATCHER_BUSY_POLL_MS);
    return;
  }
  const arrived = state.arrived;
  state.arrived = false;
  if (!arrived) return;   // only the run's own removals were seen

  const hold = runner.connectionTriggerHold(job.connectionId);
  if (hold) {
    console.log(`[Watcher] Skipping auto-triggered push of job ${job.id} — ${hold}.`);
    return;
  }
  const wedgeHold = runner.wedgeHoldFor(job);
  if (wedgeHold) {
    console.log(`[Watcher] Skipping auto-triggered push of job ${job.id} — ${wedgeHold}.`);
    return;
  }
  const run = runs.get(job.id);
  if (run && run.status === 'paused') {
    console.log('[Watcher] Push sync is paused. Ignoring file change trigger.');
    return;
  }
  console.log(`[Watcher] Triggering Push sync for job ${job.id}...`);
  runner.runSync(job.id, 0, 'watcher');
}

// Setup Scheduler. One cron entry per enabled job (2.2): the schedule lives
// on the job, so two jobs on one connection can both be scheduled where the
// active profile's two directions were all that could run before. Since 2.5
// a save no longer rebuilds the whole set: rebuildChangedJobs() rebuilds
// exactly the jobs the save changed, and this is the boot pass.
//
// A move-mode pull job whose startup reconciliation (below) has not
// succeeded yet is not scheduled: a stranded <dir>_lftp would make its next
// run the misfire of finding A2. Jobs that did not exist at boot have no
// reconciliation to wait for and are scheduled as before.
const unreconciledPullJobs = new Set();
const bootPathChecks = new Map();

function stopCronFor(jobId) {
  const task = cronJobs.get(jobId);
  if (task) {
    task.stop();
    cronJobs.delete(jobId);
  }
}

// Creates (or replaces) the one cron entry of one stored job, re-reading the
// job from the store so a job edited while its reconciliation was pending is
// scheduled as it stands now.
function scheduleCronFor(jobId) {
  stopCronFor(jobId);
  const job = (configStore.getConfig().jobs || []).find((j) => j && j.id === jobId);
  if (!job || (job.direction !== 'push' && job.direction !== 'pull')) return;
  if (bootPathChecks.has(jobId)) {
    console.log(`[Scheduler] ${workflowLabel(job.direction)} scheduler for job ${jobId} waits for local path validation.`);
    return;
  }
  const isPull = job.direction === 'pull';
  const label = workflowLabel(job.direction);
  const cronEnabled = isPull ? job.pullCronEnabled : job.pushCronEnabled;
  const schedule = isPull ? job.pullCronSchedule : job.pushCronSchedule;
  if (!job.enabled || !cronEnabled || !schedule) {
    console.log(`[Scheduler] ${label} scheduler is currently disabled${job.id ? ` (job ${job.id})` : ''}.`);
    return;
  }
  if (!cron.validate(schedule)) {
    console.error(`[Scheduler] Invalid ${label} cron expression: "${schedule}"`);
    return;
  }
  cronJobs.set(jobId, cron.schedule(schedule, () => {
    const hold = runner.connectionTriggerHold(job.connectionId);
    if (hold) {
      console.log(`[Scheduler] Skipping scheduled ${label} sync of job ${jobId} — ${hold}.`);
      return;
    }
    const wedgeHold = runner.wedgeHoldFor(job);
    if (wedgeHold) {
      console.log(`[Scheduler] Skipping scheduled ${label} sync of job ${jobId} — ${wedgeHold}.`);
      return;
    }
    console.log(`[Scheduler] Starting scheduled ${label} sync...`);
    runner.runSync(jobId, 0, 'schedule');
  }));
  console.log(`[Scheduler] ${label} scheduled with expression: "${schedule}" (job ${jobId})`);
}

// The boot pass: every stored job gets its cron entry and, for a push job
// with a watch on, its own watcher. A save does NOT come through here any
// more - it rebuilds only the jobs that changed (rebuildChangedJobs below).
function setupScheduler() {
  for (const job of cronJobs.values()) job.stop();
  cronJobs = new Map();
  stopPushWatchers();

  for (const job of configStore.getConfig().jobs || []) {
    if (!job || (job.direction !== 'push' && job.direction !== 'pull')) continue;
    if (unreconciledPullJobs.has(job.id)) {
      console.log(`[Scheduler] ${workflowLabel(job.direction)} scheduler for job ${job.id} waits for the startup reconciliation of its remote folder.`);
      continue;
    }
    scheduleCronFor(job.id);
    setupJobWatcher(job);
  }
}

function startBootPathChecks() {
  const stored = configStore.getConfig();
  const roots = stored.allowedLocalRoots || DEFAULT_ALLOWED_LOCAL_ROOTS;
  const rootsKey = JSON.stringify(roots);
  for (const job of stored.jobs || []) {
    if (!job || !job.id || (job.direction !== 'pull' && job.direction !== 'push')) continue;
    const localPath = localFolderForJob(job);
    if (!validateLocalPathLexically(localPath, roots).allowed) continue;

    const token = Symbol(job.id);
    bootPathChecks.set(job.id, token);
    console.log(`[Storage] Checking the local folder for job ${job.id} before scheduling it.`);
    validateJobLocalPaths(job, roots, { timeoutMs: DEFAULT_PATH_CHECK_TIMEOUT_MS }).then((result) => {
      if (bootPathChecks.get(job.id) !== token) return;
      bootPathChecks.delete(job.id);

      const currentConfig = configStore.getConfig();
      const currentJob = (currentConfig.jobs || []).find((entry) => entry && entry.id === job.id);
      if (!currentJob) return;
      if (localFolderForJob(currentJob) !== localPath ||
          JSON.stringify(currentConfig.allowedLocalRoots || DEFAULT_ALLOWED_LOCAL_ROOTS) !== rootsKey) {
        // A config save validates its new paths before persisting them. The
        // boot result belongs to the previous path, so start the current job.
        if (!unreconciledPullJobs.has(currentJob.id)) scheduleCronFor(currentJob.id);
        setupJobWatcher(currentJob);
        return;
      }

      if (!result.allowed) {
        const reason = result.error || 'The local folder resolves outside the configured allowed roots.';
        saveConfig((draft) => {
          const savedJob = (draft.jobs || []).find((entry) => entry && entry.id === job.id);
          if (!savedJob) return;
          savedJob.enabled = false;
          savedJob.storageBlocked = true;
          savedJob.storageBlockedReason = reason;
        });
        console.warn(`[Storage] Disabled job ${job.id}: ${reason}`);
        return;
      }

      if (currentJob.storageBlocked) {
        saveConfig((draft) => {
          const savedJob = (draft.jobs || []).find((entry) => entry && entry.id === job.id);
          if (!savedJob) return;
          delete savedJob.storageBlocked;
          delete savedJob.storageBlockedReason;
          savedJob.enabled = deriveJobEnabled(savedJob);
        });
        return;
      }

      if (!unreconciledPullJobs.has(currentJob.id)) scheduleCronFor(currentJob.id);
      setupJobWatcher(currentJob);
    }).catch((err) => {
      if (bootPathChecks.get(job.id) !== token) return;
      bootPathChecks.delete(job.id);
      const reason = `Could not safely resolve ${localPath}: ${err.message}.`;
      saveConfig((draft) => {
        const savedJob = (draft.jobs || []).find((entry) => entry && entry.id === job.id);
        if (!savedJob) return;
        savedJob.enabled = false;
        savedJob.storageBlocked = true;
        savedJob.storageBlockedReason = reason;
      });
      console.warn(`[Storage] Disabled job ${job.id}: ${reason}`);
    });
  }
}

// Deep equality that ignores key order, so a job the profile translation
// rebuilt from a posted profile reads as unchanged when its values are -
// which is what keeps a save from tearing down a job the user did not touch.
function sameJob(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const aKeys = Object.keys(a).sort();
  const bKeys = Object.keys(b).sort();
  if (aKeys.length !== bKeys.length || aKeys.some((k, i) => k !== bKeys[i])) return false;
  for (const key of aKeys) {
    const av = a[key];
    const bv = b[key];
    const aObj = av !== null && typeof av === 'object';
    const bObj = bv !== null && typeof bv === 'object';
    if (aObj && bObj) {
      if (Array.isArray(av) !== Array.isArray(bv)) return false;
      if (!sameJob(av, bv)) return false;
    } else if (av !== bv) {
      return false;
    }
  }
  return true;
}

// Saving the config rebuilds only the jobs that changed (2.5): an untouched
// job keeps its cron entry and its watcher - and a run of it that is in
// flight keeps running - while a changed job has its triggers torn down and
// built again as it now stands. Jobs that went away lose their triggers.
function rebuildChangedJobs(before, after) {
  const beforeById = new Map((before.jobs || []).filter((j) => j && j.id).map((j) => [j.id, j]));
  const afterIds = new Set();
  for (const job of after.jobs || []) {
    if (!job || !job.id || (job.direction !== 'push' && job.direction !== 'pull')) continue;
    afterIds.add(job.id);
    const prior = beforeById.get(job.id);
    if (prior && sameJob(prior, job)) continue;
    if (unreconciledPullJobs.has(job.id)) {
      console.log(`[Scheduler] ${workflowLabel(job.direction)} scheduler for job ${job.id} waits for the startup reconciliation of its remote folder.`);
      continue;
    }
    scheduleCronFor(job.id);
    setupJobWatcher(job);
  }
  for (const id of beforeById.keys()) {
    if (!afterIds.has(id)) {
      stopCronFor(id);
      stopWatcherFor(id);
    }
  }
}

// ------------------------------------------- startup: interrupted runs (2.4)
//
// A run still marked running when the app starts is one the previous process
// never saw end - the container was killed, or stopped faster than the run
// could finish. It is recorded as interrupted, in the run record, in
// history.jsonl and in the log, and it is never resumed: nothing picks a
// destructive run back up mid-flight, and the startup reconciliation below is
// what repairs what it left behind.
function markRunInterrupted(entry, reason, durationSeconds = 0) {
  const endedAt = new Date();
  const run = runs.get(entry.jobId);
  const lastCompleted = { timestamp: endedAt.toISOString(), status: 'interrupted', outcome: 'interrupted' };
  if (run) {
    run.isSyncing = false;
    run.status = 'idle';
    run.pausedAt = null;
    run.startTime = null;
    // activeProcess stays as it is: the SIGTERM path reads it to signal the
    // run's tree, and nothing else looks at a record that is no longer
    // syncing.
    run.interrupted = true;
    run.outcome = { outcome: 'interrupted', category: null, failedFiles: 0 };
    run.lastCompleted = lastCompleted;
  }
  inFlight.ended({ jobId: entry.jobId });
  history.append({
    timestamp: endedAt.toISOString(),
    workflow: entry.direction,
    jobId: entry.jobId,
    durationSeconds,
    exitCode: null,
    status: 'interrupted',
    outcome: 'interrupted',
    bytesTransferred: 0,
    speedMbps: 0,
    speedMBs: 0
  });
  const msg = `[System] The run of job ${entry.jobId} that was in flight when the app stopped was interrupted (${reason}); it is recorded as interrupted and will not be resumed.\n`;
  console.log(msg.trim());
  logLine(entry, msg);
}

function recoverInterruptedRuns() {
  const interrupted = inFlight.takeAll();
  for (const entry of interrupted) {
    markRunInterrupted(entry, 'a container stop or crash the app did not see end');
  }
  if (interrupted.length) {
    broadcast({
      type: 'history_update',
      history: history.all(),
      pushAverageSpeed30Days: getAverageSpeed30Days('push'),
      pullAverageSpeed30Days: getAverageSpeed30Days('pull')
    });
    runner.broadcastSyncStatus();
  }
}

// ------------------------------------ startup: putting stranded _lftp back (2.4)
//
// Before a move-mode pull job runs again, whatever its last run left in
// <dir>_lftp goes back to <dir>. The probe is read-only unless _lftp is
// there; the move is one mv per top-level entry, so a name that exists on
// both sides is left in _lftp and reported instead of overwriting whatever
// arrived in <dir> after the run died. Until a job's reconciliation has
// succeeded, the job is not scheduled; an unreachable remote is retried,
// because a container that starts before its remote is up is the normal
// case, not an error.
const RECONCILE_TIMEOUT_MS = 45000;
const RECONCILE_RETRY_MS = 30 * 1000;

// One lftp round trip: the script on stdin, stdout and stderr back, and the
// whole tree killed if it never answers.
function runReconcileLftp(script) {
  return new Promise((resolve, reject) => {
    const proc = spawn('lftp');
    let stdout = '';
    let stderr = '';
    let done = false;
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      signalTree(getDescendantPids(proc.pid), 'SIGKILL');
      finish(reject, new Error('timed out'));
    }, RECONCILE_TIMEOUT_MS);
    proc.on('error', (err) => finish(reject, err));
    proc.stdout.on('data', (d) => { stdout += d.toString(); });
    proc.stderr.on('data', (d) => { stderr += d.toString(); });
    proc.on('close', () => finish(resolve, { stdout, stderr }));
    proc.stdin.on('error', () => { /* the process exited before reading */ });
    try {
      proc.stdin.write(script);
      proc.stdin.end();
    } catch (err) {
      finish(reject, err);
    }
  });
}

// Reconciles one job's remote folder. Resolves 'ok' when <dir>_lftp is gone
// (or was never there), 'collision' when names that exist on both sides were
// left in _lftp, and rejects when the remote could not be reached at all.
async function reconcilePullJob(jobId) {
  const stored = configStore.getConfig();
  const job = (stored.jobs || []).find((j) => j && j.id === jobId);
  if (!job) return 'ok';
  const config = jobRunConfig(stored, job);
  const inputs = scriptInputs(null, config);
  const dir = config.source || '/remote-push';

  const probe = parseReconcileProbe((await runReconcileLftp(reconcileProbeScript({ ...inputs, remoteDir: dir }))).stdout);
  if (!probe.ok) {
    throw new Error(`the remote listing did not complete (login or connection failed)`);
  }
  if (!probe.tempExists) {
    console.log(`[Startup] No stranded ${dir}_lftp for job ${jobId}; nothing to reconcile.`);
    return 'ok';
  }

  const { moves, collisions } = planReconciliation(probe.sourceNames, probe.tempNames);
  if (collisions.length) {
    console.error(`[Startup] Reconciliation of ${dir}_lftp for job ${jobId}: ${collisions.length} name(s) exist on both sides (${collisions.join(', ')}) and are left in ${dir}_lftp rather than overwriting what arrived in ${dir}. Move them by hand; the job stays unscheduled until they are gone.`);
  }
  if (moves.length || !collisions.length) {
    await runReconcileLftp(reconcileMoveScript({ ...inputs, remoteDir: dir, names: moves, removeTempDir: collisions.length === 0 }));
  }

  const verify = parseReconcileProbe((await runReconcileLftp(reconcileProbeScript({ ...inputs, remoteDir: dir }))).stdout);
  if (!verify.ok) {
    throw new Error(`the verification listing did not complete`);
  }
  if (!verify.tempExists) {
    console.log(`[Startup] Reconciliation of job ${jobId} returned ${moves.length} entr${moves.length === 1 ? 'y' : 'ies'} of ${dir}_lftp to ${dir}.`);
    return 'ok';
  }
  return collisions.length ? 'collision' : 'error';
}

function retryReconcile(jobId, why) {
  console.error(`[Startup] Reconciling the remote folder of job ${jobId} failed (${why}); retrying in ${Math.round(RECONCILE_RETRY_MS / 1000)}s. The job is not scheduled until the reconciliation succeeds.`);
  setTimeout(() => reconcilePullJobWithRetry(jobId), RECONCILE_RETRY_MS);
}

function reconcilePullJobWithRetry(jobId) {
  reconcilePullJob(jobId).then((result) => {
    if (result === 'ok') {
      unreconciledPullJobs.delete(jobId);
      console.log(`[Startup] Job ${jobId} reconciled; building its schedule.`);
      scheduleCronFor(jobId);
    } else if (result === 'collision') {
      // Names that exist on both sides were reported and left in _lftp.
      // Retrying cannot fix that; only moving them by hand (or a restart,
      // which re-runs the reconciliation) can.
      console.error(`[Startup] Job ${jobId} stays unscheduled until the names left behind in its _lftp folder are moved by hand; a restart re-checks.`);
    } else {
      // 'error': _lftp is still there and no collision was the reason — the
      // same treatment as an unreachable remote.
      retryReconcile(jobId, 'entries of the _lftp folder did not move back');
    }
  }, (err) => {
    retryReconcile(jobId, err.message);
  });
}

// Marks every move-mode pull job of the boot config as pending
// reconciliation and starts the (asynchronous) round trips. Jobs on a
// connection with no host, or with no source, have nothing to reconcile
// against and stay ungated: their runs fail validation exactly as before.
function reconcileStartupPullJobs() {
  const stored = configStore.getConfig();
  for (const job of stored.jobs || []) {
    if (!job || job.direction !== 'pull' || job.transferMode === 'copy') continue;
    const connection = (stored.connections || []).find((c) => c && c.id === job.connectionId);
    if (!connection || !String(connection.host || '').trim() || !job.source) continue;
    if (unreconciledPullJobs.has(job.id)) continue;
    unreconciledPullJobs.add(job.id);
    console.log(`[Startup] Reconciling the remote folder of pull job ${job.id} (${job.source}) before scheduling it.`);
    reconcilePullJobWithRetry(job.id);
  }
}

// Recover the runs the last process left in flight, mark the pull jobs whose
// remote folders still need reconciling (synchronously, so the scheduler
// pass below sees the gate), then build the schedules; the reconciliations
// themselves are asynchronous and each one builds its job's schedule the
// moment it succeeds.
startBootPathChecks();
recoverInterruptedRuns();
reconcileStartupPullJobs();
// Initialize Scheduler
setupScheduler();

// Express Configuration
// Which hops may set X-Forwarded-For/X-Forwarded-Proto, so req.ip (the login rate
// limiter's key) and req.secure (the cookie's Secure flag) reflect the real client
// behind a reverse proxy. The default trusts proxies on loopback and private
// networks - a proxy container on the same Docker network, cloudflared, a proxy
// on the LAN - and nothing else, so a client reaching a published port straight
// from the internet can't forge its address to dodge the rate limiter. (The old
// `trust proxy 1` trusted whatever connected, proxy or not.) TRUST_PROXY takes
// Express's own values: a hop count, true/false, or a list of addresses/subnets.
function parseTrustProxy(value) {
  if (value === undefined || value === '') return 'loopback, linklocal, uniquelocal';
  if (/^(true|false)$/i.test(value)) return value.toLowerCase() === 'true';
  if (/^\d+$/.test(value)) return parseInt(value, 10);
  return value;
}
app.set('trust proxy', parseTrustProxy(process.env.TRUST_PROXY));

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      // No CDN hosts here on purpose: all third-party JS is vendored under
      // /vendor. Allowlisting a whole CDN origin would let injected markup load
      // any npm package from it, which turns an HTML-injection bug into full
      // script execution.
      scriptSrc: ["'self'"],
      // Fonts are self-hosted under /vendor/fonts, so no Google hosts either.
      styleSrc: ["'self'", "'unsafe-inline'"],
      fontSrc: ["'self'"],
      imgSrc: ["'self'", "data:", "https://raw.githubusercontent.com"],
      connectSrc: ["'self'", "ws:", "wss:"],
      objectSrc: ["'none'"],
      frameAncestors: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
      upgradeInsecureRequests: null
    }
  },
  hsts: false,
  crossOriginOpenerPolicy: false,
  crossOriginResourcePolicy: false,
  originAgentCluster: false
}));
// JSON only: the UI never posts forms, and a urlencoded parser is what lets a
// plain cross-site <form> drive the API.
app.use(express.json({ limit: '10kb' }));
// Express 5 leaves req.body undefined when a request has no JSON body (Express
// 4 gave {}), and many handlers destructure it directly.
app.use((req, res, next) => {
  if (req.body === undefined) req.body = {};
  next();
});

// Refuse state-changing requests from other origins - see isCrossOriginRequest.
app.use((req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
    return next();
  }
  if (isCrossOriginRequest(req)) {
    return res.status(403).json({ error: 'Cross-site request refused.' });
  }
  next();
});

// Limits login attempts per IP: without this, both the password and the 6-digit
// MFA code (only 1,000,000 possibilities, valid for a ~90s window) are brute-forceable.
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many login attempts. Please try again later.' }
});

// Enforce authentication middleware
function requireAuth(req, res, next) {
  const currentConfig = getConfig();
  if (!currentConfig.authEnabled) {
    if (isAllowedWithoutAuth(req)) {
      return next();
    }
    const msg = hasTrustedHost(req)
      ? 'Web authentication is off, so SyncHarbor only opens from your local network. ' +
        'Open it by its LAN address and set a password under Settings > Web Security & Authentication, ' +
        'or set ALLOW_REMOTE_WITHOUT_AUTH=true if something in front of it already handles sign-in.'
      : `Web authentication is off, so SyncHarbor only opens by an IP address or a local name, not "${String(req.headers.host).slice(0, 100)}". ` +
        'Open it by its LAN address and set a password under Settings > Web Security & Authentication, ' +
        'or add this name to the ALLOWED_HOSTS environment variable.';
    if (req.path.startsWith('/api/')) {
      return res.status(403).json({ error: msg });
    }
    return res.status(403).type('text/plain').send(msg);
  }
  
  const publicPaths = [
    '/login.html',
    '/login.js',
    '/style.css',
    // Vendored icon library used by the login page itself - must be reachable
    // before a session exists, or the unauthenticated login screen can't render.
    '/vendor/lucide.min.js',
    '/vendor/fonts/fonts.css',
    '/vendor/fonts/ibm-plex-sans-400-500.woff2',
    '/vendor/fonts/jetbrains-mono-400.woff2',
    '/api/auth/login',
    '/api/auth/status',
    // Docker's HEALTHCHECK calls this from inside the container.
    '/api/health',
    '/favicon.ico',
    '/favicon.png',
    '/manifest.json',
    '/sw.js',
    '/icon-192.png',
    '/icon-512.png',
    '/icon-maskable-192.png',
    '/icon-maskable-512.png'
  ];
  
  if (publicPaths.includes(req.path)) {
    return next();
  }
  
  const cookieHeader = req.headers.cookie || '';
  const token = auth.parseCookie(cookieHeader, 'lftp_session');
  const username = auth.verifyToken(token);
  
  if (username && username === currentConfig.authUser) {
    return next();
  }
  
  if (req.path.startsWith('/api/')) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  
  return res.redirect('/login.html');
}

app.use(requireAuth);

app.use(express.static(path.join(__dirname, 'public')));

// File Explorer Endpoints
//
// The explorer is pointed at a job (2.11): every endpoint takes the job's
// id, reads its connection for the remote side and its own folder for the
// local base. Paths and names must be plain strings: `?path=a&path=b` or a
// JSON array would otherwise reach path/lftp code as an array, which skips
// string checks and throws in places that aren't expecting it.
app.use('/api/explorer', (req, res, next) => {
  const fields = [req.query.path, req.query.jobId, req.query.confirm];
  if (req.body && typeof req.body === 'object') {
    fields.push(req.body.path, req.body.jobId, req.body.newName, req.body.confirm, req.body.delete);
  }
  if (fields.some(v => v !== undefined && typeof v === 'object')) {
    return res.status(400).json({ error: 'Invalid request parameters' });
  }
  next();
});

// Resolves the job an explorer request is pointed at, with its run config.
// The 404 wording is the same for a missing job and a job whose connection
// is gone: the caller cannot do anything with either difference.
function explorerJob(req) {
  const jobId = req.query.jobId !== undefined ? req.query.jobId : req.body && req.body.jobId;
  if (!jobId || typeof jobId !== 'string') return null;
  const job = resolveJob(jobId);
  if (!job) return null;
  return { job, config: getJobConfig(job) };
}

async function safeExplorerLocalPath(baseDir, relPath, config) {
  if (typeof relPath !== 'string') {
    return { allowed: false, error: 'A local path must be a string.' };
  }
  const candidate = path.resolve(baseDir, relPath.replace(/^\/+/, ''));
  return resolveExplorerPath(baseDir, candidate, config.allowedLocalRoots);
}

// The remote folder of the job an explorer request is pointed at, as a
// normalised path (runs.js's own rule, so the comparison agrees with the
// overlap check's).
function explorerRemoteBase(config) {
  const folder = config.direction === 'pull' ? config.source : config.target;
  return normalizeSyncPath(folder);
}

// A19, kept otherwise: the remote endpoints run wherever the login can -
// that is what makes the explorer useful - but a path outside the job's own
// remote folder is answered with a confirmation demand instead of the
// action, and the client re-sends it with confirm once the user has agreed.
function remoteOutsideJob(config, remotePath, jobId) {
  const base = explorerRemoteBase(config);
  const p = normalizeSyncPath(remotePath);
  if (!base || !p) return false;   // nothing to compare against: do not block
  return !(p === base || p.startsWith(`${base}/`));
}

function refuseUnconfirmedRemote(res, remotePath, jobId, config) {
  const base = explorerRemoteBase(config);
  return res.status(403).json({
    error: `"${remotePath}" is outside job ${jobId}'s remote folder ${base}. Send the request again with confirm to act there anyway.`,
    confirmRequired: true
  });
}

app.get('/api/explorer/local', async (req, res) => {
  const found = explorerJob(req);
  if (!found) {
    return res.status(404).json({ error: 'Job not found' });
  }
  const { config } = found;
  const relPath = req.query.path || '/';
  const baseDir = config.direction === 'pull' ? (config.target || '/local-pull') : (config.source || '/local-push');

  // Security: prevent directory traversal
  const localPath = await safeExplorerLocalPath(baseDir, relPath, config);
  if (!localPath.allowed) return res.status(403).json({ error: localPath.error });
  const resolvedPath = localPath.path;

  // The existence check is asynchronous (A38): a hard mount whose server is
  // away never returns from a synchronous call on an uncached path, and that
  // would freeze the whole app - health included - for the length of the
  // outage. The request itself waits, nothing else. A folder that is not
  // there is reported as missing rather than created (A20): creating it is
  // the client's explicit decision, through /api/explorer/local/create.
  fs.stat(resolvedPath, (statErr) => {
    if (statErr) {
      return res.status(404).json({ error: `Folder does not exist: ${resolvedPath}`, missing: true });
    }

    fs.readdir(resolvedPath, { withFileTypes: true }, (err, dirents) => {
      if (err) {
        return res.status(500).json({ error: 'Failed to read local directory: ' + err.message });
      }

      const files = [];
      let completed = 0;
      if (dirents.length === 0) {
        return res.json([]);
      }

      dirents.forEach(dirent => {
        const fullFilePath = path.join(resolvedPath, dirent.name);
        fs.stat(fullFilePath, (statErr2, stats) => {
          completed++;
          if (!statErr2) {
            files.push({
              name: dirent.name,
              isDirectory: dirent.isDirectory(),
              size: stats.size,
              mtime: stats.mtime.toISOString().replace('T', ' ').substring(0, 16),
              mtimeEpoch: stats.mtime.getTime()
            });
          }

          if (completed === dirents.length) {
            files.sort((a, b) => {
              if (a.isDirectory && !b.isDirectory) return -1;
              if (!a.isDirectory && b.isDirectory) return 1;
              return a.name.localeCompare(b.name);
            });
            res.json(files);
          }
        });
      });
    });
  });
});

// The explicit half of A20: a folder the user asked for by hand, created
// only here. Asynchronous for A38, like the listing's existence check.
app.post('/api/explorer/local/create', async (req, res) => {
  const found = explorerJob(req);
  if (!found) {
    return res.status(404).json({ error: 'Job not found' });
  }
  const { config } = found;
  const relPath = req.body.path || '/';
  const baseDir = config.direction === 'pull' ? (config.target || '/local-pull') : (config.source || '/local-push');

  const localPath = await safeExplorerLocalPath(baseDir, relPath, config);
  if (!localPath.allowed) return res.status(403).json({ error: localPath.error });
  const resolvedPath = localPath.path;

  fs.mkdir(resolvedPath, { recursive: true }, (err) => {
    if (err) {
      console.error('Failed to create local directory:', err);
      return res.status(500).json({ error: 'Failed to create local directory: ' + err.message });
    }
    res.json({ success: true });
  });
});

app.get('/api/explorer/remote', (req, res) => {
  const found = explorerJob(req);
  if (!found) {
    return res.status(404).json({ error: 'Job not found' });
  }
  const { config } = found;
  const relPath = req.query.path || '/';
  if (remoteOutsideJob(config, relPath, found.job.id) && req.query.confirm !== 'true') {
    return refuseUnconfirmedRemote(res, relPath, found.job.id, config);
  }
  explorer.getRemoteListing(config, relPath, (err, files) => {
    if (err) {
      console.error('Remote listing error:', err);
      return res.status(500).json({ error: 'Failed to read remote directory: ' + err.message });
    }
    res.json(files);
  });
});

app.post('/api/explorer/local/delete', async (req, res) => {
  const found = explorerJob(req);
  if (!found) {
    return res.status(404).json({ error: 'Job not found' });
  }
  const { config } = found;
  const relPath = req.body.path;
  if (!relPath) {
    return res.status(400).json({ error: 'Path is required' });
  }
  const baseDir = config.direction === 'pull' ? (config.target || '/local-pull') : (config.source || '/local-push');

  const localPath = await safeExplorerLocalPath(baseDir, relPath, config);
  if (!localPath.allowed) return res.status(403).json({ error: localPath.error });
  if (localPath.isBase) {
    return res.status(403).json({ error: 'Access denied: the job local folder cannot be deleted.' });
  }
  const resolvedPath = localPath.path;

  // Asynchronous for A38: the path may sit on a hung mount, and only this
  // request may wait for it.
  fs.stat(resolvedPath, (statErr) => {
    if (statErr) {
      return res.status(404).json({ error: 'File or directory does not exist' });
    }

    if (config.dryRun) {
      return res.json({ success: true, dryRun: true });
    }

    fs.rm(resolvedPath, { recursive: true, force: true }, (err) => {
      if (err) {
        return res.status(500).json({ error: 'Failed to delete file: ' + err.message });
      }
      res.json({ success: true });
    });
  });
});

app.post('/api/explorer/local/rename', async (req, res) => {
  const found = explorerJob(req);
  if (!found) {
    return res.status(404).json({ error: 'Job not found' });
  }
  const { config } = found;
  const { path: relPath, newName } = req.body;
  if (!relPath || !newName) {
    return res.status(400).json({ error: 'Path and new name are required' });
  }
  if (newName.includes('/') || newName === '.' || newName === '..') {
    return res.status(400).json({ error: 'Invalid new name' });
  }
  const baseDir = config.direction === 'pull' ? (config.target || '/local-pull') : (config.source || '/local-push');

  const oldLocalPath = await safeExplorerLocalPath(baseDir, relPath, config);
  if (!oldLocalPath.allowed) return res.status(403).json({ error: oldLocalPath.error });
  if (oldLocalPath.isBase) {
    return res.status(403).json({ error: 'Access denied: the job local folder cannot be renamed.' });
  }
  const resolvedOldPath = oldLocalPath.path;

  // Both existence checks are asynchronous for A38: a hung mount may hold
  // either path, and only this request waits for it. The order of the
  // answers is the one the synchronous checks used to give.
  fs.stat(resolvedOldPath, async (oldErr) => {
    if (oldErr) {
      return res.status(404).json({ error: 'File or directory does not exist' });
    }

    const resolvedNewPath = path.join(path.dirname(resolvedOldPath), newName);
    const newLocalPath = await resolveExplorerPath(baseDir, resolvedNewPath, config.allowedLocalRoots);
    if (!newLocalPath.allowed) return res.status(403).json({ error: newLocalPath.error });
    const canonicalNewPath = newLocalPath.path;
    fs.stat(canonicalNewPath, (newErr) => {
      if (!newErr) {
        return res.status(409).json({ error: 'An item with that name already exists' });
      }

      if (config.dryRun) {
        return res.json({ success: true, dryRun: true });
      }

      fs.rename(resolvedOldPath, canonicalNewPath, (err) => {
        if (err) {
          return res.status(500).json({ error: 'Failed to rename: ' + err.message });
        }
        res.json({ success: true });
      });
    });
  });
});

app.post('/api/explorer/remote/delete', (req, res) => {
  const found = explorerJob(req);
  if (!found) {
    return res.status(404).json({ error: 'Job not found' });
  }
  const { job, config } = found;
  const { path: remotePath } = req.body;
  if (!remotePath) {
    return res.status(400).json({ error: 'Remote path is required' });
  }
  if (remoteOutsideJob(config, remotePath, job.id) && req.body.confirm !== true) {
    return refuseUnconfirmedRemote(res, remotePath, job.id, config);
  }

  if (config.dryRun) {
    return res.json({ success: true, dryRun: true });
  }

  explorer.deleteRemoteFile(config, remotePath, (err) => {
    if (err) {
      console.error('Remote deletion error:', err);
      return res.status(500).json({ error: 'Failed to delete remote file: ' + err.message });
    }
    res.json({ success: true });
  });
});

app.post('/api/explorer/remote/rename', (req, res) => {
  const found = explorerJob(req);
  if (!found) {
    return res.status(404).json({ error: 'Job not found' });
  }
  const { job, config } = found;
  const { path: remotePath, newName } = req.body;
  if (!remotePath || !newName) {
    return res.status(400).json({ error: 'Remote path and new name are required' });
  }
  if (newName.includes('/') || newName === '.' || newName === '..') {
    return res.status(400).json({ error: 'Invalid new name' });
  }
  if (remoteOutsideJob(config, remotePath, job.id) && req.body.confirm !== true) {
    return refuseUnconfirmedRemote(res, remotePath, job.id, config);
  }

  if (config.dryRun) {
    return res.json({ success: true, dryRun: true });
  }

  const parentDir = path.posix.dirname(trimTrailing(remotePath, '/'));
  const newPath = parentDir === '.' || parentDir === '' ? `/${newName}` : `${parentDir}/${newName}`;

  explorer.renameRemoteFile(config, remotePath, newPath, (err) => {
    if (err) {
      console.error('Remote rename error:', err);
      return res.status(500).json({ error: 'Failed to rename remote item: ' + err.message });
    }
    res.json({ success: true });
  });
});

app.post('/api/explorer/remote/create', (req, res) => {
  const found = explorerJob(req);
  if (!found) {
    return res.status(404).json({ error: 'Job not found' });
  }
  const { job, config } = found;
  const { path: remotePath } = req.body;
  if (!remotePath) {
    return res.status(400).json({ error: 'Remote path is required' });
  }
  if (remoteOutsideJob(config, remotePath, job.id) && req.body.confirm !== true) {
    return refuseUnconfirmedRemote(res, remotePath, job.id, config);
  }

  if (config.dryRun) {
    return res.json({ success: true, dryRun: true });
  }

  explorer.createRemoteDir(config, remotePath, (err) => {
    if (err) {
      console.error('Remote directory creation error:', err);
      return res.status(500).json({ error: 'Failed to create remote directory: ' + err.message });
    }
    res.json({ success: true });
  });
});

// Pushes a single item selected in the File Explorer's local pane to the
// job's remote folder. Distinct from a full sync: it transfers exactly one
// file/folder on demand and never deletes the source. `delete` is asked
// about per request (A22): it does not inherit the job's own delete flag.
app.post('/api/explorer/local/push', async (req, res) => {
  const found = explorerJob(req);
  if (!found) {
    return res.status(404).json({ error: 'Job not found' });
  }
  const { job, config } = found;
  const relPath = req.body.path;
  if (!relPath) {
    return res.status(400).json({ error: 'Path is required' });
  }
  const baseDir = config.direction === 'pull' ? (config.target || '/local-pull') : (config.source || '/local-push');

  const localPath = await safeExplorerLocalPath(baseDir, relPath, config);
  if (!localPath.allowed) return res.status(403).json({ error: localPath.error });
  const resolvedPath = localPath.path;

  // One asynchronous stat answers both the existence check and the
  // is-directory question (A38: a hung mount holds only this request).
  fs.stat(resolvedPath, (statErr, stats) => {
    if (statErr) {
      return res.status(404).json({ error: 'File or directory does not exist' });
    }

    const itemName = path.basename(resolvedPath);
    const deleteTarget = req.body.delete === true;

    const startMsg = `[Explorer] Pushing "${itemName}" to remote destination...\n`;
    logLine(job, startMsg);

    explorer.pushSingleItem(config, resolvedPath, itemName, stats.isDirectory(), deleteTarget, (err, result) => {
      if (err) {
        const errMsg = `[Explorer] Push failed for "${itemName}": ${err.message}\n`;
        logLine(job, errMsg);
        dispatchNotification('explorerFailure', { workflow: 'push', connectionId: job.connectionId, jobId: job.id, itemName, error: err.message });
        return res.status(500).json({ error: err.message });
      }
      // A user-aborted transfer exits 0 (SIGTERM'd `script`), so it must be
      // reported as aborted rather than announced as a completed transfer.
      if (result && result.aborted) {
        const abortMsg = `[Explorer] Push aborted: "${itemName}"\n`;
        logLine(job, abortMsg);
        return res.json({ success: false, aborted: true });
      }
      const dryRun = !!(result && result.dryRun);
      const doneMsg = dryRun
        ? `[Explorer] Dry run: would push "${itemName}" to remote destination (no changes made)\n`
        : `[Explorer] Push complete: "${itemName}"\n`;
      logLine(job, doneMsg);
      // A dry run didn't actually move anything - don't announce it as a transfer.
      if (!dryRun) dispatchNotification('explorerSuccess', { workflow: 'push', connectionId: job.connectionId, jobId: job.id, itemName });
      res.json({ success: true, dryRun });
    });
  });
});

// Pulls a single item selected in the File Explorer's remote pane down to
// the job's local folder. Distinct from a full sync: it transfers exactly
// one file/folder on demand. `delete` is asked about per request (A22): it
// does not inherit the job's own delete flag.
app.post('/api/explorer/remote/pull', async (req, res) => {
  const found = explorerJob(req);
  if (!found) {
    return res.status(404).json({ error: 'Job not found' });
  }
  const { job, config } = found;
  const { path: remotePath, isDirectory } = req.body;
  if (!remotePath) {
    return res.status(400).json({ error: 'Remote path is required' });
  }
  if (remoteOutsideJob(config, remotePath, job.id) && req.body.confirm !== true) {
    return refuseUnconfirmedRemote(res, remotePath, job.id, config);
  }

  const itemName = path.posix.basename(trimTrailing(remotePath, '/')) || remotePath;
  if (itemName === '.' || itemName === '..') {
    return res.status(400).json({ error: 'The remote path does not name a local item.' });
  }
  const localBase = config.direction === 'pull' ? (config.target || '/local-pull') : (config.source || '/local-push');
  const localDestination = await resolveExplorerPath(localBase, path.join(localBase, itemName), config.allowedLocalRoots);
  if (!localDestination.allowed) return res.status(403).json({ error: localDestination.error });
  const localField = config.direction === 'pull' ? 'target' : 'source';
  const transferConfig = { ...config, [localField]: localDestination.baseRealPath };
  const deleteTarget = req.body.delete === true;

  const startMsg = `[Explorer] Pulling "${itemName}" from remote...\n`;
  logLine(job, startMsg);

  explorer.pullSingleItem(transferConfig, remotePath, itemName, !!isDirectory, deleteTarget, (err, result) => {
    if (err) {
      const errMsg = `[Explorer] Pull failed for "${itemName}": ${err.message}\n`;
      logLine(job, errMsg);
      dispatchNotification('explorerFailure', { workflow: 'pull', connectionId: job.connectionId, jobId: job.id, itemName, error: err.message });
      return res.status(500).json({ error: err.message });
    }
    // See the matching note in the push endpoint: an aborted transfer exits 0.
    if (result && result.aborted) {
      const abortMsg = `[Explorer] Pull aborted: "${itemName}"\n`;
      logLine(job, abortMsg);
      return res.json({ success: false, aborted: true });
    }
    const dryRun = !!(result && result.dryRun);
    if (result && result.ownershipSkipped) {
      const skipMsg = `[Permissions] Skipping ownership fix: ${result.ownershipSkipped}\n`;
      logLine(job, skipMsg);
    }
    const doneMsg = dryRun
      ? `[Explorer] Dry run: would pull "${itemName}" from remote (no changes made)\n`
      : `[Explorer] Pull complete: "${itemName}"\n`;
    logLine(job, doneMsg);
    if (!dryRun) dispatchNotification('explorerSuccess', { workflow: 'pull', connectionId: job.connectionId, jobId: job.id, itemName });
    res.json({ success: true, dryRun });
  });
});

// Express API Routes
app.get('/api/status', (req, res) => {
  res.json({
    jobs: jobsStatus(),
    history: getHistory(),
    runGuard: runner.runGuardSnapshot(),
    pushAverageSpeed30Days: getAverageSpeed30Days('push'),
    pullAverageSpeed30Days: getAverageSpeed30Days('pull')
  });
});

// The SSH panel of the connection editor (4.1): the connection's own key, its
// public key, and what is stored and presented for its host key. None of it is
// a secret - a public key and a fingerprint are public by nature - and the
// private key is never read out of the file.
app.get('/api/ssh/status', async (req, res) => {
  const connectionId = typeof req.query.connectionId === 'string' ? req.query.connectionId : '';
  if (!connectionId) {
    return res.status(400).json({ error: 'A connectionId is required: every connection has its own key and known_hosts.' });
  }
  const connection = connectionByIdOf(connectionId);
  const publicKey = ssh.publicKeyOf(connectionId);
  const host = connection && connection.host ? sanitizeLftpHost(connection.host) : '';
  const port = parseInt(connection && connection.port, 10) || 22;
  res.json({
    connectionId,
    exists: !!publicKey,
    publicKey: publicKey || '',
    hostKey: ssh.hostKeySummary(connectionId, host, port)
  });
});

app.post('/api/ssh/generate', (req, res) => {
  const connectionId = typeof req.body.connectionId === 'string' ? req.body.connectionId : '';
  if (!connectionId) {
    return res.status(400).json({ error: 'A connectionId is required: every connection has its own key.' });
  }
  if (ssh.publicKeyOf(connectionId)) {
    return res.json({ success: true, message: 'SSH key-pair already exists for this connection.', publicKey: ssh.publicKeyOf(connectionId) });
  }
  ssh.generateKey(connectionId).then((publicKey) => {
    res.json({ success: true, message: 'SSH key-pair generated successfully.', publicKey });
  }).catch((err) => {
    console.error('Error generating SSH key-pair:', err);
    res.status(500).json({ error: `Failed to generate SSH keys: ${err.message}` });
  });
});

// Asks the server what host key it presents and compares it with what this
// connection has stored, so the settings drawer can show the fingerprint
// before anything is confirmed. The host and port come from the settings form
// when the connection has not been saved yet - the panel is edited before the
// save, and that is exactly when a first contact is worth checking.
app.post('/api/ssh/hostkey/probe', async (req, res) => {
  const connectionId = typeof req.body.connectionId === 'string' ? req.body.connectionId : '';
  if (!connectionId) return res.status(400).json({ error: 'A connectionId is required.' });
  const connection = connectionByIdOf(connectionId) || {
    host: typeof req.body.host === 'string' ? req.body.host : '',
    port: req.body.port
  };
  if (!connection.host) return res.status(404).json({ error: 'Connection not found' });
  const report = await hostKeyReport(connection, connectionId);
  if (report.state === 'error') return res.status(502).json({ error: report.error, hostKey: report });
  res.json({ success: true, hostKey: report });
});

// Records the fingerprint the user confirmed. The fingerprints that were shown
// are what is confirmed: if the server now presents something else, nothing is
// written and the answer says so.
app.post('/api/ssh/hostkey/confirm', async (req, res) => {
  const connectionId = typeof req.body.connectionId === 'string' ? req.body.connectionId : '';
  if (!connectionId) return res.status(400).json({ error: 'A connectionId is required.' });
  const connection = connectionByIdOf(connectionId) || {
    host: typeof req.body.host === 'string' ? req.body.host : '',
    port: req.body.port
  };
  const host = connection.host ? sanitizeLftpHost(connection.host) : '';
  if (!host) return res.status(400).json({ error: 'The connection has no host address to confirm a key for.' });
  const port = parseInt(connection.port, 10) || 22;
  const fingerprints = Array.isArray(req.body.fingerprints)
    ? req.body.fingerprints.filter((f) => typeof f === 'string')
    : [];
  const result = await ssh.confirmHostKey(connectionId, host, port, fingerprints);
  if (!result.ok) {
    return res.status(result.state === 'changed' ? 409 : 500).json({ error: result.error, hostKey: result });
  }
  console.log(`[SSH] Confirmed the host key of ${result.hostField} for connection ${connectionId}: ${result.stored.map((entry) => entry.fingerprint).join(', ')}`);
  res.json({ success: true, hostKey: ssh.hostKeySummary(connectionId, host, port) });
});

app.post('/api/ssh/authorize', async (req, res) => {
  const { host, port, login } = req.body;
  const connectionId = typeof req.body.connectionId === 'string' ? req.body.connectionId : '';
  if (!connectionId) {
    return res.status(400).json({ error: 'A connectionId is required: every connection authorizes its own key.' });
  }
  if (!host || !login || !req.body.pass) {
    return res.status(400).json({ error: 'Host, login, and password are required to authorize the SSH key.' });
  }
  const storedForAuthorize = connectionByIdOf(connectionId);
  if (isFtps(req.body.protocol) || (storedForAuthorize && isFtps(storedForAuthorize.protocol))) {
    return res.status(400).json({ error: 'SSH keys are for SFTP connections. An FTPS connection logs in with its password.' });
  }
  const pass = resolveMaskedPassword(req.body.pass, host, login);
  if (!pass) {
    return res.status(400).json({ error: 'No stored password found for this connection. Enter the password to authorize the SSH key.' });
  }

  const pubKeyContent = ssh.publicKeyOf(connectionId);
  if (!pubKeyContent) {
    return res.status(400).json({ error: 'SSH key-pair does not exist. Please generate keys first.' });
  }

  // The authorization itself logs in with the password, so the host key has to
  // be settled first: an unconfirmed or changed key is refused, the same way a
  // run is (4.1). A host that cannot be asked is left to the login attempt
  // below, which reports what is wrong as it always did.
  const connection = connectionByIdOf(connectionId) || { host, port };
  const hostKey = await hostKeyReport(connection, connectionId);
  if (hostKey.state === 'unknown') {
    return res.status(409).json({
      error: `The host key of ${hostKey.hostField} has not been confirmed yet. Confirm its fingerprint first.`,
      hostKey
    });
  }
  if (hostKey.state === 'changed') {
    return res.status(409).json({ error: hostKeyBlockDetail(hostKey), hostKey });
  }

  const hostVal = sanitizeLftpHost(host);
  const portVal = parseInt(port, 10) || 22;
  const loginVal = escapeLftpArg(login);
  const passVal = escapeLftpArg(pass);
  // The authorization's own logins read the connection's known_hosts too, so
  // ssh is the one that refuses a key that changed since it was confirmed.
  const connectProgram = `set sftp:connect-program "ssh -a -x${hostKeyOptions(ssh.stateFor(connectionId).knownHosts)}"\n`;

  const tempAuthKeysPath = SSH_AUTHORIZED_KEYS_TEMP;
  
  if (fs.existsSync(tempAuthKeysPath)) {
    try {
      fs.unlinkSync(tempAuthKeysPath);
    } catch (e) {}
  }

  const authProcess = spawn('lftp');
  let resolved = false;

  const timeoutId = setTimeout(() => {
    if (!resolved) {
      resolved = true;
      authProcess.kill('SIGKILL');
      res.json({ success: false, error: 'Connection timed out during SSH key authorization (15s).' });
    }
  }, 15000);

  authProcess.on('error', (err) => {
    clearTimeout(timeoutId);
    if (!resolved) {
      resolved = true;
      res.json({ success: false, error: `Failed to spawn authorization process: ${err.message}` });
    }
  });

  let cmd = `${connectProgram}open -p "${portVal}" -u "${loginVal},${passVal}" sftp://"${hostVal}"
set sftp:auto-confirm yes
set net:timeout 10
set net:max-retries 1
mkdir -f .ssh
chmod 700 .ssh
get .ssh/authorized_keys -o "${tempAuthKeysPath}"
quit
`;

  if (authProcess.stdin) {
    authProcess.stdin.on('error', (err) => {
      console.error('authProcess stdin error:', err);
    });
    try {
      authProcess.stdin.write(cmd);
      authProcess.stdin.end();
    } catch (e) {
      console.error('Error writing to authProcess stdin:', e);
    }
  }

  let stderrOutput = '';
  authProcess.stderr.on('data', (data) => {
    stderrOutput += data.toString();
  });

  authProcess.on('close', (code) => {
    clearTimeout(timeoutId);
    if (resolved) return;
    resolved = true;

    let existingContent = '';
    if (fs.existsSync(tempAuthKeysPath)) {
      try {
        existingContent = fs.readFileSync(tempAuthKeysPath, 'utf8');
      } catch (err) {
        console.error('Error reading downloaded authorized_keys:', err);
      }
    }

    if (!existingContent.includes(pubKeyContent)) {
      existingContent = existingContent.trim() + '\n' + pubKeyContent + '\n';
    }

    try {
      fs.writeFileSync(tempAuthKeysPath, existingContent);
    } catch (err) {
      return res.status(500).json({ error: `Failed to write temporary authorized_keys: ${err.message}` });
    }

    const uploadProcess = spawn('lftp');
    let uploadResolved = false;

    const uploadTimeoutId = setTimeout(() => {
      if (!uploadResolved) {
        uploadResolved = true;
        uploadProcess.kill('SIGKILL');
        res.json({ success: false, error: 'Upload timeout during SSH key authorization.' });
      }
    }, 15000);

    uploadProcess.on('error', (err) => {
      clearTimeout(uploadTimeoutId);
      if (!uploadResolved) {
        uploadResolved = true;
        res.json({ success: false, error: `Failed to spawn upload process: ${err.message}` });
      }
    });

    let uploadCmd = `${connectProgram}open -p "${portVal}" -u "${loginVal},${passVal}" sftp://"${hostVal}"
set sftp:auto-confirm yes
set net:timeout 10
set net:max-retries 1
put "${tempAuthKeysPath}" -o .ssh/authorized_keys
chmod 600 .ssh/authorized_keys
quit
`;

    if (uploadProcess.stdin) {
      uploadProcess.stdin.on('error', (err) => {
        console.error('uploadProcess stdin error:', err);
      });
      try {
        uploadProcess.stdin.write(uploadCmd);
        uploadProcess.stdin.end();
      } catch (e) {
        console.error('Error writing to uploadProcess stdin:', e);
      }
    }

    let uploadStderr = '';
    uploadProcess.stderr.on('data', (data) => {
      uploadStderr += data.toString();
    });

    uploadProcess.on('close', (uploadCode) => {
      clearTimeout(uploadTimeoutId);
      if (uploadResolved) return;
      uploadResolved = true;

      try {
        if (fs.existsSync(tempAuthKeysPath)) {
          fs.unlinkSync(tempAuthKeysPath);
        }
      } catch (e) {
        console.error('Error deleting temp authorized_keys file:', e);
      }

      if (uploadCode === 0) {
        // The cached config is frozen (lib/config.js); clearing the password
        // happens on the clone a save mutates.
        saveConfig((draft) => {
          const connection = (draft.connections || []).find(c => c.host === host && c.login === login);
          if (connection) connection.pass = '';
        });
        res.json({ success: true, message: 'SSH public key has been successfully installed and authorized on the remote server! Connection password has been cleared.' });
      } else {
        res.json({ success: false, error: maskSecrets(uploadStderr.trim(), [passVal, pass]) || `Upload failed with exit code ${uploadCode}` });
      }
    });
  });
});

app.get('/api/config', (req, res) => {
  res.json(configForClient());
});

// The job editor calls this only when ownership fixing is enabled and a local
// folder is entered. Keep mount inspection off /api/config and /api/status;
// resolving a path and checking statfs are bounded because either can touch a
// hard NFS mount whose server is away.
app.get('/api/ownership-capability', async (req, res) => {
  const localPath = req.query.path;
  if (typeof localPath !== 'string' || localPath.length > 4096) {
    return res.status(400).json({ error: 'A local folder path is required.' });
  }

  // This short-circuits before any filesystem lookup for fully non-root mode.
  const runtime = ownershipRuntimeCapability();
  if (!runtime.available) return res.json(runtime);

  const config = getConfig();
  const resolved = await resolveAllowedLocalPath(
    localPath,
    config.allowedLocalRoots || DEFAULT_ALLOWED_LOCAL_ROOTS,
    { timeoutMs: 1500 }
  );
  if (!resolved.allowed) return res.json({ available: false, reason: resolved.error });

  res.json(await checkOwnershipCapability(resolved.realPath, { timeoutMs: 1500 }));
});

// Saving posts the stored shape back: the globals, the connections and the
// jobs, with every secret still holding the mask meaning "keep what is
// stored". The one write-side rule the profile translation layer used to
// carry survives here (2.1): every job's `enabled` is derived from its own
// switches, so a job whose cron is off can never be left scheduled by a
// stale flag - and nothing a save did not touch changes, which is what lets
// rebuildChangedJobs rebuild only the jobs that really differ.
app.post('/api/config', async (req, res) => {
  // sessionSecret and authPass must never be settable directly from the client:
  // sessionSecret is the server's session-signing key (accepting a client-supplied
  // value would let anyone forge admin session cookies), and authPass is only ever
  // allowed to be set via the hashPassword() path below, never as a raw value.
  delete req.body.sessionSecret;
  delete req.body.authPass;

  const storedConfig = getConfig();
  // The stored config is frozen (lib/config.js's cache) and a shallow spread
  // would alias its nested connections into the object restoreMaskedSecrets()
  // writes credentials back into - so clone the merge, not just its top level.
  const newConfig = structuredClone({ ...storedConfig, ...req.body });

  try {
    newConfig.allowedLocalRoots = normalizeAllowedLocalRoots(newConfig.allowedLocalRoots);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  // The client is never sent real SFTP passwords or the MFA secret, only a mask.
  // Swap the stored values back in before anything below validates or persists,
  // otherwise saving an unrelated setting would overwrite every credential with
  // the literal mask string.
  restoreMaskedSecrets(newConfig, storedConfig);

  // Validate global averageSpeedDays
  const avgDaysVal = parseInt(newConfig.averageSpeedDays, 10);
  if (isNaN(avgDaysVal) || avgDaysVal < 1 || avgDaysVal > 90) {
    return res.status(400).json({ error: 'Average Speed Days must be a valid integer between 1 and 90.' });
  }
  newConfig.averageSpeedDays = avgDaysVal;

  // Handle password hashing if provided
  let passwordChanged = false;
  if (req.body.authPassword) {
    const plainPass = String(req.body.authPassword).trim();
    if (plainPass.length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters long.' });
    }
    newConfig.authPass = auth.hashPassword(plainPass);
    passwordChanged = true;
  }
  delete newConfig.authPassword;

  // Validate global auth/mfa configurations
  if (newConfig.authEnabled) {
    newConfig.authUser = String(newConfig.authUser || '').trim();
    if (!newConfig.authUser) {
      return res.status(400).json({ error: 'Username is required when authentication is enabled.' });
    }
    if (!newConfig.authPass) {
      return res.status(400).json({ error: 'Password is required when authentication is enabled.' });
    }
    if (newConfig.mfaEnabled && !newConfig.mfaSecret) {
      return res.status(400).json({ error: 'MFA Secret is required when MFA is enabled.' });
    }
  }

  // The connections and the jobs are the stored shape or they are nothing;
  // a posted job needs an id, a direction and a connection that exists, and
  // its cron schedule has to parse when the schedule is on.
  if (newConfig.connections !== undefined && !Array.isArray(newConfig.connections)) {
    return res.status(400).json({ error: 'connections must be an array' });
  }
  if (newConfig.jobs !== undefined && !Array.isArray(newConfig.jobs)) {
    return res.status(400).json({ error: 'jobs must be an array' });
  }
  // The protocol is 'sftp' or 'ftps' and nothing else, and certificate
  // verification is a boolean that defaults to on: whatever a client posts,
  // the store only ever holds the two shapes the script builders read.
  for (const connection of newConfig.connections || []) {
    if (!connection || typeof connection !== 'object') continue;
    connection.protocol = connectionProtocol(connection.protocol);
    connection.ftpsVerifyCertificate = connection.ftpsVerifyCertificate !== false;
  }
  const connectionIds = new Set((newConfig.connections || []).map((c) => c && c.id).filter(Boolean));
  const jobIds = new Set();
  for (const job of newConfig.jobs || []) {
    if (!job || typeof job !== 'object' || !job.id || typeof job.id !== 'string') {
      return res.status(400).json({ error: 'Every job needs a string id.' });
    }
    if (jobIds.has(job.id)) {
      return res.status(400).json({ error: `Duplicate job id "${job.id}".` });
    }
    jobIds.add(job.id);
    // A job's name is an optional label; an empty one is no name at all.
    const jobName = normalizeJobName(job.name);
    if (jobName) job.name = jobName; else delete job.name;
    if (job.direction !== 'push' && job.direction !== 'pull') {
      return res.status(400).json({ error: `Job "${job.id}" has no direction (push or pull).` });
    }
    if (!connectionIds.has(job.connectionId)) {
      return res.status(400).json({ error: `Job "${job.id}" names no stored connection.` });
    }
    const isPull = job.direction === 'pull';
    const cronEnabled = isPull ? job.pullCronEnabled : job.pushCronEnabled;
    const schedule = isPull ? job.pullCronSchedule : job.pushCronSchedule;
    if (cronEnabled && schedule && !cron.validate(schedule)) {
      return res.status(400).json({ error: `Invalid cron schedule in job "${job.id}".` });
    }
  }

  // A local folder is never accepted merely because its text looks contained:
  // resolve existing symlinks before saving, and check the same rule again
  // immediately before a run. An unchanged job already disabled by migration
  // may still be carried through an unrelated settings save while its owner
  // repairs it.
  const rootsChanged = JSON.stringify(newConfig.allowedLocalRoots) !== JSON.stringify(storedConfig.allowedLocalRoots || DEFAULT_ALLOWED_LOCAL_ROOTS);
  const priorJobs = new Map((storedConfig.jobs || []).filter((j) => j && j.id).map((j) => [j.id, j]));
  for (const job of newConfig.jobs || []) {
    const localPath = localFolderForJob(job);
    if (typeof localPath !== 'string' || localPath.trim() === '') continue;
    const result = await validateJobLocalPaths(job, newConfig.allowedLocalRoots);
    if (!result.allowed) {
      const prior = priorJobs.get(job.id);
      const priorLocalPath = localFolderForJob(prior);
      if (prior && prior.storageBlocked && priorLocalPath === localPath && !rootsChanged) {
        job.storageBlocked = true;
        job.storageBlockedReason = prior.storageBlockedReason;
        job.enabled = false;
        continue;
      }
      return res.status(400).json({ error: `Job "${job.id}" has an unsafe local folder: ${result.error}` });
    }
    delete job.storageBlocked;
    delete job.storageBlockedReason;
  }

  // Changing the password must actually revoke access for anyone holding an
  // old session cookie - otherwise "change your password", the standard
  // response to a suspected compromise, does nothing for up to the 30-day
  // token lifetime. Session tokens are HMAC'd with sessionSecret and there is
  // no server-side session store, so rotating the secret is what invalidates
  // them. The current admin is re-issued a fresh cookie below so they aren't
  // signed out by their own password change.
  if (passwordChanged) {
    newConfig.sessionSecret = crypto.randomBytes(32).toString('hex');
  }

  if (saveConfig((draft) => {
    Object.assign(draft, newConfig);
    // A migration-era config may still carry the old profile keys; no
    // reader is left, so a save is what finally drops them.
    delete draft.activeProfileId;
    delete draft.profiles;
    for (const job of draft.jobs || []) {
      delete job.storageBlocked;
      delete job.storageBlockedReason;
      const postedJob = (newConfig.jobs || []).find((candidate) => candidate && candidate.id === job.id);
      if (postedJob && postedJob.storageBlocked) {
        job.storageBlocked = true;
        job.storageBlockedReason = postedJob.storageBlockedReason;
      }
      job.enabled = deriveJobEnabled(job);
    }
  })) {
    if (passwordChanged && newConfig.authEnabled && newConfig.authUser) {
      res.cookie('lftp_session', auth.generateSignedToken(newConfig.authUser), {
        httpOnly: true,
        secure: req.secure,
        sameSite: 'lax',
        maxAge: 30 * 24 * 60 * 60 * 1000
      });
    }
    res.json({ success: true, config: configForClient(), sessionsRevoked: passwordChanged });
  } else {
    res.status(500).json({ error: 'Failed to write configuration file' });
  }
});

// Sends a one-off test notification for a channel as currently edited in the
// settings form, without requiring it to be saved first — the whole point is
// letting a user verify a webhook URL/token works before relying on it.
app.post('/api/notifications/test', async (req, res) => {
  const { channel } = req.body;
  if (!channel || !channel.type) {
    return res.status(400).json({ error: 'A channel configuration is required' });
  }
  const sender = notify.senders[channel.type];
  if (!sender) {
    return res.status(400).json({ error: `Unknown channel type: ${channel.type}` });
  }
  // An already-saved channel's credentials reach the form as the mask, so testing
  // it without re-typing them has to resolve against what's stored - and a
  // stored `file:<path>` credential is read here, as at send time (4.2).
  const resolvedChannel = resolveMaskedChannelSecrets(channel);
  try {
    await sender(resolveChannelSecrets(resolvedChannel), 'test', { workflow: 'push', durationSeconds: 0 });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// The stored connection a connection test speaks for: the one the form names
// when it is a stored connection, otherwise the stored connection with the same
// host and login - the fallback resolveMaskedPassword() already uses to find a
// stored password. Null for a form that has never been saved, which is the only
// case with no key and no known_hosts to test against (4.1).
function connectionForTest(connectionId, host, login) {
  const connections = getConfig().connections || [];
  if (connectionId) {
    const named = connections.find((c) => c && c.id === connectionId);
    if (named) return named;
  }
  return connections.find((c) => c && c.host === host && c.login === login) || null;
}

// The connection test of an FTPS connection: one explicit-TLS login and a
// listing. There is no host key to settle; lftp refuses a certificate it
// cannot verify unless the connection turned verification off, and refuses a
// server that does not offer AUTH TLS (ssl-force), so a pass here means the
// credentials crossed an encrypted channel.
function testFtpsConnection(res, { host, port, login, pass, verifyCertificate }) {
  const passVal = pass ? escapeLftpArg(pass) : '';
  const testProcess = spawn('lftp');
  let resolved = false;
  const finish = (body) => {
    if (resolved) return;
    resolved = true;
    clearTimeout(timeoutId);
    res.json(body);
  };
  const timeoutId = setTimeout(() => {
    testProcess.kill('SIGKILL');
    finish({ success: false, error: 'Connection timed out (10s)' });
  }, 10000);
  testProcess.on('error', (err) => finish({ success: false, error: `Failed to spawn connection test: ${err.message}` }));

  let cmd = connectLines({ protocol: 'ftps', verifyCertificate, host, port, login }, passVal, '');
  cmd += 'set net:timeout 5\n';
  cmd += 'set net:max-retries 1\n';
  cmd += 'ls; quit\n';

  let output = '';
  testProcess.stdout.on('data', (data) => { output += data.toString(); });
  testProcess.stderr.on('data', (data) => { output += data.toString(); });
  testProcess.on('close', (code) => {
    if (code === 0) {
      return finish({
        success: true,
        message: verifyCertificate
          ? 'FTPS connection successful (explicit TLS, certificate verified).'
          : 'FTPS connection successful (explicit TLS). The certificate was not verified.'
      });
    }
    const errMsg = (output || `Failed with exit code ${code}`).trim();
    finish({ success: false, error: maskSecrets(errMsg, [passVal, pass]) });
  });

  if (testProcess.stdin) {
    testProcess.stdin.on('error', (err) => console.error('testProcess stdin error:', err));
    try {
      testProcess.stdin.write(cmd);
      testProcess.stdin.end();
    } catch (e) {
      console.error('Error writing to testProcess stdin:', e);
    }
  }
}

// The connection test the editor's button calls (4.1). It logs in once through
// lftp and reports what happened. A saved connection is tested with its own key
// and its own known_hosts, and its host key has to be settled first: an
// unconfirmed or changed key is reported as that, plainly, rather than as ssh's
// bare "Host key verification failed".
app.post('/api/test-connection', async (req, res) => {
  const { host, port, login } = req.body;
  if (!host || !login) {
    return res.status(400).json({ error: 'Host and login are required to test connection.' });
  }
  const pass = resolveMaskedPassword(req.body.pass, host, login);
  const connectionId = typeof req.body.connectionId === 'string' ? req.body.connectionId : '';

  const hostVal = sanitizeLftpHost(host);
  const protocol = connectionProtocol(req.body.protocol);
  const portVal = parseInt(port, 10) || defaultPortFor(protocol);
  const loginVal = escapeLftpArg(login);

  if (isFtps(protocol)) {
    return testFtpsConnection(res, {
      host: hostVal, port: portVal, login, pass,
      verifyCertificate: req.body.ftpsVerifyCertificate !== false
    });
  }

  const connection = connectionForTest(connectionId, host, login);
  let connectionSsh;
  let hostKeyOptionsForTest;
  let tempKnownHosts = null;
  let hostKeyVerified = false;

  if (connection) {
    const report = await hostKeyReport({ host: hostVal, port: portVal }, connection.id);
    if (report.state === 'unknown') {
      return res.json({
        success: false,
        hostKey: report,
        error: `The host key of ${report.hostField} has not been confirmed for connection ${connection.id} yet. ` +
          "Open the connection's SSH panel, check the fingerprint and confirm it, then test again."
      });
    }
    if (report.state === 'changed') {
      return res.json({
        success: false,
        hostKey: report,
        error: hostKeyBlockDetail(report)
      });
    }
    // Confirmed, or a host that could not be asked: the login itself decides
    // that, and ssh refuses a key that changed since it was confirmed.
    connectionSsh = ssh.stateFor(connection.id);
    hostKeyOptionsForTest = hostKeyOptions(connectionSsh.knownHosts);
    hostKeyVerified = report.state === 'confirmed';
  } else {
    // A form that has not been saved. There is no key and no known_hosts to
    // pin against yet, so this checks the credentials only and says so: the key
    // is accepted into a scratch file that is deleted once the test is over and
    // that no run, Explorer transfer or startup reconciliation ever reads -
    // those read the known_hosts of the connection they belong to.
    tempKnownHosts = path.join(os.tmpdir(), `lsm-test-connection-${process.pid}-${Date.now()}.known_hosts`);
    try {
      fs.writeFileSync(tempKnownHosts, '', { mode: 0o600 });
    } catch (err) {
      return res.json({ success: false, error: `Could not prepare the connection test: ${err.message}` });
    }
    connectionSsh = { hasKey: false, keyPath: null };
    hostKeyOptionsForTest = ` -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=${tempKnownHosts}`;
  }

  const hasKey = connectionSsh.hasKey;
  const passVal = pass ? escapeLftpArg(pass) : (hasKey ? 'dummy' : '');
  const dropTempKnownHosts = () => {
    if (!tempKnownHosts) return;
    try { fs.rmSync(tempKnownHosts, { force: true }); } catch (e) { /* nothing left to do */ }
  };

  const testProcess = spawn('lftp');
  let resolved = false;

  const timeoutId = setTimeout(() => {
    if (!resolved) {
      resolved = true;
      testProcess.kill('SIGKILL');
      dropTempKnownHosts();
      res.json({ success: false, error: 'Connection timed out (10s)' });
    }
  }, 10000);

  testProcess.on('error', (err) => {
    clearTimeout(timeoutId);
    if (!resolved) {
      resolved = true;
      dropTempKnownHosts();
      res.json({ success: false, error: `Failed to spawn connection test: ${err.message}` });
    }
  });

  let cmd = `set sftp:connect-program "ssh -a -x${hostKeyOptionsForTest} -o ConnectTimeout=5 -o ServerAliveInterval=5 -o ServerAliveCountMax=2${hasKey ? ` -i ${connectionSsh.keyPath}` : ''}"\n`;
  cmd += `open -p "${portVal}" -u "${loginVal},${passVal}" sftp://"${hostVal}"\n`;
  cmd += `set sftp:auto-confirm yes\n`;
  cmd += `set net:timeout 5\n`;
  cmd += `set net:max-retries 1\n`;
  cmd += `ls; quit\n`;

  if (testProcess.stdin) {
    testProcess.stdin.on('error', (err) => {
      console.error('testProcess stdin error:', err);
    });
    try {
      testProcess.stdin.write(cmd);
      testProcess.stdin.end();
    } catch (e) {
      console.error('Error writing to testProcess stdin:', e);
    }
  }

  let stderrOutput = '';
  testProcess.stderr.on('data', (data) => {
    stderrOutput += data.toString();
  });

  let stdoutOutput = '';
  testProcess.stdout.on('data', (data) => {
    stdoutOutput += data.toString();
  });

  testProcess.on('close', (code) => {
    clearTimeout(timeoutId);
    if (resolved) return;
    resolved = true;
    dropTempKnownHosts();

    if (code === 0) {
      return res.json({
        success: true,
        hostKeyVerified,
        message: hostKeyVerified
          ? 'SFTP connection successful.'
          : 'The credentials work, but the host key is not verified: save the connection, then check and confirm its fingerprint in its SSH panel.'
      });
    }
    const errMsg = stderrOutput || stdoutOutput || `Failed with exit code ${code}`;
    res.json({ success: false, error: maskSecrets(ssh.describeSshError(errMsg, hostVal, portVal).trim(), [passVal, pass]) });
  });
});



app.get('/api/history', (req, res) => {
  res.json(getHistory());
});

app.post('/api/sync/start/:jobId', (req, res) => {
  const { jobId } = req.params;
  const run = runs.get(jobId);
  const job = resolveJob(jobId);
  if (!job || !run) {
    return res.status(404).json({ error: 'Job not found' });
  }
  const label = workflowLabel(run.direction);
  if (run.status === 'paused') {
    return res.status(400).json({ error: `${label} sync of job ${jobId} is paused` });
  }
  if (run.isSyncing) {
    return res.status(400).json({ error: `${label} sync of job ${jobId} is already running` });
  }
  // A wedge on this job's own run is the one refusal left (2.9): nothing of
  // the job may start while its stuck process lives. Anything else the run
  // guard would object to is the previous run's after-run cleanup still
  // winding down, and a start in that window is queued behind it (A12)
  // rather than refused.
  if (run.wedged) {
    return res.status(409).json({ error: runner.syncBlockReason(run) });
  }
  const queued = !!runner.syncBlockReason(run);
  setTimeout(() => runner.runSync(jobId), 0);
  return res.json({ success: true, message: `${label} sync of job ${jobId} ${queued ? 'queued' : 'started'}` });
});

// Clears a wedged state (or a run lock held by leftover processes) by hand,
// for the one job the dashboard asked about.
app.post('/api/sync/reset-guard/:jobId', (req, res) => {
  const { jobId } = req.params;
  const run = runs.get(jobId);
  if (!run) {
    return res.status(404).json({ error: 'Job not found' });
  }
  runner.resetRunGuard(jobId);
  return res.json({ success: true, runGuard: runner.runGuardSnapshot() });
});

// 503 when a sync is wedged, has run past SYNC_MAX_RUNTIME_MINUTES, or its
// lftp/ssh processes are piling up. Read by the image's HEALTHCHECK, so the
// container shows "unhealthy" instead of looking fine while stuck.
app.get('/api/health', (req, res) => {
  const health = runner.healthSnapshot();
  res.status(health.healthy ? 200 : 503).json(health);
});

app.post('/api/sync/stop/:jobId', (req, res) => {
  const { jobId } = req.params;
  const run = runs.get(jobId);
  if (!run) {
    return res.status(404).json({ error: 'Job not found' });
  }
  const workflow = run.direction;
  const label = workflowLabel(workflow);
  if (!run.activeProcess) {
    return res.status(400).json({ error: `${label} sync of job ${jobId} is not running` });
  }
  runner.killSyncProcessTree(run);
  const killMsg = `\n[System] ${label} sync of job ${jobId} execution aborted by user.\n`;
  logLine(run, killMsg);
  return res.json({ success: true, message: `${label} termination signal sent` });
});

app.post('/api/sync/pause/:jobId', (req, res) => {
  const { jobId } = req.params;
  const run = runs.get(jobId);
  if (!run) {
    return res.status(404).json({ error: 'Job not found' });
  }
  const workflow = run.direction;
  const label = workflowLabel(workflow);
  if (run.status === 'paused') {
    return res.json({ success: true, message: `${label} sync of job ${jobId} already paused` });
  }
  if (run.status !== 'running' || !run.activeProcess) {
    return res.status(400).json({ error: `${label} sync of job ${jobId} is not running` });
  }
  signalTree(getDescendantPids(run.activeProcess.pid), 'SIGSTOP');
  run.status = 'paused';
  run.pausedAt = new Date();
  const pauseMsg = `\n[System] ${label} sync of job ${jobId} paused by user.\n`;
  logLine(run, pauseMsg);
  runner.broadcastSyncStatus();
  return res.json({ success: true, message: `${label} sync of job ${jobId} paused` });
});

app.post('/api/sync/resume/:jobId', (req, res) => {
  const { jobId } = req.params;
  const run = runs.get(jobId);
  if (!run) {
    return res.status(404).json({ error: 'Job not found' });
  }
  const workflow = run.direction;
  const label = workflowLabel(workflow);
  if (run.status === 'running') {
    return res.json({ success: true, message: `${label} sync of job ${jobId} already running` });
  }
  if (run.status !== 'paused' || !run.activeProcess) {
    return res.status(400).json({ error: `${label} sync of job ${jobId} is not paused` });
  }
  resumeSyncProcessTree(run.activeProcess.pid);
  run.status = 'running';
  run.pausedAt = null;
  const resumeMsg = `\n[System] ${label} sync of job ${jobId} resumed by user.\n`;
  logLine(run, resumeMsg);
  runner.broadcastSyncStatus();
  return res.json({ success: true, message: `${label} sync of job ${jobId} resumed` });
});

// Pause / resume / abort for File Explorer transfers. Deliberately separate
// from /api/sync/* : those act on the sync state machine's single
// activeProcess, whereas Explorer transfers are an arbitrary set of concurrent
// jobs with no sync state at all. Signalling itself is identical — the whole
// descendant tree, since `script` puts lftp in its own session (see
// getDescendantPids).
app.post('/api/explorer/transfer/:workflow/:action', (req, res) => {
  const { workflow, action } = req.params;
  if (workflow !== 'push' && workflow !== 'pull') {
    return res.status(400).json({ error: 'Invalid workflow parameter' });
  }
  const jobs = explorer.explorerJobsFor(workflow);
  const label = workflow === 'push' ? 'Push' : 'Pull';

  if (action === 'abort') {
    // Set before killing: a batch loop's next request must be refused even if
    // it arrives while the current process is still dying.
    explorer.explorerAbortRequested[workflow] = Date.now();
    const count = jobs.length;
    for (const job of jobs) {
      try {
        // `script` exits 0 when SIGTERM'd, so without this flag the close
        // handler can't distinguish a killed transfer from a completed one -
        // it would report success and fire an explorerSuccess notification.
        job.aborted = true;
        const tree = getDescendantPids(job.proc.pid);
        if (job.paused) signalTree(tree, 'SIGCONT');
        signalTree(tree, 'SIGTERM');
        setTimeout(() => {
          try { signalTree(getDescendantPids(job.proc.pid), 'SIGKILL'); } catch (e) { /* already gone */ }
        }, 5000);
      } catch (err) {
        console.error('[Explorer] Failed to abort transfer:', err.message);
      }
    }
    // The transfers are an arbitrary set of them, so this line names no job:
    // it goes to the app log rather than being pinned on one of them (4.3).
    const msg = `[Explorer] ${label} transfer aborted by user.\n`;
    logLine(null, msg);
    return res.json({ success: true, aborted: count });
  }

  if (jobs.length === 0) {
    return res.status(400).json({ error: `No ${label} Explorer transfer is running` });
  }

  if (action === 'pause' || action === 'resume') {
    const pausing = action === 'pause';
    for (const job of jobs) {
      try {
        const tree = getDescendantPids(job.proc.pid);
        if (pausing) {
          signalTree(tree, 'SIGSTOP');
        } else {
          // Second SIGCONT for the same `script` settling quirk the sync
          // resume path documents.
          signalTree(tree, 'SIGCONT');
          setTimeout(() => signalTree(getDescendantPids(job.proc.pid), 'SIGCONT'), 300);
        }
        job.paused = pausing;
      } catch (err) {
        console.error(`[Explorer] Failed to ${action} transfer:`, err.message);
      }
    }
    const msg = `[Explorer] ${label} transfer ${pausing ? 'paused' : 'resumed'} by user.\n`;
    logLine(null, msg);
    explorer.broadcastTransfers(workflow);
    return res.json({ success: true });
  }

  return res.status(400).json({ error: 'Invalid action' });
});

// The log of one job, or the app log for the lines that belong to no job
// (4.3). There is no push or pull log any more: a direction is not a target,
// so asking for one is a 404 that says where the logs went.
function logTargetParam(req, res) {
  const target = req.params.target;
  if (target === APP_TARGET) return APP_TARGET;
  if (resolveJob(target)) return target;
  res.status(404).json({ error: `Logs are kept per job: "${target}" is neither a job id nor "${APP_TARGET}".` });
  return null;
}

app.get('/api/logs/:target', (req, res) => {
  const target = logTargetParam(req, res);
  if (target === null) return;
  const logFile = logFileFor(target);
  try {
    if (!fs.existsSync(logFile)) {
      return res.send('');
    }
    const data = fs.readFileSync(logFile, 'utf8');
    const lines = data.split('\n');
    const limit = parseInt(req.query.lines, 10) || 500;
    let result = lines.slice(-limit).join('\n');
    if (req.query.redact === 'true') {
      result = redactIdentifiers(result, getConfig());
    }
    if (req.query.clean === 'true') {
      result = filterLogText(result, 1) || '';
    }
    // Without an explicit type, Express defaults a string response to
    // text/html - log content is never meant to be parsed as markup (e.g.
    // the [host]/[user] redaction placeholders above, or any coincidental
    // "<...>" in a filename, would otherwise silently vanish when viewed
    // directly in a browser tab instead of downloaded).
    res.type('text/plain').send(result);
  } catch (err) {
    res.status(500).send('Error reading logs');
  }
});

app.post('/api/logs/:target/clear', (req, res) => {
  const target = logTargetParam(req, res);
  if (target === null) return;
  const logFile = logFileFor(target);
  try {
    fs.writeFileSync(logFile, '');
    broadcast({ type: 'clear_logs', target });
    const what = target === APP_TARGET ? 'the app log' : `the log of job ${target}`;
    return res.json({ success: true, message: `Cleared ${what} on the server.` });
  } catch (err) {
    console.error('Error clearing logs:', err);
    return res.status(500).json({ error: 'Failed to clear logs on server.' });
  }
});

app.post('/api/history/clear', (req, res) => {
  // Empties what the app serves and the jsonl it writes. The legacy
  // history.json stays on disk untouched: it is read once at start and
  // never written again (2.3).
  try {
    history.clear();
    broadcast({
      type: 'history_update',
      history: [],
      pushAverageSpeed30Days: { speedMbps: 0, speedMBs: 0 },
      pullAverageSpeed30Days: { speedMbps: 0, speedMBs: 0 }
    });
    return res.json({ success: true, message: 'Speed history cleared on server.' });
  } catch (err) {
    console.error('Error clearing speed history:', err);
    return res.status(500).json({ error: 'Failed to clear speed history on server.' });
  }
});

// Get auth status (public)
app.get('/api/auth/status', (req, res) => {
  const currentConfig = getConfig();
  res.json({
    authEnabled: !!currentConfig.authEnabled,
    mfaEnabled: !!currentConfig.mfaEnabled
  });
});

// Login endpoint
app.post('/api/auth/login', loginLimiter, (req, res) => {
  const currentConfig = getConfig();
  if (!currentConfig.authEnabled) {
    return res.json({ success: true, message: 'Authentication is disabled.' });
  }

  const { username, password, mfaCode } = req.body;
  if (!username || !password) {
    return res.status(400).json({ error: 'Username and password are required.' });
  }

  // Always run the scrypt check, so a wrong username takes as long as a wrong
  // password and response times don't reveal which usernames exist.
  const passwordOk = auth.verifyPassword(String(password), currentConfig.authPass);
  if (!auth.safeCompare(username, currentConfig.authUser) || !passwordOk) {
    dispatchNotification('authAlert', { username });
    return res.status(401).json({ error: 'Invalid username or password.' });
  }

  if (currentConfig.mfaEnabled) {
    if (!mfaCode) {
      return res.status(400).json({ error: 'MFA code is required.' });
    }
    const step = auth.matchTOTP(String(mfaCode), currentConfig.mfaSecret);
    if (step === -1 || step <= auth.lastUsedTotpStep) {
      dispatchNotification('authAlert', { username });
      return res.status(401).json({ error: step === -1 ? 'Invalid MFA verification code.' : 'That code was already used. Wait for the next one.' });
    }
    auth.lastUsedTotpStep = step;
  }

  const token = auth.generateSignedToken(username);
  res.cookie('lftp_session', token, {
    httpOnly: true,
    // req.secure reflects X-Forwarded-Proto from the reverse proxy (trust proxy is
    // set above), so the cookie gets the Secure flag when reached over HTTPS —
    // whether that's a direct TLS connection or a proxy terminating TLS in front
    // of this plain-HTTP container — and is omitted for plain local HTTP use.
    secure: req.secure,
    sameSite: 'lax',
    maxAge: 30 * 24 * 60 * 60 * 1000 // 30 days
  });

  return res.json({ success: true });
});

// Logout endpoint
app.post('/api/auth/logout', (req, res) => {
  res.clearCookie('lftp_session');
  return res.json({ success: true });
});

// Generate MFA Setup Secret (requires session verification)
app.post('/api/auth/mfa-setup', (req, res) => {
  const currentConfig = getConfig();
  // Double check authorization
  const cookieHeader = req.headers.cookie || '';
  const token = auth.parseCookie(cookieHeader, 'lftp_session');
  const username = auth.verifyToken(token);
  
  if (currentConfig.authEnabled && (!username || username !== currentConfig.authUser)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  // 32 base32 characters = 160 bits, the key size RFC 4226 recommends. Drawn
  // from the CSPRNG: Math.random() is predictable and must never mint secrets.
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let secret = '';
  for (let i = 0; i < 32; i++) {
    secret += chars[crypto.randomInt(chars.length)];
  }

  const userLabel = encodeURIComponent(currentConfig.authUser || 'admin');
  const qrUri = `otpauth://totp/LFTP%20Sync%20Manager:${userLabel}?secret=${secret}&issuer=LFTP%20Sync%20Manager`;

  return res.json({ secret, qrUri });
});

// Verify MFA setup code (requires session verification)
app.post('/api/auth/mfa-verify', (req, res) => {
  const currentConfig = getConfig();
  const cookieHeader = req.headers.cookie || '';
  const token = auth.parseCookie(cookieHeader, 'lftp_session');
  const username = auth.verifyToken(token);
  
  if (currentConfig.authEnabled && (!username || username !== currentConfig.authUser)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { secret, code } = req.body;
  if (!secret || !code) {
    return res.status(400).json({ error: 'Secret and verification code are required.' });
  }

  if (auth.verifyTOTP(code, secret)) {
    return res.json({ success: true });
  } else {
    return res.status(400).json({ error: 'Verification failed. Please check the code.' });
  }
});

// WebSocket Server Handler
wss.on('connection', (ws) => {
  console.log('[WS] Client connected');
  
  // Send current status on connect
  ws.send(JSON.stringify({
    type: 'init',
    jobs: jobsStatus(),
    pushTransfers: Object.values(explorer.pushTransfers),
    pullTransfers: Object.values(explorer.pullTransfers),
    runGuard: runner.runGuardSnapshot(),
    history: getHistory(),
    pushAverageSpeed30Days: getAverageSpeed30Days('push'),
    pullAverageSpeed30Days: getAverageSpeed30Days('pull')
  }));

  ws.on('close', () => {
    console.log('[WS] Client disconnected');
  });
});

// ------------------------------------------- SIGTERM: shut down what is running (2.4)
//
// `docker stop` (and anything else that ends the container politely) sends
// SIGTERM. Without a handler Node dies on the spot: the run's close handler
// never fires, whatever the run left in <dir>_lftp stays there and nothing
// records that a run was in flight at all (finding A36). Here every running
// run is first recorded as interrupted (synchronously, so the history line
// and the in-flight marker are gone before anything else happens), then its
// process tree is signalled and it gets one bounded attempt at its remote
// cleanup — bounded by the cleanup's own 45 s kill timer and, in practice,
// by the stop timeout docker was given. The startup reconciliation repairs
// whatever the attempt did not finish. Then the app exits.
let shuttingDown = false;
const SHUTDOWN_CLEANUP_CAP_MS = 50000;

process.on('SIGTERM', () => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('[System] SIGTERM received: recording running runs as interrupted and shutting down.');
  stopPushWatchers();
  for (const task of cronJobs.values()) task.stop();

  const pending = [];
  for (const run of runs.values()) {
    // A queued run never started (2.6): nothing is in flight, nothing to
    // clean up, and recording it as interrupted would be a lie about a run
    // that never touched the remote. It simply does not happen.
    if (run.status === 'queued') {
      run.isSyncing = false;
      run.status = 'idle';
      continue;
    }
    if (!run.isSyncing) continue;
    const startedAt = run.startTime instanceof Date ? run.startTime.getTime() : NaN;
    const durationSeconds = Number.isFinite(startedAt) && startedAt > 0
      ? Math.max(0, Math.floor((Date.now() - startedAt) / 1000))
      : 0;
    // The close handler is told to leave this run alone before its tree is
    // signalled, so the kill below cannot run the completion path a second
    // time over the interrupted record.
    run.interrupted = true;
    runner.killSyncProcessTree(run);
    markRunInterrupted(
      { jobId: run.jobId, direction: run.direction, tag: run.tag, startedAt: run.startTime instanceof Date ? run.startTime.toISOString() : null },
      'SIGTERM while the app shuts down',
      durationSeconds
    );
    pending.push(runner.cleanupAfterInterrupt(run));
  }

  server.close(() => {});
  const cap = setTimeout(() => process.exit(0), SHUTDOWN_CLEANUP_CAP_MS);
  Promise.allSettled(pending).then(() => {
    clearTimeout(cap);
    process.exit(0);
  });
});

// Start Server
server.listen(PORT, () => {
  console.log(`=============================================`);
  console.log(`SyncHarbor running on port ${PORT}`);
  console.log(`Config Directory: ${CONFIG_DIR}`);
  console.log(`=============================================`);
});
