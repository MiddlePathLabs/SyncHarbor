'use strict';
// The connections-and-jobs config schema (decisions 3 and 4), its one-way
// boot migration, and the run-config view of one job.
//
// config.json holds `connections[]` and `jobs[]`; auth, MFA and the session
// secret stay global. Each profile of the old schema became one connection
// plus a pull and a push job, once, at boot (2.1). The profile translation
// layer that kept the web API speaking the old shape went with the UI it
// existed for (2.11); what stays here is the migration an old config.json
// still needs on first start and jobRunConfig(), the one job-shaped config
// the runner, the explorer and the reconcile scripts consume.
//
// migrateConfig() is a pure function over a parsed object (the plan's bound
// on the one step a container restart cannot undo): no filesystem, no clock.
// migrateConfigFile() is the boot half — backups first, then the pure mapping
// — and hands its result to the config store, which owns every write.

const fs = require('fs');
const path = require('path');
const { DEFAULT_ALLOWED_LOCAL_ROOTS, applyLocalPathPolicy } = require('./local-paths');

// ---------------------------------------------------------- the key partition
//
// Every key of a profile has exactly one home in the new schema. That rule is
// what makes the translation invertible, key for key: a key absent from the
// profile is absent from its job, and a key the migration does not know lands
// on the connection and comes back unchanged.

// The folder pairs, with their inverted meanings: a pull reads the folder the
// old UI called the push remote and writes the local pull folder; a push the
// other way round. The old names were inverted (pull read remotePushDir); the
// job says what it does rather than which form section owned the field.
const PULL_FOLDERS = { source: 'remotePushDir', target: 'localPullDir' };
const PUSH_FOLDERS = { source: 'localPushDir', target: 'remotePullDir' };

// The direction's switches, kept verbatim on its job so a translated-back
// profile is exactly the profile that was migrated — including a profile that
// is not active and so has a disabled job. `enabled` on the job is the
// derived switch the scheduler reads (2.5); it is recomputed on every write.
const PULL_SWITCHES = ['pullEnabled', 'pullCronEnabled', 'pullCronSchedule'];
const PUSH_SWITCHES = ['pushEnabled', 'pushCronEnabled', 'pushCronSchedule', 'pushWatchEnabled'];

// Behaviour both directions share. Each job keeps its own copy exactly as the
// profile had it; delete and dry run carry the names the plan gives them.
const JOB_FLAGS = { syncDelete: 'delete', syncDryRun: 'dryRun' };
const JOB_VERBATIM = [
  'syncOnlyMissing', 'syncIgnoreTime', 'excludePatterns', 'includePatterns',
  'throttleEnabled', 'throttleDownloadLimit', 'throttleUploadLimit',
  'throttleScheduleStart', 'throttleScheduleEnd', 'throttleScheduleDays'
];

// Everything else — id, name, host, port, login, pass, the transfer tuning,
// the notification channels and any key this version does not know — is
// connection state and stays on the connection.
const JOB_HOMED_KEYS = new Set([
  ...Object.values(PULL_FOLDERS), ...Object.values(PUSH_FOLDERS),
  ...PULL_SWITCHES, ...PUSH_SWITCHES,
  ...Object.keys(JOB_FLAGS), ...JOB_VERBATIM
]);

// The flat, pre-profiles layout. The root fields a flat config kept at the
// top level move into the default connection and are cleaned from the root,
// the way the store's own legacy step cleaned them.
const FLAT_ROOT_FIELDS = [
  'host', 'port', 'login', 'pass', 'localPushDir', 'remotePullDir',
  'remotePushDir', 'localPullDir', 'nfile', 'nsegment', 'minchunk',
  'pushEnabled', 'pushCronEnabled', 'pushCronSchedule', 'pushWatchEnabled',
  'pullEnabled', 'pullCronEnabled', 'pullCronSchedule', 'throttleEnabled',
  'throttleDownloadLimit', 'throttleUploadLimit', 'throttleScheduleStart',
  'throttleScheduleEnd', 'throttleScheduleDays', 'excludePatterns',
  'includePatterns', 'syncDelete', 'syncDryRun', 'syncOnlyMissing',
  'remoteDir', 'localDir', 'cronSchedule', 'cronEnabled', 'subdirs',
  'syncMode', 'activeSubdirs'
];

// Copies one own enumerable key, preserving absence: a key the source does not
// have is not invented on the destination.
function copyOwn(src, dst, key, as) {
  if (src && typeof src === 'object' && key in src) dst[as || key] = src[key];
}

// The handover's rule: a pull job runs only if its profile was the active one
// and had that direction scheduled; a push job also counts the watcher.
function jobEnabled(profile, direction, isActive) {
  if (direction === 'pull') {
    return isActive === true && profile.pullEnabled === true && profile.pullCronEnabled === true;
  }
  return isActive === true && profile.pushEnabled === true &&
    (profile.pushCronEnabled === true || profile.pushWatchEnabled === true);
}

function buildConnection(profile) {
  const connection = {};
  for (const key of Object.keys(profile)) {
    if (!JOB_HOMED_KEYS.has(key)) connection[key] = profile[key];
  }
  return connection;
}

function buildJob(profile, direction, isActive) {
  const folders = direction === 'pull' ? PULL_FOLDERS : PUSH_FOLDERS;
  const job = {
    id: `${profile.id}-${direction}`,
    connectionId: profile.id,
    direction,
    transferMode: 'move',
    enabled: jobEnabled(profile, direction, isActive)
  };
  copyOwn(profile, job, folders.source, 'source');
  copyOwn(profile, job, folders.target, 'target');
  for (const [profileKey, jobKey] of Object.entries(JOB_FLAGS)) copyOwn(profile, job, profileKey, jobKey);
  for (const key of JOB_VERBATIM) copyOwn(profile, job, key);
  for (const key of (direction === 'pull' ? PULL_SWITCHES : PUSH_SWITCHES)) copyOwn(profile, job, key);
  // The chown step runs after every sync today; decision 2 keeps it on for
  // migrated jobs (and off for new ones, which no write path here creates).
  job.fixOwnership = true;
  return job;
}

// The same rule minus the active-profile term, which is what the jobs API
// derives `enabled` from on every save: a job runs on its triggers only when
// its own master switch is on and one of its triggers is. A save recomputes
// it (the write-side half of 2.1's "nothing destructive gets turned on"), so
// a stored `enabled` that outlived its switches cannot keep a job scheduled.
function deriveJobEnabled(job) {
  if (!job || job.direction !== 'pull' && job.direction !== 'push') return false;
  if (job.storageBlocked) return false;
  return job.direction === 'pull'
    ? !!(job.pullEnabled && job.pullCronEnabled)
    : !!(job.pushEnabled && (job.pushCronEnabled || job.pushWatchEnabled));
}

// A flat config becomes the same default profile the config store used to
// build, with one difference: the legacy remoteDir/localDir values reach the
// jobs. The store's own flat-to-profiles step copied them onto root keys the
// profile-creation step then ignored, so they never survived; the migration
// that replaces it is where that loss stops.
function flatToProfile(parsed) {
  const dir = (legacy, explicit, fallback) =>
    parsed[explicit] !== undefined ? parsed[explicit] : (parsed[legacy] !== undefined ? parsed[legacy] : fallback);
  const flag = (key, fallback) => (parsed[key] !== undefined ? parsed[key] : fallback);
  return {
    id: 'default',
    name: 'Default Connection',
    host: parsed.host || '',
    port: parsed.port || '22',
    login: parsed.login || '',
    pass: parsed.pass || '',
    localPushDir: dir('localDir', 'localPushDir', '/local-push'),
    remotePullDir: dir('remoteDir', 'remotePullDir', '/remote-pull'),
    remotePushDir: dir('remoteDir', 'remotePushDir', '/remote-push'),
    localPullDir: dir('localDir', 'localPullDir', '/local-pull'),
    nfile: parsed.nfile || '2',
    nsegment: parsed.nsegment || '16',
    minchunk: parsed.minchunk || '1',
    pushEnabled: flag('pushEnabled', true),
    pushCronEnabled: flag('pushCronEnabled', false),
    pushCronSchedule: parsed.pushCronSchedule || '0 * * * *',
    pushWatchEnabled: flag('pushWatchEnabled', false),
    pullEnabled: flag('pullEnabled', true),
    pullCronEnabled: flag('pullCronEnabled', false),
    pullCronSchedule: parsed.pullCronSchedule || '0 * * * *',
    throttleEnabled: flag('throttleEnabled', false),
    throttleDownloadLimit: parsed.throttleDownloadLimit !== undefined ? parsed.throttleDownloadLimit : 1024,
    throttleUploadLimit: parsed.throttleUploadLimit !== undefined ? parsed.throttleUploadLimit : 512,
    throttleScheduleStart: parsed.throttleScheduleStart || '09:00',
    throttleScheduleEnd: parsed.throttleScheduleEnd || '17:00',
    throttleScheduleDays: parsed.throttleScheduleDays !== undefined ? parsed.throttleScheduleDays : [1, 2, 3, 4, 5],
    excludePatterns: parsed.excludePatterns !== undefined ? parsed.excludePatterns : '',
    includePatterns: parsed.includePatterns !== undefined ? parsed.includePatterns : '',
    syncDelete: flag('syncDelete', false),
    syncDryRun: flag('syncDryRun', false),
    syncOnlyMissing: flag('syncOnlyMissing', false)
  };
}

// True for anything that is not the connections schema yet: a profiles
// config, a flat config, or an empty object.
function needsMigration(parsed) {
  return !!parsed && typeof parsed === 'object' && !Array.isArray(parsed) &&
    !Array.isArray(parsed.connections);
}

// The pure half of the migration. Profiles become connections and jobs;
// unknown root keys are carried through untouched, so nothing a newer or
// older version wrote is lost. Already-migrated input comes back as is,
// which is what makes running it twice change nothing.
function migrateConfig(parsed) {
  if (!needsMigration(parsed)) return parsed;

  let profiles;
  let fromFlat = false;
  if (Array.isArray(parsed.profiles) && parsed.profiles.length > 0) {
    profiles = parsed.profiles;
  } else {
    profiles = [flatToProfile(parsed)];
    fromFlat = true;
  }

  const out = { ...parsed };
  if (!Array.isArray(out.allowedLocalRoots)) {
    out.allowedLocalRoots = structuredClone(DEFAULT_ALLOWED_LOCAL_ROOTS);
  }
  delete out.profiles;
  if (fromFlat) {
    for (const key of FLAT_ROOT_FIELDS) delete out[key];
    out.activeProfileId = parsed.activeProfileId !== undefined ? parsed.activeProfileId : 'default';
  }

  out.connections = [];
  out.jobs = [];
  for (const profile of profiles) {
    const isActive = !!profile && profile.id === out.activeProfileId;
    out.connections.push(buildConnection(profile));
    out.jobs.push(buildJob(profile, 'pull', isActive));
    out.jobs.push(buildJob(profile, 'push', isActive));
  }
  // activeProfileId said which profile the profile-era web API spoke for.
  // No reader is left, so the migration does not carry the dead key forward.
  delete out.activeProfileId;
  applyLocalPathPolicy(out);
  return out;
}

// ------------------------------------------------------------ the run config

// The run config of one job: the connection's fields with the job's own
// fields over them, plus the globals a run reads. Everything downstream of
// the store — the runner, the explorer, the startup reconciliation —
// consumes this one job-shaped config, so `direction`, `source` and `target`
// say what the run does and `delete`/`dryRun`/... carry the names the plan
// gives the job's own fields.
function jobRunConfig(stored, job) {
  const connection = (stored.connections || []).find(c => c && c.id === job.connectionId) || {};
  const config = { ...connection, ...job };
  // Both carry a `name`: the job's wins in the merge, so the connection's is
  // kept under its own key, and a job without a name has none of its own.
  config.name = typeof job.name === 'string' ? job.name : '';
  config.connectionName = connection.name || '';
  // Ownership fixing is a per-job option; a similarly named connection field
  // must never opt an omitted or new job into recursive permission changes.
  config.fixOwnership = job.fixOwnership === true;
  for (const key of ['authEnabled', 'authUser', 'authPass', 'mfaEnabled', 'mfaSecret',
    'sessionSecret', 'averageSpeedDays', 'maxLogLines', 'allowedLocalRoots']) {
    if (key in stored) config[key] = stored[key];
  }
  return config;
}

// A job's display name as the store keeps it: trimmed, control characters and
// line breaks removed, at most JOB_NAME_MAX characters. An empty result means
// "no name" and the caller drops the key, so the job's ID is shown instead.
// The name is only a label: the ID stays the job's key everywhere.
const JOB_NAME_MAX = 80;
function normalizeJobName(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, JOB_NAME_MAX).trim();
}

// ------------------------------------------------------------------- the boot

const backupStamp = (now) => now.toISOString().replace(/[:.]/g, '-');

// Copies config.json and history.json aside before anything is migrated.
// Nothing is deleted, and a copy that fails is logged and survived: the
// originals stay on disk either way.
function backupBeforeMigration({ configFile, historyFile, now = new Date() }) {
  const stamp = backupStamp(now);
  const backedUp = [];
  for (const file of [configFile, historyFile]) {
    if (!file) continue;
    try {
      fs.copyFileSync(file, `${file}.bak-${stamp}`);
      backedUp.push(path.basename(file));
    } catch (err) {
      if (err.code !== 'ENOENT') console.error(`[Migration] Could not back up ${file}: ${err.message}`);
    }
  }
  return backedUp;
}

// The boot step. Reads config.json and, when it holds anything other than the
// connections schema, backs both files up and returns the parsed old config
// for the store to cache and persist in its new shape. Returns null when the
// file is already migrated, missing, or unreadable — the config store owns
// the unreadable-file error.
function migrateConfigFile({ configFile, historyFile, now = new Date() }) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  } catch (err) {
    return null;
  }
  if (!needsMigration(parsed)) return null;

  const backedUp = backupBeforeMigration({ configFile, historyFile, now });
  const migrated = migrateConfig(parsed);
  for (const job of migrated.jobs || []) {
    if (job && job.storageBlocked) {
      console.warn(`[Migration] Disabled job ${job.id}: ${job.storageBlockedReason}`);
    }
  }
  const count = migrated.connections.length;
  console.log(`[Migration] Backed up ${backedUp.join(' and ') || 'nothing'} and migrated ${count} profile(s) to connections and jobs.`);
  return migrated;
}

module.exports = {
  migrateConfig, migrateConfigFile, backupBeforeMigration, jobRunConfig, deriveJobEnabled,
  normalizeJobName, JOB_NAME_MAX
};
