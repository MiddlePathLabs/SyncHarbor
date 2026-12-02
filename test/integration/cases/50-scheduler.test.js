'use strict';
// Runs nobody asked for by hand: the cron schedule, the push folder watcher,
// the connection cooldown, the wall-clock watchdog, and a pull into a hard
// NFS mount whose server goes away.
const assert = require('assert/strict');
const { test, describe } = require('../lib/runner');
const { SLOW, EVERY_SECONDS, seedPullRemote, seedHashes, startSlowPull, hashTable } = require('../lib/fixtures');

const LOCAL = '/local-pull/A';
const MIB = 1024 * 1024;

// Basenames of the app's regular files under the local job folder.
const localNames = async (app) => (await app.files(LOCAL)).map((l) => l.split(' ')[2].slice(LOCAL.length + 1)).sort();

describe('scheduler and watcher', () => {
  test('a scheduled pull runs and moves files with no browser connected', async (h) => {
    await seedPullRemote(h);
    const app = await h.startApp();
    await app.configure({ pullCronEnabled: true, pullCronSchedule: EVERY_SECONDS(4) });

    const lastCompleted = await h.until(async () => (await app.jobStatus('p1-pull')).lastCompleted,
      { timeoutMs: 30000, label: 'the scheduled pull to finish' });
    await app.configure();
    await app.waitJobsIdle();   // stop it from running again

    assert.equal(lastCompleted.status, 'success');
    assert.deepEqual(await localNames(app), ['.hidden', 'one.bin', 'sub/two.txt']);
    assert.deepEqual(await h.sftp.entries('/downloads/A'), []);
    assert.match(await app.containerLogs(), /\[Scheduler\] Pull scheduled with expression/);
  });

  test('every enabled job is scheduled on its own connection, not just the first one', async (h) => {
    await seedPullRemote(h);
    await h.sftp.remove('/downloads/B', '/downloads/B_lftp');
    await h.sftp.write('/downloads/B/b.bin', h.blob('b', 3000));
    const app = await h.startApp();
    // Two connections, each with an enabled scheduled pull job.
    const schedule = EVERY_SECONDS(6);
    await app.configureJobs([
      app.connection(),
      app.connection({ id: 'p2', name: 'Second' })
    ], [
      app.job({ id: 'p1-pull', enabled: true, pullCronEnabled: true, pullCronSchedule: schedule }),
      app.job({ id: 'p2-pull', connectionId: 'p2', source: '/downloads/B', target: '/local-pull/B',
        enabled: true, pullCronEnabled: true, pullCronSchedule: schedule })
    ]);

    await h.until(async () =>
      (await h.sftp.entries('/downloads/A')).length === 0 && (await h.sftp.entries('/downloads/B')).length === 0,
    { timeoutMs: 45000, label: "both connections' scheduled pulls to finish" });
    await h.until(async () =>
      !(await h.sftp.exists('/downloads/A_lftp')) && !(await h.sftp.exists('/downloads/B_lftp')),
    { timeoutMs: 45000, label: 'both after-run cleanups to finish' });

    assert.deepEqual(hashTable(await app.hashes('/local-pull/A'), '/local-pull/A'),
      hashTable(seedHashes(h, '/downloads/A'), '/downloads/A'));
    assert.deepEqual(hashTable(await app.hashes('/local-pull/B'), '/local-pull/B'),
      { '/b.bin': h.sha256(h.blob('b', 3000)) });
    const logs = await app.containerLogs();
    assert.equal((logs.match(/\[Scheduler\] Pull scheduled with expression/g) || []).length, 2);
    assert.doesNotMatch(logs, /Starting scheduled Push sync/);

    // Stop the schedules from firing for the rest of the suite.
    await app.configure();
    await app.waitJobsIdle();
  });

  test("one new file in the watched push folder starts one push, and the run's own file removals start nothing", async (h) => {
    await h.sftp.remove('/downloads/inbox');
    await h.sftp.write('/downloads/inbox/existing.txt', 'already there\n');
    const app = await h.startApp();
    await app.mkdir('/local-push/up');
    await app.configure({ pushWatchEnabled: true });
    await h.until(async () => (await app.containerLogs()).includes('[Watcher] Watching for changes on: /local-push/up'),
      { timeoutMs: 30000, label: 'the push folder watcher to be ready' });
    await app.write('/local-push/up/watched.txt', 'watched\n');

    const starts = async () => ((await app.log('push')).match(/Push Sync started/g) || []).length;
    await h.until(async () => (await starts()) >= 1, { timeoutMs: 40000, label: 'the watcher to start the push' });
    await app.waitSync('p1-push');
    await app.waitSettled('p1-push');

    // The push removed the file it uploaded while it ran; those unlink
    // events are the run's own doing and start nothing. The old watcher
    // debounced them into a second, empty push (finding A15) - this window
    // is longer than the debounce that used to fire in it.
    await h.sleep(9000);
    assert.equal(await starts(), 1);
    assert.equal(((await app.containerLogs()).match(/\[Watcher\] Triggering Push sync/g) || []).length, 1);
    // The log line that opens a run says what started it (A15's other half).
    assert.equal(((await app.log('push')).match(/Push Sync started by watcher at/g) || []).length, 1);
    assert.deepEqual((await h.sftp.hashes('/downloads/inbox')).sort(), [
      `${h.sha256('already there\n')}  /downloads/inbox/existing.txt`,
      `${h.sha256('watched\n')}  /downloads/inbox/watched.txt`
    ].sort());
    assert.equal((await app.exec('ls -A /local-push/up')).trim(), '');
  });

  test('a watch on a folder that does not exist yet keeps re-checking, and starts watching when the folder appears', async (h) => {
    await h.sftp.remove('/downloads/inbox');
    const app = await h.startApp({ createLocalJobDirs: false });
    await app.configure({ pushWatchEnabled: true });   // /local-push/up does not exist

    // Not dropped with one line (finding A14): the watch is re-evaluated
    // until the folder is there.
    assert.match(await app.containerLogs(),
      /\[Watcher\] Local Push directory of job p1-push does not exist yet: \/local-push\/up; re-checking every 5s\./);

    await app.mkdir('/local-push/up');   // the mount comes up late
    await h.until(async () => (await app.containerLogs()).includes('[Watcher] Watching for changes on: /local-push/up'),
      { timeoutMs: 30000, label: 'the watcher to start once its folder appeared' });
    await app.write('/local-push/up/watched.txt', 'watched\n');

    const lastCompleted = await app.waitSync('p1-push', { timeoutMs: 40000 });
    await app.waitSettled('p1-push');
    assert.equal(lastCompleted.status, 'success');
    assert.match(await app.log('push'), /Push Sync started by watcher at/);
    assert.deepEqual(await h.sftp.hashes('/downloads/inbox'), [`${h.sha256('watched\n')}  /downloads/inbox/watched.txt`]);
  });

  test('an NFS push watcher is refused while a manual push still succeeds', async (h, t) => {
    if (!(await h.nfs.ensure())) return t.skip(`NFS unavailable on this docker host: ${h.nfs.skipReason}`);
    await h.nfs.reset();
    await h.sftp.remove('/downloads/A', '/downloads/A_lftp', '/downloads/inbox');
    await h.sftp.mkdir('/downloads/inbox');
    await h.sftp.write('/downloads/inbox/existing.txt', 'already there\n');
    const mount = h.named('watcher-nfs');
    const hostPath = await h.nfs.mount(mount);
    try {
      await h.nfs.exec('mkdir -p /export/up && chown 99:100 /export/up && chmod 0775 /export/up');
      const app = await h.startApp({ push: hostPath });
      await app.configure({ pushWatchEnabled: true });

      await h.until(async () => (await app.containerLogs()).includes('is on NFS, where inotify does not report changes from other clients'),
        { timeoutMs: 30000, label: 'the NFS push watcher refusal' });
      const refusal = 'NFS, where inotify does not report changes from other clients';
      assert.match(await app.log('push'), new RegExp(refusal));
      assert.doesNotMatch(await app.containerLogs(), /Watching for changes on: \/local-push\/up/);

      await app.write('/local-push/up/manual.txt', 'manual push on NFS\n');
      const result = await app.run('p1-push');

      assert.equal(result.refused, null, 'the manual push was refused with its watcher disabled');
      assert.equal(result.lastCompleted.status, 'success');
      assert.deepEqual(await app.files('/local-push/up'), []);
      assert.deepEqual((await h.sftp.hashes('/downloads/inbox')).sort(), [
        `${h.sha256('already there\n')}  /downloads/inbox/existing.txt`,
        `${h.sha256('manual push on NFS\n')}  /downloads/inbox/manual.txt`
      ].sort());
      assert.match(result.log, /Push Sync started manually at/);
    } finally {
      await h.nfs.umount(mount);
    }
  });

  test('after a failed connection the schedule pauses for the connection cooldown', async (h) => {
    await seedPullRemote(h);
    const app = await h.startApp();
    await app.configure({ pass: 'wrong-password-123', pullCronEnabled: true, pullCronSchedule: EVERY_SECONDS(4) });

    // One scheduled attempt: the pre-check fails, retries once after 15 s
    // and fails again, and the cooldown starts on the connection (2.8,
    // finding A8). The ticks then hold back instead of starting another
    // two-logins attempt every 17 seconds indefinitely.
    const starts = async () => ((await app.log('pull')).match(/Pull Sync started/g) || []).length;
    await h.until(async () => (await starts()) >= 1, { timeoutMs: 30000, label: 'the first scheduled pull' });
    await app.waitForLog('pull', /\[Cooldown\] auth failure on connection p1/, 60000);
    assert.match(await app.log('pull'), /Login failed|Permission denied|Authentication failed/);

    // The ticks within the cooldown window start nothing.
    await h.sleep(15000);
    assert.equal(await starts(), 1);
    assert.match(await app.containerLogs(),
      /\[Scheduler\] Skipping scheduled Pull sync of job p1-pull — still within post-failure connection cooldown \(\d+ min left\)\./);

    // Stop the schedule from firing for the rest of the suite.
    await app.configure();
    await app.waitJobsIdle();
  });
});

describe('processes and the run guard', () => {
  test('a pull holds up to nsegment x nfile ssh processes at once', async (h, t) => {
    await seedPullRemote(h);
    await h.sftp.remove('/downloads/A/sub');
    await h.sftp.write('/downloads/A/big-1.bin', h.blob('big-1', 16 * MIB));
    await h.sftp.write('/downloads/A/big-2.bin', h.blob('big-2', 16 * MIB));
    const app = await h.startApp();
    // Fast enough to finish, slow enough to be seen: 32 MiB at 2 MiB/s.
    await app.configure({ throttleEnabled: true, throttleDownloadLimit: 2048, throttleUploadLimit: 2048,
      throttleScheduleStart: '00:00', throttleScheduleEnd: '23:59', throttleScheduleDays: [0, 1, 2, 3, 4, 5, 6] });

    let peak = { ssh: 0, lftp: 0 };
    const result = await app.run('p1-pull', { timeoutMs: 120000, onTick: async () => {
      const procs = await app.procs();
      const ssh = procs.filter((p) => p.comm.startsWith('ssh')).length;
      peak = { ssh: Math.max(peak.ssh, ssh), lftp: Math.max(peak.lftp, procs.filter((p) => p.comm.startsWith('lftp')).length) };
    } });

    assert.equal(result.lastCompleted.status, 'success');
    assert.ok(peak.ssh >= 24, `only ever saw ${peak.ssh} ssh processes`);
    // The history entry uses lftp's own accounting (2.3): not /proc/net/dev,
    // whose counters cover the whole container - every concurrent run at
    // once, and the app's own traffic with it.
    const lftpBytes = Number((/(\d+) bytes transferred/.exec(result.log) || [])[1]);
    const recorded = (await app.history())[0].bytesTransferred;
    assert.ok(lftpBytes > 32 * MIB && lftpBytes < 34 * MIB, `lftp accounted ${lftpBytes} bytes`);
    assert.equal(recorded, lftpBytes, `history recorded ${recorded} bytes for ${lftpBytes} transferred`);
    t.note(`peak during the run: ${peak.ssh} ssh processes (nsegment 16 x nfile 2 = 32)`);
    t.note(`lftp accounted ${lftpBytes} bytes for 32 MiB of files; history recorded the same figure`);
  });

  test('during a pull, every tagged process name fits the kernel limit and carries its run id', async (h) => {
    await seedPullRemote(h);
    const app = await h.startApp();
    await app.configure({ ...SLOW, logLevel: 3 });
    const startedAt = await startSlowPull(h, app);

    // The run's own script names its tagged binaries, so the log's [DEBUG]
    // block is where the run's id is read from.
    const script = h.scriptFromLog(await app.log('pull'));
    const tag = (/ssh-(r\d+)/.exec(script) || [])[1];
    assert.ok(tag, 'the script names no tagged ssh binary');

    const tagged = (await app.procs()).filter((p) => /^(lftp|ssh)-r\d+$/.test(p.comm));
    assert.ok(tagged.length > 0, 'no tagged process while the pull ran');
    for (const p of tagged) {
      assert.ok(p.comm.length <= 15, `${p.comm} is ${p.comm.length} characters; the kernel truncates at 15`);
      assert.ok(p.comm === `lftp-${tag}` || p.comm === `ssh-${tag}`, `${p.comm} does not carry the run's id ${tag}`);
    }

    const lastCompleted = await app.waitSync('p1-pull', { before: startedAt });
    await app.waitSettled('p1-pull');
    assert.equal(lastCompleted.status, 'success');
    // The run's tag directory is removed once the run is over: nothing may
    // exec through it again. The guard tick that finds nothing left does it,
    // so it can lag the settle by one tick.
    await h.until(async () => (await app.exec(`test -d /tmp/lftp/bin/${tag} && echo yes || echo no`)).trim() === 'no',
      { timeoutMs: 15000, label: `the tag directory of ${tag} to be removed` });
  });

  test('the wall-clock watchdog stops a pull that runs too long and reports it as failed', async (h) => {
    await seedPullRemote(h);
    await h.sftp.write('/downloads/A/slow.bin', h.blob('slow', 120000));   // 15 s under SLOW
    const app = await h.startApp({ env: { SYNC_MAX_RUNTIME_MINUTES: '0.03' } });   // 1.8 s
    await app.configure(SLOW);
    const startedAt = await startSlowPull(h, app);

    const lastCompleted = await app.waitSync('p1-pull', { before: startedAt });
    await app.waitSettled('p1-pull');

    assert.equal(lastCompleted.status, 'failed (timed out)');
    const log = await app.log('pull');
    assert.match(log, /\[Watchdog\] Pull sync has been running for over 0\.03 minutes \(SYNC_MAX_RUNTIME_MINUTES\); stopping it\./);
    assert.match(log, /Stopped — ran longer than SYNC_MAX_RUNTIME_MINUTES \(0\.03\)/);
    // The stop still runs the after-run cleanup: nothing is left in _lftp.
    await h.until(() => h.sftp.exists('/downloads/A_lftp').then((yes) => !yes), { label: 'the cleanup after the watchdog stop' });
    // Health follows on the next guard tick, once the run's processes are gone.
    await h.until(async () => (await app.request('GET', '/api/health')).status === 200,
      { timeoutMs: 20000, label: 'health to recover after the watchdog stop' });
  }, { slow: true });

  test('a pull into a hard NFS mount whose server vanishes: the wedge halts only the jobs on its mount or connection, and all of it recovers when the server is back', async (h, t) => {
    if (!(await h.nfs.ensure())) return t.skip(`NFS unavailable on this docker host: ${h.nfs.skipReason}`);
    await h.nfs.reset();
    await seedPullRemote(h);
    // Big enough that the SLOW-throttled pull is still transferring well
    // past the wall-clock limit below.
    await h.sftp.write('/downloads/A/slow.bin', h.blob('slow', 300000));
    await h.sftp.remove('/downloads/B', '/downloads/B_lftp', '/home/other/out');
    // B exists but is empty, so p2's pre-wedge ticks skip cleanly (an empty
    // listing clears the connection cooldown) instead of failing on a
    // missing folder and cooling the connection down.
    await h.sftp.mkdir('/downloads/B');
    const mount = h.named('nfs6');
    const hostPath = await h.nfs.mount(mount);
    const observed = {};
    const quick = { timeoutMs: 5000 };   // for calls that could meet a frozen app
    const SCHEDULE = EVERY_SECONDS(6);
    try {
      const app = await h.startApp({ pull: hostPath, env: { SYNC_MAX_RUNTIME_MINUTES: '0.15' } });   // 9 s
      await app.mkdir('/local-pull/A');   // create the target while the NFS server is healthy
      await app.mkdir('/local-pull/B');   // and the second job's target on the same mount
      // The wedge is scoped by connection and by the local filesystem the
      // job's config puts it on (2.9, acceptance 3), so the jobs have to be
      // spread to prove it: p1 carries the pull that wedges (into the NFS
      // mount bind-mounted at /local-pull) and a watched push held by
      // connection; p2 carries a scheduled pull into the SAME mount; p3
      // carries a scheduled push whose local folder is a docker volume -
      // reachable by neither, so it must keep running. B starts empty and
      // the push folder starts empty, so before the wedge is declared the
      // scheduled jobs only ever skip or move nothing.
      await app.mkdir('/local-push/p1side');
      await app.mkdir('/local-push/up');
      await app.configureJobs([
        app.connection(),
        app.connection({ id: 'p2', name: 'Second' }),
        app.connection({ id: 'p3', name: 'Third', login: 'other', pass: 'other-password' })
      ], [
        app.job({ id: 'p1-pull', ...SLOW }),
        app.pushJob({ id: 'p1-push', source: '/local-push/p1side', target: '/downloads/p1out',
          pushWatchEnabled: true, ...SLOW }),
        app.job({ id: 'p2-pull', connectionId: 'p2', source: '/downloads/B', target: '/local-pull/B',
          pullCronEnabled: true, pullCronSchedule: SCHEDULE }),
        app.pushJob({ id: 'p3-push', connectionId: 'p3', source: '/local-push/up', target: '/home/other/out',
          pushCronEnabled: true, pushCronSchedule: SCHEDULE })
      ]);
      await h.until(async () => (await app.containerLogs()).includes('[Watcher] Watching for changes on: /local-push/p1side'),
        { timeoutMs: 30000, label: 'the watched push folder of p1 to be watched' });

      await startSlowPull(h, app);
      // Safe to look at the mount only while it is healthy.
      await h.until(async () => (await localNames(app)).some((n) => n.endsWith('.lftp')),
        { label: 'a download to be in flight' });

      await h.nfs.isolate();

      // The next flush waits for a server that is not there.
      const stuck = await h.until(async () => (await app.procs()).find((p) => /^lftp-r\d+$/.test(p.comm) && p.state === 'D'),
        { timeoutMs: 30000, label: 'lftp to block in uninterruptible I/O' });
      observed.lftpWchan = (await app.exec(`cat /proc/${stuck.pid}/wchan`)).trim();

      // SIGTERM at the first tick past the limit, SIGKILL 15 s later, and
      // 30 s after that the process is declared wedged.
      await app.waitForLog('pull', /\[Watchdog\] Pull sync has been running for over/, 40000);
      await h.sleep(4000);
      observed.aliveAfterSigterm = !!(await app.procs()).find((p) => /^lftp-r\d+$/.test(p.comm));
      await app.waitForLog('pull', /is WEDGED/, 70000);
      observed.stuckAfterSigkill = (await app.procs()).filter((p) => p.state === 'D').map((p) => p.comm);
      observed.healthWedged = (await app.request('GET', '/api/health', undefined, {}, quick)).json;
      observed.watcherStopped = (await app.containerLogs()).includes('[Watcher] Closed the push directory watcher of job p1-push.');

      // While the pull is wedged: the scheduled push on its own volume and
      // connection still runs, and the scheduled pull into the same mount
      // does not.
      await app.write('/local-push/up/while-wedged.txt', 'pushed while another job was wedged\n');
      await h.sftp.write('/downloads/B/new.bin', h.blob('new', 3000));
      await h.until(async () => (await h.sftp.hashes('/home/other/out')).some((l) => l.includes('/home/other/out/while-wedged.txt')),
        { timeoutMs: 45000, label: 'the scheduled push of p3 to run while the pull was wedged' });
      observed.pushRanWhileWedged = true;
      await h.until(async () => (await app.containerLogs()).match(/\[Scheduler\] Skipping scheduled Pull sync of job p2-pull[^\n]*wedged/),
        { timeoutMs: 30000, label: 'the scheduled pull of p2 to be held by the wedge' });
      observed.pullHeldFiles = await h.sftp.entries('/downloads/B');
      observed.healthStillWedged = (await app.request('GET', '/api/health', undefined, {}, quick)).json;

      await h.nfs.restore();

      await app.waitForLog('pull', /no longer wedged/, 60000);
      observed.lastCompleted = (await app.jobStatus('p1-pull')).lastCompleted;
      observed.healthAfter = (await app.request('GET', '/api/health', undefined, {}, quick)).status;
      // The held pull runs as soon as the wedge is gone.
      await h.until(async () => (await h.sftp.entries('/downloads/B')).length === 0,
        { timeoutMs: 45000, label: 'the held pull of p2 to run after the wedge cleared' });
      observed.watcherBack = ((await app.containerLogs()).match(/\[Watcher\] Watching for changes on: \/local-push\/p1side/g) || []).length;

      // Waiting on a page under writeback is uninterruptible on Linux, so
      // this holds on any kernel that has the state; the test host showed
      // `folio_wait_bit_common`.
      assert.ok(stuck, 'lftp never blocked on the hung mount');
      assert.equal(observed.aliveAfterSigterm, true, 'lftp did not survive SIGTERM');
      assert.ok(observed.stuckAfterSigkill.some((c) => /^lftp-r\d+$/.test(c)), `lftp did not survive SIGKILL: ${observed.stuckAfterSigkill}`);
      // Health means what it always meant: unhealthy while any run is wedged.
      assert.equal(observed.healthWedged.healthy, false);
      assert.match(observed.healthWedged.reasons.join(' '), /pull sync is wedged/);
      assert.equal(observed.healthStillWedged.healthy, false, 'health turned healthy while the run was still wedged');
      // The scoping itself (acceptance 3).
      assert.match((await app.log('push')).replace(/\n/g, ' '), /\[job p3-push r\d+\] Push Sync started by schedule/);
      assert.deepEqual(observed.pullHeldFiles, ['new.bin'], 'the pull on the same mount ran while the wedge held');
      assert.equal(observed.watcherStopped, true, 'the wedge did not stop the watched push on its own connection');
      assert.ok(observed.watcherBack >= 2, 'the watched push of p1 did not come back after the wedge cleared');
      assert.equal(observed.lastCompleted.status, 'failed (timed out)');
      assert.match(await app.log('pull'), /no longer wedged \(the stuck process has exited\)\. Automatic syncs resume\./);
      assert.equal(observed.healthAfter, 200);

      // Stop the schedules from firing for the rest of the suite: the
      // app's containers stay up until the suite's sweep, and a leftover
      // p2-pull would go on competing for /downloads/B with every later
      // test that seeds it.
      await app.configure();
      await app.waitJobsIdle();
    } finally {
      await h.nfs.restore().catch(() => {});
      await h.nfs.umount(mount);
    }
    for (const [k, v] of Object.entries(observed)) t.note(`${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
  }, { slow: true });
});
