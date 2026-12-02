'use strict';
// Unit tests for lib/migrate.js: the one-way migration of a profiles config
// (or the flat layout older still) to connections and jobs, the job-shaped
// run config of one job, and the enabled derivation every save applies.
// The migration is a pure function over a parsed object, so every fixture
// here is a plain object and the boot half (backups, the store hand-off) is
// tested against temp files.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  migrateConfig, migrateConfigFile, jobRunConfig, deriveJobEnabled
} = require('../../lib/migrate.js');
const { createConfigStore } = require('../../lib/config.js');

// The profile shape the app stored before the connections-and-jobs migration:
// the same fields the old web API posted, with the same defaults a fresh
// install filled in.
function fixtureProfile(overrides = {}) {
  return {
    id: 'p1',
    name: 'Profile 1',
    host: 'sftp.example',
    port: '22',
    login: 'tester',
    pass: 'sftp-password',
    localPushDir: '/local-push/up',
    remotePullDir: '/downloads/inbox',
    remotePushDir: '/downloads/A',
    localPullDir: '/local-pull/A',
    nfile: '2',
    nsegment: '16',
    minchunk: '1',
    pushEnabled: true,
    pushCronEnabled: false,
    pushCronSchedule: '0 * * * *',
    pushWatchEnabled: false,
    pullEnabled: true,
    pullCronEnabled: false,
    pullCronSchedule: '0 * * * *',
    throttleEnabled: false,
    throttleDownloadLimit: 1024,
    throttleUploadLimit: 512,
    throttleScheduleStart: '09:00',
    throttleScheduleEnd: '17:00',
    throttleScheduleDays: [1, 2, 3, 4, 5],
    excludePatterns: '',
    includePatterns: '',
    syncDelete: false,
    syncDryRun: false,
    syncOnlyMissing: false,
    logLevel: 2,
    ...overrides
  };
}

// A whole old-schema config around one or more profiles.
function profilesConfig(profiles, extra = {}) {
  return {
    sessionSecret: 'a-session-secret',
    maxLogLines: 5000,
    logLevel: 2,
    averageSpeedDays: 7,
    authEnabled: false,
    authUser: '',
    authPass: 'hash',
    mfaEnabled: false,
    mfaSecret: '',
    activeProfileId: profiles[0].id,
    profiles,
    ...extra
  };
}

// deepEqual through JSON, so a key that is absent on one side and undefined
// on the other is a failure rather than an accident of object shape.
const asJson = (value) => JSON.parse(JSON.stringify(value));

// The acceptance every mapping fixture is checked against: running the
// migration twice changes nothing.
function migratesIdempotently(oldConfig) {
  const migrated = migrateConfig(oldConfig);
  assert.deepEqual(asJson(migrateConfig(migrated)), asJson(migrated),
    'running the migration twice changed the result');
  return migrated;
}

const jobOf = (migrated, id) => migrated.jobs.find((j) => j.id === id);

// ---------------------------------------------------------------- the fixtures

test('an empty profile — the shape a fresh install has — becomes one connection and two disabled jobs', () => {
  const old = profilesConfig([fixtureProfile({
    host: '', login: '', pass: '',
    name: 'Default Connection', id: 'default',
    localPushDir: '/local-push', remotePullDir: '/remote-pull',
    remotePushDir: '/remote-push', localPullDir: '/local-pull'
  })]);
  const migrated = migratesIdempotently(old);

  assert.deepEqual(migrated.connections.map((c) => c.id), ['default']);
  assert.deepEqual(migrated.jobs.map((j) => j.id), ['default-pull', 'default-push']);
  // A fresh install has nothing scheduled, and nothing is turned on.
  for (const job of migrated.jobs) {
    assert.equal(job.enabled, false, `${job.id} was enabled by the migration`);
    assert.equal(job.transferMode, 'move');
    assert.equal(job.fixOwnership, true);
  }
  assert.equal(jobOf(migrated, 'default-pull').source, '/remote-push');
  assert.equal(jobOf(migrated, 'default-pull').target, '/local-pull');
  assert.equal(jobOf(migrated, 'default-push').source, '/local-push');
  assert.equal(jobOf(migrated, 'default-push').target, '/remote-pull');
});

test('several profiles with different folders become one connection and two jobs each', () => {
  const a = fixtureProfile({ name: 'A' });
  const b = fixtureProfile({
    id: 'p2', name: 'B',
    remotePushDir: '/downloads/B', localPullDir: '/local-pull/B',
    localPushDir: '/local-push/B', remotePullDir: '/uploads/B'
  });
  const migrated = migratesIdempotently(profilesConfig([a, b]));

  assert.deepEqual(migrated.connections.map((c) => c.name), ['A', 'B']);
  assert.deepEqual(migrated.connections.map((c) => c.host), ['sftp.example', 'sftp.example']);
  // The inverted names: a pull reads remotePushDir into localPullDir, a push
  // the local push folder into remotePullDir — per profile.
  assert.equal(jobOf(migrated, 'p1-pull').source, '/downloads/A');
  assert.equal(jobOf(migrated, 'p1-pull').target, '/local-pull/A');
  assert.equal(jobOf(migrated, 'p2-pull').source, '/downloads/B');
  assert.equal(jobOf(migrated, 'p2-pull').target, '/local-pull/B');
  assert.equal(jobOf(migrated, 'p2-push').source, '/local-push/B');
  assert.equal(jobOf(migrated, 'p2-push').target, '/uploads/B');
  assert.equal(jobOf(migrated, 'p2-pull').connectionId, 'p2');
});

test('a legacy flat config with remoteDir becomes one connection whose jobs carry the legacy folders', () => {
  const old = {
    host: 'nas.local',
    port: '22',
    login: 'user',
    pass: 'flat-password',
    remoteDir: '/nas/downloads',
    localDir: '/mnt/share',
    pushEnabled: true,
    pushCronEnabled: true,
    pushCronSchedule: '*/5 * * * *',
    pullEnabled: true,
    pullCronEnabled: true,
    pullCronSchedule: '0 * * * *',
    syncDelete: true,
    maxLogLines: 5000,
    allowedLocalRoots: [{ path: '/mnt/share' }],
    unknownTopLevel: 'kept'
  };
  const migrated = migratesIdempotently(old);

  const connection = migrated.connections[0];
  assert.equal(migrated.connections.length, 1);
  assert.equal(connection.id, 'default');
  assert.equal(connection.host, 'nas.local');
  assert.equal(connection.login, 'user');
  assert.equal(connection.pass, 'flat-password');

  // The legacy single folder pair served both directions, and — unlike the
  // flat-to-profiles step the store used to run — the values survive here.
  const pull = jobOf(migrated, 'default-pull');
  const push = jobOf(migrated, 'default-push');
  assert.equal(pull.source, '/nas/downloads');
  assert.equal(pull.target, '/mnt/share');
  assert.equal(push.source, '/mnt/share');
  assert.equal(push.target, '/nas/downloads');
  assert.equal(pull.enabled, true);
  assert.equal(push.enabled, true);
  assert.equal(pull.delete, true);
  assert.equal(push.delete, true);

  // The flat fields are cleaned from the root; unknown keys are not.
  assert.equal('remoteDir' in migrated, false);
  assert.equal('host' in migrated, false);
  assert.equal('syncDelete' in migrated, false);
  assert.equal(migrated.unknownTopLevel, 'kept');
  assert.equal('activeProfileId' in migrated, false, 'the dead profile-era key was carried forward');
});

test('dry run, delete and the channels keep their exact values on every job and the connection', () => {
  const old = profilesConfig([
    fixtureProfile({
      syncDryRun: true,
      syncDelete: true,
      syncOnlyMissing: true,
      syncIgnoreTime: true,
      excludePatterns: '*.part,.*',
      includePatterns: '*.bin',
      throttleEnabled: true,
      throttleDownloadLimit: 8,
      throttleUploadLimit: 4,
      notifications: {
        channels: [
          { id: 'c1', type: 'discord', enabled: true, webhookUrl: 'https://discord.example/hook', events: { syncFailure: true } },
          { id: 'c2', type: 'ntfy', enabled: false, serverUrl: 'https://ntfy.example', topic: 'lsm', events: {} }
        ]
      }
    })
  ]);
  const migrated = migratesIdempotently(old);

  for (const id of ['p1-pull', 'p1-push']) {
    const job = jobOf(migrated, id);
    assert.equal(job.dryRun, true, `${id} lost the dry run flag`);
    assert.equal(job.delete, true, `${id} lost the delete flag`);
    assert.equal(job.fixOwnership, true, `${id} lost the ownership flag`);
    assert.equal(job.syncOnlyMissing, true);
    assert.equal(job.syncIgnoreTime, true);
    assert.equal(job.excludePatterns, '*.part,.*');
    assert.equal(job.includePatterns, '*.bin');
    assert.equal(job.throttleEnabled, true);
    assert.equal(job.throttleDownloadLimit, 8);
    assert.equal(job.throttleUploadLimit, 4);
  }
  // The channels moved onto the connection (decision 4), credentials intact.
  const channels = migrated.connections[0].notifications.channels;
  assert.deepEqual(channels.map((c) => c.id), ['c1', 'c2']);
  assert.equal(channels[0].webhookUrl, 'https://discord.example/hook');
  assert.equal(channels[1].topic, 'lsm');
  assert.equal('notifications' in jobOf(migrated, 'p1-pull'), false);
});

test('unknown keys are preserved — at the root and inside a profile', () => {
  const old = profilesConfig(
    [fixtureProfile({ aFutureSetting: { nested: [1, 2] }, syncIgnoreTime: undefined })],
    { aRootKeyNoVersionKnows: 42 }
  );
  const migrated = migratesIdempotently(old);

  assert.equal(migrated.aRootKeyNoVersionKnows, 42);
  assert.deepEqual(migrated.connections[0].aFutureSetting, { nested: [1, 2] });
  // The profile's credentials and tuning are connection state, untouched.
  assert.equal(migrated.connections[0].pass, 'sftp-password');
  assert.equal(migrated.connections[0].nsegment, '16');
});

test('migration disables and explains a job whose local folder is outside every allowed root', () => {
  const old = profilesConfig([fixtureProfile({
    localPullDir: '/mnt/unconfigured/A', pullCronEnabled: true, pushCronEnabled: true
  })]);
  const migrated = migrateConfig(old);
  const pull = jobOf(migrated, 'p1-pull');

  assert.equal(pull.enabled, false);
  assert.equal(pull.storageBlocked, true);
  assert.match(pull.storageBlockedReason, /outside the configured allowed local roots/);
  assert.equal(jobOf(migrated, 'p1-push').enabled, true, 'the job inside the default root was disabled too');
});

// ------------------------------------------------------------- the enabled rule

test('the migration derives the enabled flags from the active profile and each direction\'s switches', () => {
  const a = fixtureProfile({ name: 'A', pullCronEnabled: true, pushCronEnabled: true });   // active
  const b = fixtureProfile({ id: 'p2', name: 'B', pullCronEnabled: true, pushWatchEnabled: true }); // not active
  const c = fixtureProfile({ id: 'p3', name: 'C', pullEnabled: false, pushEnabled: true, pushWatchEnabled: true });
  const migrated = migrateConfig(profilesConfig([a, b, c]));

  // A: active and scheduled both ways.
  assert.equal(jobOf(migrated, 'p1-pull').enabled, true);
  assert.equal(jobOf(migrated, 'p1-push').enabled, true);
  // B: scheduled, but never the active profile — nothing is turned on.
  assert.equal(jobOf(migrated, 'p2-pull').enabled, false);
  assert.equal(jobOf(migrated, 'p2-push').enabled, false);
  // Its switches survive on the job.
  assert.equal(jobOf(migrated, 'p2-pull').pullCronEnabled, true);
  assert.equal(jobOf(migrated, 'p2-push').pushWatchEnabled, true);
  // C: the master switch stays off.
  assert.equal(jobOf(migrated, 'p3-pull').enabled, false);
  assert.equal(migrateConfig(profilesConfig([c], { activeProfileId: 'p3' })) &&
    jobOf(migrateConfig(profilesConfig([c], { activeProfileId: 'p3' })), 'p3-push').enabled, true);
});

test('the save-side derivation drops the active-profile term and needs a trigger', () => {
  // A pull job is enabled when its own switch and its cron are on.
  assert.equal(deriveJobEnabled({ direction: 'pull', pullEnabled: true, pullCronEnabled: true }), true);
  assert.equal(deriveJobEnabled({ direction: 'pull', pullEnabled: true, pullCronEnabled: false }), false);
  assert.equal(deriveJobEnabled({ direction: 'pull', pullEnabled: false, pullCronEnabled: true }), false);
  // A push job counts the watcher too.
  assert.equal(deriveJobEnabled({ direction: 'push', pushEnabled: true, pushCronEnabled: false, pushWatchEnabled: true }), true);
  assert.equal(deriveJobEnabled({ direction: 'push', pushEnabled: true, pushCronEnabled: true, pushWatchEnabled: false }), true);
  assert.equal(deriveJobEnabled({ direction: 'push', pushEnabled: true, pushCronEnabled: false, pushWatchEnabled: false }), false);
  assert.equal(deriveJobEnabled({ direction: 'push', pushEnabled: false, pushCronEnabled: true, pushWatchEnabled: true }), false);
  // A stored `enabled` flag is never an input, and neither is a job with no
  // direction.
  assert.equal(deriveJobEnabled({ direction: 'pull', enabled: true, pullEnabled: true, pullCronEnabled: false }), false);
  assert.equal(deriveJobEnabled({ enabled: true }), false);
  assert.equal(deriveJobEnabled(null), false);
});

// ------------------------------------------------------------- the run config

test('the run config of a job is its connection with the job\'s own fields over it, plus the globals', () => {
  const stored = {
    maxLogLines: 5000,
    logLevel: 2,
    averageSpeedDays: 7,
    authEnabled: true,
    authUser: 'admin',
    authPass: 'hash',
    mfaEnabled: false,
    mfaSecret: '',
    sessionSecret: 'the-secret',
    allowedLocalRoots: [{ path: '/local-pull', sentinel: '.ready' }],
    connections: [
      { id: 'p1', name: 'One', host: 'sftp.example', port: '22', login: 'tester', pass: 'sftp-password',
        nfile: '2', nsegment: '16', minchunk: '1', logLevel: 3, fixOwnership: true }
    ],
    jobs: [
      { id: 'p1-pull', connectionId: 'p1', direction: 'pull', transferMode: 'move', enabled: true,
        source: '/downloads/A', target: '/local-pull/A', delete: true, dryRun: false, fixOwnership: true,
        syncOnlyMissing: false, syncIgnoreTime: true, excludePatterns: '*.tmp', includePatterns: '',
        pullEnabled: true, pullCronEnabled: true, pullCronSchedule: '0 * * * *' }
    ]
  };
  const config = jobRunConfig(stored, stored.jobs[0]);

  // The connection's fields are there.
  assert.equal(config.host, 'sftp.example');
  assert.equal(config.login, 'tester');
  assert.equal(config.pass, 'sftp-password');
  assert.equal(config.nsegment, '16');
  assert.equal(config.logLevel, 3);
  // The job's own fields are over them, in the plan's names.
  assert.equal(config.direction, 'pull');
  assert.equal(config.source, '/downloads/A');
  assert.equal(config.target, '/local-pull/A');
  assert.equal(config.delete, true);
  assert.equal(config.dryRun, false);
  assert.equal(config.fixOwnership, true);
  assert.equal(config.syncIgnoreTime, true);
  assert.equal(config.excludePatterns, '*.tmp');
  // The globals a run reads.
  assert.equal(config.maxLogLines, 5000);
  assert.equal(config.authUser, 'admin');
  assert.equal(config.sessionSecret, 'the-secret');
  assert.deepEqual(config.allowedLocalRoots, [{ path: '/local-pull', sentinel: '.ready' }]);

  // A job whose connection is gone still runs with its own fields over an
  // empty connection - validation is what refuses it, not a throw here.
  const orphan = jobRunConfig(stored, { ...stored.jobs[0], connectionId: 'gone' });
  assert.equal(orphan.host, undefined);
  assert.equal(orphan.source, '/downloads/A');

  const { fixOwnership, ...jobWithoutOwnershipFlag } = stored.jobs[0];
  const newJob = jobRunConfig(stored, jobWithoutOwnershipFlag);
  assert.equal(fixOwnership, true);
  assert.equal(newJob.fixOwnership, false, 'a connection field enabled ownership fixing on a job that omitted it');
});

// ------------------------------------------------------------------ the boot half

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-migrate-'));
}

test('the boot step backs up config.json and history.json, untouched, and returns the migrated config', () => {
  const dir = tempDir();
  const configFile = path.join(dir, 'config.json');
  const historyFile = path.join(dir, 'history.json');
  const old = profilesConfig([fixtureProfile({ pullCronEnabled: true })]);
  fs.writeFileSync(configFile, JSON.stringify(old, null, 2));
  fs.writeFileSync(historyFile, JSON.stringify([{ workflow: 'pull', status: 'success' }]));

  const now = new Date('2026-11-30T12:34:56.789Z');
  const migrated = migrateConfigFile({ configFile, historyFile, now });

  assert.equal(migrated.connections.length, 1, 'the boot step did not migrate');
  const stamp = '2026-11-30T12-34-56-789Z';
  assert.deepEqual(asJson(JSON.parse(fs.readFileSync(`${configFile}.bak-${stamp}`, 'utf8'))), old,
    'the config backup is not the original');
  assert.equal(fs.existsSync(`${historyFile}.bak-${stamp}`), true, 'history.json was not backed up');
  assert.deepEqual(JSON.parse(fs.readFileSync(configFile, 'utf8')), old,
    'the boot step must not write the config itself');
});

test('the boot step leaves an already-migrated config and an unreadable one alone', () => {
  const dir = tempDir();
  const newSchema = path.join(dir, 'new.json');
  fs.writeFileSync(newSchema, JSON.stringify({ connections: [], jobs: [] }));
  assert.equal(migrateConfigFile({ configFile: newSchema, historyFile: null }), null);

  const garbage = path.join(dir, 'garbage.json');
  fs.writeFileSync(garbage, '{ this is not json');
  assert.equal(migrateConfigFile({ configFile: garbage, historyFile: null }), null);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['garbage.json', 'new.json'],
    'a backup was made for a config that was not migrated');
});

test('the config store persists the migrated config at start, and a restart loads it unchanged', () => {
  const dir = tempDir();
  const configFile = path.join(dir, 'config.json');
  const historyFile = path.join(dir, 'history.json');
  const old = profilesConfig([fixtureProfile({ pullCronEnabled: true })]);
  fs.writeFileSync(configFile, JSON.stringify(old, null, 2));
  fs.writeFileSync(historyFile, '[]');

  const defaults = { maxLogLines: 5000, logLevel: 2, averageSpeedDays: 7, authEnabled: false };
  const first = createConfigStore({
    configFile,
    defaults,
    initialConfig: migrateConfigFile({ configFile, historyFile })
  });

  // The cached schema is the new one, and the file on disk now holds it.
  const cached = first.getConfig();
  assert.equal(Array.isArray(cached.connections), true);
  assert.equal(Array.isArray(cached.jobs), true);
  assert.equal('profiles' in cached, false);
  const onDisk = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  assert.equal(Array.isArray(onDisk.connections), true);
  assert.equal(onDisk.jobs.find((j) => j.id === 'p1-pull').enabled, true);
  assert.equal(typeof onDisk.sessionSecret, 'string');

  // A restart loads that file without migrating anything again: no new
  // backup appears and the cache matches what was stored.
  const second = createConfigStore({ configFile, defaults });
  assert.deepEqual(asJson(second.getConfig()), asJson(cached));
  const baks = fs.readdirSync(dir).filter((f) => f.includes('.bak-'));
  assert.equal(baks.length, 2, 'the restart made another backup');
});
