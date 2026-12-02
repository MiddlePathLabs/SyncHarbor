'use strict';
// Two jobs at once: what 2.2's one-run-record-per-job world has to hold. The
// jobs are configured through the jobs API (configureJobs in the harness),
// which is what every test speaks since 2.11. No browser is connected
// anywhere in here - the WebSocket is never opened.
const assert = require('assert/strict');
const { test, describe } = require('../lib/runner');
const { EVERY_SECONDS, seedPullRemote, seedHashes, hashTable } = require('../lib/fixtures');

// A throttle that is active all week, so a run takes long enough to be
// observed (and cancelled) while it runs. Same values as SLOW, spelled on
// the job where the migration keeps them.
const SLOW_JOB = {
  throttleEnabled: true,
  throttleDownloadLimit: 8,   // KB/s
  throttleUploadLimit: 8,
  throttleScheduleStart: '00:00',
  throttleScheduleEnd: '23:59',
  throttleScheduleDays: [0, 1, 2, 3, 4, 5, 6]
};

// The remote side of a second pull job next to the seed's.
async function seedPullRemoteB(h) {
  await h.sftp.remove('/downloads/B', '/downloads/B_lftp');
  await h.sftp.write('/downloads/B/three.bin', h.blob('three', 30000));
  await h.sftp.write('/downloads/B/sub/four.txt', 'four\n');
}

describe('jobs', () => {
  test('two scheduled pull jobs on one connection each move their own files, with no browser connected', async (h) => {
    await seedPullRemote(h);
    await seedPullRemoteB(h);
    const app = await h.startApp();
    const schedule = EVERY_SECONDS(6);
    await app.configureJobs([app.connection()], [
      app.job({ id: 'a-pull', source: '/downloads/A', target: '/local-pull/A', enabled: true, pullCronEnabled: true, pullCronSchedule: schedule }),
      app.job({ id: 'b-pull', source: '/downloads/B', target: '/local-pull/B', enabled: true, pullCronEnabled: true, pullCronSchedule: schedule })
    ]);

    // Both schedules fire on their own; each job empties its own remote folder.
    await h.until(async () =>
      (await h.sftp.entries('/downloads/A')).length === 0 && (await h.sftp.entries('/downloads/B')).length === 0,
    { timeoutMs: 45000, label: 'both scheduled pulls to finish' });
    await h.until(async () =>
      !(await h.sftp.exists('/downloads/A_lftp')) && !(await h.sftp.exists('/downloads/B_lftp')),
    { timeoutMs: 45000, label: 'both after-run cleanups to finish' });

    // Each job moved exactly its own folder, byte for byte.
    assert.deepEqual(hashTable(await app.hashes('/local-pull/A'), '/local-pull/A'),
      hashTable(seedHashes(h, '/downloads/A'), '/downloads/A'));
    assert.deepEqual(hashTable(await app.hashes('/local-pull/B'), '/local-pull/B'), {
      '/three.bin': h.sha256(h.blob('three', 30000)),
      '/sub/four.txt': h.sha256('four\n')
    });

    // Two cron entries were set up, one per job.
    assert.equal(((await app.containerLogs()).match(/\[Scheduler\] Pull scheduled with expression/g) || []).length, 2);

    // Stop the schedules from firing for the rest of the suite.
    await app.configure();
    await app.waitJobsIdle();
  });

  test('cancelling one of two concurrent slow runs leaves the other transferring and no process of the cancelled one', async (h) => {
    await seedPullRemote(h);
    // Enough to keep the active connection's run transferring for a while
    // under the throttle, so the cancel lands mid-transfer.
    await h.sftp.write('/downloads/A/more.bin', h.blob('more', 64 * 1024));
    // The second run pulls from the other account's home, over its own
    // connection: the runbook's second account, so two runs can be slow at
    // once. 128 KB at 8 KB/s keeps it transferring well past the cancel.
    await h.sftp.remove('/home/other/in', '/home/other/in_lftp');
    const big = h.blob('obig', 128 * 1024);
    await h.sftp.write('/home/other/in/big.bin', big, 'other');
    const app = await h.startApp();

    await app.configureJobs([
      app.connection({ logLevel: 3 }),
      app.connection({ id: 'p2', name: 'Second', login: 'other', pass: 'other-password', logLevel: 3 })
    ], [
      app.job({ id: 'a-pull', source: '/downloads/A', target: '/local-pull/A', ...SLOW_JOB }),
      app.job({ id: 'o-pull', connectionId: 'p2', source: '/home/other/in', target: '/local-pull/O',
        enabled: true, pullCronEnabled: true, pullCronSchedule: EVERY_SECONDS(10), ...SLOW_JOB })
    ]);

    // Each run's [DEBUG] script block names its tagged binaries and its own
    // remote folder, which is how the two runs are told apart here: the
    // shared log holds both.
    const tagOf = async (folder) => {
      const log = await app.log('pull');
      const re = /\[DEBUG\] Executing LFTP script:\n-------------------------------------\n([\s\S]*?)\n-------------------------------------\n/g;
      let m;
      while ((m = re.exec(log)) !== null) {
        if (m[1].includes(`"${folder}_lftp"`)) {
          const tag = (/ssh-(r\d+)/.exec(m[1]) || [])[1];
          if (tag) return tag;
        }
      }
      return null;
    };

    // Every process of one run: its tagged lftp/ssh children and the
    // `script` wrapper, whose command line names the run's tag directory.
    const procsOf = async (tag) => (await app.exec(
      'for d in /proc/[0-9]*; do s=$(cat "$d/stat" 2>/dev/null) || continue; ' +
      'comm=$(echo "$s" | sed -n \'s/^\\([0-9]*\\) (\\(.*\\)) \\([A-Za-z]\\) .*/\\2/p\'); ' +
      '[ -n "$comm" ] || continue; ' +
      `case "$comm" in lftp-${tag}|ssh-${tag}) echo "$comm";; ` +
      'script) cmd=$(tr \'\\0\' \' \' < "$d/cmdline" 2>/dev/null); ' +
      `case "$cmd" in */tmp/lftp/bin/${tag}/*) echo script;; esac;; esac; done`
    )).trim().split('\n').filter(Boolean);

    // The other connection's job starts on its own schedule and is given
    // time to be mid-transfer first: its 128 KB at 8 KB/s outlast the whole
    // rest of the test, so the two runs reliably overlap.
    const oTag = await h.until(() => tagOf('/home/other/in'), { timeoutMs: 30000, label: 'the scheduled run to write its script' });
    await h.until(() => h.sftp.exists('/home/other/in_lftp'), { label: 'the scheduled run to be transferring' });
    assert.ok((await procsOf(oTag)).length > 0, 'the scheduled run had no processes');

    // The active connection's job starts by hand, beside it.
    const before = (await app.jobStatus('a-pull')).lastCompleted;
    const started = await app.request('POST', '/api/sync/start/a-pull');
    assert.equal(started.json && started.json.success, true, started.text);
    const aTag = await h.until(() => tagOf('/downloads/A'), { timeoutMs: 30000, label: 'the manual run to write its script' });
    assert.notEqual(aTag, oTag, 'both runs carried the same tag');
    await h.until(() => h.sftp.exists('/downloads/A_lftp'), { timeoutMs: 15000, label: 'the manual run to be transferring' });
    assert.ok((await procsOf(aTag)).length > 0, 'the manual run had no processes before the cancel');

    // Cancel the active connection's run.
    const stop = await app.request('POST', '/api/sync/stop/a-pull');
    assert.equal(stop.json && stop.json.success, true, stop.text);
    const lastCompleted = await app.waitSync('a-pull', { before: before && before.timestamp });
    assert.equal(lastCompleted.status, 'aborted');

    // No lftp, ssh or `script` process of the cancelled run is left.
    await h.until(async () => (await procsOf(aTag)).length === 0,
      { timeoutMs: 45000, label: 'the cancelled run\'s processes to exit' });
    assert.deepEqual(await procsOf(aTag), []);

    // The other run is still transferring, not just alive.
    const size = async () => Number((await app.exec('stat -c %s /local-pull/O/big.bin.lftp 2>/dev/null || echo 0')).trim());
    const atCancel = await size();
    assert.ok((await procsOf(oTag)).length > 0, 'the other run died with the cancelled one');
    await h.sleep(2500);
    assert.ok(await size() > atCancel, `the other run stopped transferring: ${atCancel} bytes stayed`);

    // And it finishes on its own, intact.
    await h.until(async () => (await procsOf(oTag)).length === 0,
      { timeoutMs: 90000, label: 'the surviving run to finish' });
    await h.until(async () => !(await h.sftp.exists('/home/other/in_lftp')),
      { timeoutMs: 45000, label: 'the surviving run\'s cleanup' });
    assert.deepEqual(hashTable(await app.hashes('/local-pull/O'), '/local-pull/O'), { '/big.bin': h.sha256(big) });

    // The cancelled run's files went back to its source folder.
    await h.until(async () => !(await h.sftp.exists('/downloads/A_lftp')),
      { timeoutMs: 45000, label: 'the cancelled run\'s cleanup' });
    assert.ok((await h.sftp.hashes('/downloads/A')).length > 0, 'nothing was returned to the cancelled run\'s source');
    assert.equal((await app.request('GET', '/api/health')).status, 200);

    // Stop the schedule from firing for the rest of the suite.
    await app.configure();
    await app.waitJobsIdle();
  });

  test('a pull job and a push job on one connection run on their own schedules with no browser connected', async (h) => {
    await seedPullRemote(h);
    await h.sftp.remove('/downloads/inbox');
    const pushed = h.blob('sched-push', 20000);
    const app = await h.startApp();
    await app.write('/local-push/up/pushed.bin', pushed);
    const schedule = EVERY_SECONDS(6);
    await app.configureJobs([app.connection()], [
      app.job({ pullCronEnabled: true, pullCronSchedule: schedule, ...SLOW_JOB }),
      app.pushJob({ pushCronEnabled: true, pushCronSchedule: schedule, ...SLOW_JOB })
    ]);

    await h.until(async () =>
      (await h.sftp.entries('/downloads/A')).length === 0 &&
      // The final name, not just any entry: an upload in flight shows up as
      // its <name>.lftp temp file, which would pass a bare "not empty".
      (await h.sftp.entries('/downloads/inbox')).includes('pushed.bin'),
    { timeoutMs: 45000, label: 'both scheduled jobs to finish' });
    await h.until(() => h.sftp.exists('/downloads/A_lftp').then((yes) => !yes),
      { timeoutMs: 45000, label: 'the pull job\'s after-run cleanup' });

    assert.deepEqual(hashTable(await app.hashes('/local-pull/A'), '/local-pull/A'),
      hashTable(seedHashes(h, '/downloads/A'), '/downloads/A'));
    assert.deepEqual(hashTable(await h.sftp.hashes('/downloads/inbox'), '/downloads/inbox'),
      { '/pushed.bin': h.sha256(pushed) });
    // One cron entry per job, and each run's opening log line says what
    // started it.
    const logs = await app.containerLogs();
    assert.equal((logs.match(/\[Scheduler\] Pull scheduled with expression/g) || []).length, 1);
    assert.equal((logs.match(/\[Scheduler\] Push scheduled with expression/g) || []).length, 1);
    assert.match(await app.log('pull'), /Pull Sync started by schedule at/);
    assert.match(await app.log('push'), /Push Sync started by schedule at/);

    // Stop the schedules from firing for the rest of the suite.
    await app.configure();
    await app.waitJobsIdle();
  });

  test("editing job A and starting job A leave job B's schedule and a running B untouched", async (h) => {
    await seedPullRemote(h);
    await h.sftp.remove('/downloads/inbox');
    // 192 KiB at SLOW_JOB's 8 KiB/s: about 24 s of uploading, longer than
    // the rest of the test, so B is reliably still running when A starts.
    const pushed = h.blob('big-push', 192 * 1024);
    const app = await h.startApp();
    await app.write('/local-push/up/big.bin', pushed);
    // A's cron must not fire while the test runs. A */45 schedule ticks at
    // second 0 and 45 of every minute, so a boot that lands just before a
    // tick starts A's own scheduled run before the manual start below: it
    // consumes the seed, and the manual run then finishes as
    // "success (skipped - empty)" - the flake cluster D caught, about one
    // run in four. A minute-of-hour half an hour out is still a real
    // schedule (the boot logs the entry, and the edit below changes it), but
    // it cannot tick during a test that takes about a minute.
    const farMinute = (offset) => `0 ${(new Date().getMinutes() + offset) % 60} * * * *`;
    await app.configureJobs([app.connection()], [
      app.job({ pullCronEnabled: true, pullCronSchedule: farMinute(30), ...SLOW_JOB }),
      app.pushJob({ pushCronEnabled: true, pushCronSchedule: EVERY_SECONDS(8), ...SLOW_JOB })
    ]);

    // B (the push job) starts on its own schedule; wait until it is
    // mid-upload, then keep an eye on its remote temp file.
    const remoteTemp = async () => Number((await h.sftp.exec(
      'stat -c %s /downloads/inbox/big.bin.lftp 2>/dev/null || echo 0')).trim());
    await h.until(async () => (await remoteTemp()) > 0,
      { timeoutMs: 30000, label: 'the scheduled push to be uploading' });
    assert.equal(((await app.containerLogs()).match(/\[Scheduler\] Push scheduled with expression/g) || []).length, 1);

    // Edit job A only: a save whose pull schedule changed and whose push
    // fields are exactly what built B. B's trigger is not rebuilt - no new
    // "Push scheduled" line appears - and B keeps transferring through it.
    await app.configure({
      ...SLOW_JOB,
      pushCronEnabled: true,
      pushCronSchedule: EVERY_SECONDS(8),
      pullCronEnabled: true,
      pullCronSchedule: farMinute(31)
    });
    const logsAfterEdit = await app.containerLogs();
    assert.equal((logsAfterEdit.match(/\[Scheduler\] Push scheduled with expression/g) || []).length, 1,
      "saving job A rebuilt job B's schedule too");
    assert.equal((logsAfterEdit.match(/\[Scheduler\] Pull scheduled with expression/g) || []).length, 2,
      "saving job A did not rebuild job A's schedule");
    const midEdit = await remoteTemp();
    await h.until(async () => (await remoteTemp()) > midEdit,
      { timeoutMs: 20000, label: 'B to still be transferring after the edit' });

    // Starting A does not disturb the running B either: both jobs are live
    // at once, each reported under its own id.
    const started = await app.request('POST', '/api/sync/start/p1-pull');
    assert.equal(started.json && started.json.success, true, started.text);
    let sawBothRunning = false;
    await h.until(async () => {
      const a = await app.jobStatus('p1-pull');
      const b = await app.jobStatus('p1-push');
      if (a.isSyncing && b.isSyncing) sawBothRunning = true;
      return !a.isSyncing && a.lastCompleted && a.lastCompleted.status === 'success';
    }, { timeoutMs: 90000, label: 'the manual pull of job A to finish' });
    await app.waitSettled('p1-pull');
    assert.ok(sawBothRunning, 'job B was not running while job A ran');

    // B finished on its own, intact, and each job's files ended up on that
    // job's side only.
    await h.until(async () => (await app.exec('ls -A /local-push/up 2>/dev/null')).trim() === '',
      { timeoutMs: 60000, label: 'the running push to finish' });
    await app.waitSettled('p1-push');
    assert.deepEqual(hashTable(await h.sftp.hashes('/downloads/inbox'), '/downloads/inbox'),
      { '/big.bin': h.sha256(pushed) });
    assert.deepEqual(hashTable(await app.hashes('/local-pull/A'), '/local-pull/A'),
      hashTable(seedHashes(h, '/downloads/A'), '/downloads/A'));
    assert.equal((await app.request('GET', '/api/health')).status, 200);

    // Stop the schedules from firing for the rest of the suite.
    await app.configure();
    await app.waitJobsIdle();
  });
});
