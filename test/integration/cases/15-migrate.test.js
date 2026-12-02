'use strict';
// Acceptance 12: the app starts on a config.json written for the old
// (profiles) schema, backs both config files up, migrates to connections and
// jobs — and a migrated pull does to the seed exactly what the
// characterization test `pull / moves files to the local folder …` records.
// The web API still speaks profiles through the translation layer, which is
// what everything else in this suite exercises on every run.
const assert = require('assert/strict');
const { test, describe } = require('../lib/runner');
const { seedPullRemote, hashTable } = require('../lib/fixtures');

describe('migration', () => {
  test('starting on an old-schema config.json backs it up, and a migrated pull moves the seed as today', async (h) => {
    await seedPullRemote(h);
    const expected = hashTable(await h.sftp.hashes('/downloads/A'), '/downloads/A');
    const app = await h.startApp();

    // A config in the shape the app stored before the connections-and-jobs
    // migration: one profile, real fields, no connections key. Written over
    // the migrated default config the first boot left, then restarted onto.
    const oldConfig = {
      sessionSecret: 'the-old-session-secret',
      maxLogLines: 5000,
      logLevel: 2,
      averageSpeedDays: 7,
      authEnabled: false,
      authUser: '',
      mfaEnabled: false,
      mfaSecret: '',
      activeProfileId: 'p1',
      profiles: [{
        id: 'p1',
        name: 'Old Profile',
        host: h.SFTP.host,
        port: '22',
        login: h.SFTP.login,
        pass: h.SFTP.pass,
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
        logLevel: 2
      }]
    };
    await app.write('/config/config.json', JSON.stringify(oldConfig, null, 2));
    await app.stop();
    await app.restart();

    // The backups exist and hold the old schema untouched, byte for byte.
    const files = (await app.exec('ls -1 /config')).trim().split('\n').sort();
    const configBaks = files.filter((f) => /^config\.json\.bak-/.test(f));
    const historyBaks = files.filter((f) => /^history\.json\.bak-/.test(f));
    assert.ok(historyBaks.length >= 1, `no history.json backup among ${files.join(', ')}`);
    const preserved = [];
    for (const name of configBaks) {
      const parsed = JSON.parse(await app.exec(`cat /config/${name}`));
      if (parsed.profiles && parsed.profiles[0] && parsed.profiles[0].name === 'Old Profile') preserved.push(parsed);
    }
    assert.equal(preserved.length, 1, `expected exactly one backup of the old config, got ${preserved.length}`);
    assert.deepEqual(preserved[0], oldConfig, 'the backup is not the original config');

    // The stored config is the new schema; the old file was replaced, not
    // extended, and nothing was left half-migrated.
    const stored = JSON.parse(await app.exec('cat /config/config.json'));
    assert.equal(Array.isArray(stored.connections), true, 'config.json holds no connections');
    assert.equal(Array.isArray(stored.jobs), true, 'config.json holds no jobs');
    assert.equal('profiles' in stored, false, 'the old profiles are still in config.json');
    assert.equal(stored.connections[0].host, h.SFTP.host);
    assert.equal(stored.connections[0].pass, h.SFTP.pass);
    assert.equal(stored.sessionSecret, 'the-old-session-secret');
    const pullJob = stored.jobs.find((j) => j.id === 'p1-pull');
    assert.equal(pullJob.source, '/downloads/A');
    assert.equal(pullJob.target, '/local-pull/A');
    assert.equal(pullJob.transferMode, 'move');
    assert.equal(pullJob.fixOwnership, true, 'the legacy ownership option was not preserved');
    assert.equal(pullJob.enabled, false, 'nothing was scheduled, so nothing was turned on');

    // The API serves the stored shape: the connection masked, the jobs as
    // the migration wrote them, and nothing profile-shaped left.
    const config = await (await app.request('GET', '/api/config')).json;
    assert.equal(config.connections.length, 1);
    assert.equal(config.connections[0].name, 'Old Profile');
    assert.equal(config.connections[0].pass, '••••••••');
    assert.equal(config.jobs.find((j) => j.id === 'p1-pull').fixOwnership, true);
    assert.equal('profiles' in config, false);
    assert.equal('activeProfileId' in config, false);
    const state = await app.jobStatus('p1-pull');
    assert.equal(state.source, '/downloads/A');
    assert.equal(state.target, '/local-pull/A');

    // A migrated pull does exactly what `pull / moves files to the local
    // folder …` records today: same bytes local, empty remote folder, no
    // _lftp sibling left, a success in the history.
    //
    // The connection's host key is confirmed first (4.1): the SFTP fixture
    // regenerates its host keys every run, so this is a first contact, and a
    // run whose host key is unconfirmed is refused rather than trusted.
    await app.confirmHostKey('p1');
    const result = await app.run('p1-pull');
    assert.equal(result.refused, null, 'the pull was refused');
    assert.equal(result.lastCompleted.status, 'success');
    assert.deepEqual(hashTable(await app.hashes('/local-pull/A'), '/local-pull/A'), expected);
    await h.until(() => h.sftp.exists('/downloads/A_lftp').then((yes) => !yes),
      { timeoutMs: 45000, label: '/downloads/A_lftp to be removed by the cleanup' });
    assert.deepEqual(await h.sftp.entries('/downloads/A'), []);
    assert.ok(await h.sftp.exists('/downloads/A'), '/downloads/A no longer exists');
    assert.match(result.log, /Pull Sync finished at: .* — Completed successfully \(Runtime: \d+s\)/);
    const history = await app.history();
    assert.equal(history[0].workflow, 'pull');
    assert.equal(history[0].status, 'success');
  });
});
