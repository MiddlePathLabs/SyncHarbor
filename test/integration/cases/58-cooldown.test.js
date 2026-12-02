'use strict';
// The other half of the connection cooldown (2.8): a sick connection pauses
// only its own jobs' automatic triggers. This test lives after the jobs and
// limits groups on purpose - its sick connection spends its run failing to
// log in, and the SFTP churn of that belongs late in the suite rather than
// right beside the tests that need every scheduled run to succeed.
const assert = require('assert/strict');
const { test, describe } = require('../lib/runner');
const { EVERY_SECONDS } = require('../lib/fixtures');

describe('the connection cooldown', () => {
  test('a job on another connection is not held back by the cooldown', async (h) => {
    await h.sftp.remove('/downloads/inbox');
    await h.sftp.remove('/home/other/g', '/home/other/g_lftp');
    await h.sftp.write('/home/other/g/one.bin', h.blob('cd-o', 12 * 1024), 'other');
    const app = await h.startApp();
    await app.write('/local-push/up/wont-upload.txt', 'x\n');
    // The push job's connection has a wrong password; the pull job's
    // connection is fine. Both are scheduled - the cooldown is per
    // connection, so the sick one pauses only itself.
    await app.configureJobs([
      app.connection({ pass: 'wrong-password-123' }),
      app.connection({ id: 'p2', name: 'Second', login: 'other', pass: 'other-password' })
    ], [
      app.job({ id: 'p1-push', connectionId: 'p1', direction: 'push', transferMode: 'move', enabled: true,
        source: '/local-push/up', target: '/downloads/inbox', delete: false, dryRun: false, fixOwnership: true,
        syncOnlyMissing: false, excludePatterns: '', includePatterns: '',
        pushEnabled: true, pushCronEnabled: true, pushCronSchedule: EVERY_SECONDS(4), pushWatchEnabled: false }),
      app.job({ id: 'o-pull', connectionId: 'p2', source: '/home/other/g', target: '/local-pull/O',
        enabled: true, pullCronEnabled: true, pullCronSchedule: EVERY_SECONDS(6) })
    ]);

    // The push fails to log in and cools its own connection down.
    await app.waitForLog('push', /\[Cooldown\] auth failure on connection p1/, 60000);
    const pushStarts = async () => ((await app.log('push')).match(/Push Sync started/g) || []).length;
    const pushStartsAtCooldown = await pushStarts();

    // The other connection's schedule keeps firing through it: its job
    // runs, empties its folder and runs again on a later tick.
    await h.until(async () => (await h.sftp.entries('/home/other/g')).length === 0,
      { timeoutMs: 45000, label: "the other connection's pull to finish" });
    await h.until(async () => {
      const log = await app.log('pull');
      return (log.match(/\[job o-pull r\d+\][^\n]*Pull Sync started/g) || []).length >= 2;
    }, { timeoutMs: 45000, label: "the other connection's schedule to fire again" });

    // While the sick connection's own schedule started nothing more.
    await h.sleep(9000);   // two of the push job's 4-second ticks
    assert.equal(await pushStarts(), pushStartsAtCooldown, 'the cooled-down connection started another scheduled run');
    assert.match(await app.containerLogs(),
      /\[Scheduler\] Skipping scheduled Push sync of job p1-push — still within post-failure connection cooldown/);
    assert.deepEqual(await app.hashes('/local-pull/O'), [`${h.sha256(h.blob('cd-o', 12 * 1024))}  /local-pull/O/one.bin`]);

    // Stop the schedules from firing for the rest of the suite.
    await app.configure();
    await app.waitJobsIdle();
  });
});
