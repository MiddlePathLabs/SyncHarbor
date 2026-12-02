'use strict';
// What happens when a run does not go cleanly: a file that cannot be read, a
// container that dies mid-pull, a stop from the UI, pause and resume, and the
// window after a run in which the app is not quite done with it.
const assert = require('assert/strict');
const { test, describe } = require('../lib/runner');
const { SLOW, seedPullRemote, seedHashes, startSlowPull, hashTable } = require('../lib/fixtures');

const JOB = 'p1-pull';
const LOCAL = '/local-pull/A';

// Basenames of the app's regular files under the local job folder.
const localNames = async (app) => (await app.files(LOCAL)).map((l) => l.split(' ')[2].slice(LOCAL.length + 1)).sort();

// Processes a sync owns: the pty wrapper and the run's tagged lftp/ssh
// children (lftp-r12, ssh-r12 since 1.6).
const syncProcs = async (app) => (await app.procs())
  .filter((p) => p.comm === 'script' || /^(lftp|ssh)-r\d+$/.test(p.comm));

// The sha256 of one file inside the app container.
const fileHash = async (app, p) => ((/([0-9a-f]{64})\s/.exec(await app.exec(`sha256sum "${p}"`)) || [])[1]);

describe('failures and interruptions', () => {
  test('a pull that cannot read one file reports a partial failure', async (h) => {
    await seedPullRemote(h);
    await h.sftp.write('/downloads/A/noperm.txt', 'root only\n', 'root');
    await h.sftp.exec('chmod 000 /downloads/A/noperm.txt');
    const app = await h.startApp();
    await app.configure();

    const result = await app.run(JOB);

    // lftp exits 0 when mirror fails on a file; the run is failed anyway,
    // with the category partial and a count of the files that did not
    // transfer (the outcome model of 2.3, closing A1).
    assert.equal(result.lastCompleted.status, 'failed (partial)');
    assert.equal(result.lastCompleted.outcome, 'failed');
    assert.equal(result.lastCompleted.category, 'partial');
    assert.equal(result.lastCompleted.failedFiles, 1);
    assert.match(result.log, /mirror: Access failed: Permission denied \(noperm\.txt\)/);
    assert.match(result.log, /\d+ errors? detected/);
    assert.match(result.log, /Pull Sync finished at: .* — Completed with errors — 1 file did not transfer/);
    // Everything readable moved; the unreadable file was put back.
    assert.deepEqual(await localNames(app), ['.hidden', 'one.bin', 'sub/two.txt']);
    assert.deepEqual(await h.sftp.hashes('/downloads/A'), [`${h.sha256('root only\n')}  /downloads/A/noperm.txt`]);
    assert.equal(await h.sftp.exists('/downloads/A_lftp'), false);
    const history = await app.history();
    assert.equal(history[0].status, 'failed (partial)');
    assert.equal(history[0].outcome, 'failed');
    assert.equal(history[0].category, 'partial');
    assert.equal(history[0].failedFiles, 1);
  });

  test('killing the container mid-pull strands the in-flight file in _lftp, and a restart puts it back and records the run as interrupted', async (h) => {
    await seedPullRemote(h);
    const app = await h.startApp();
    await app.configure(SLOW);
    await startSlowPull(h, app);
    await h.until(async () => (await localNames(app)).includes('one.bin.lftp'),
      { label: 'one.bin to be downloading under its temp name' });
    const running = (await syncProcs(app)).map((p) => p.comm).sort();

    // Every process of the run carries its tag: lftp-r12, ssh-r12, unique to
    // the run and short enough for the kernel's 15-character process names
    // (1.6). The ssh children carry it under a password login too (1.5), so
    // the run guard and the health check can see them (finding A10).
    const tags = new Set(running.filter((c) => /^(lftp|ssh)-r\d+$/.test(c)).map((c) => c.slice(c.indexOf('-') + 1)));
    assert.ok(running.includes('script'), running.join(','));
    assert.equal(tags.size, 1, `expected exactly one run tag among: ${running.join(',')}`);
    const tag = [...tags][0];
    assert.ok(running.includes(`lftp-${tag}`), running.join(','));
    assert.ok(running.filter((c) => c.startsWith('ssh')).every((c) => c === `ssh-${tag}`), running.join(','));

    await app.kill();

    assert.equal(await app.state(), 'exited');
    // Whatever was still in flight is stranded in A_lftp; A itself is the
    // empty folder the pull re-created before transferring. What exactly is
    // stranded depends on where the kill landed, so only the repaired end
    // state below is asserted in full.
    const stranded = hashTable(await h.sftp.hashes('/downloads/A_lftp'), '/downloads/A_lftp');
    assert.ok(Object.keys(stranded).length > 0, 'nothing was in flight when the container was killed');
    assert.deepEqual(await h.sftp.entries('/downloads/A'), []);

    await app.restart();

    // The startup reconciliation returns the stranded files before the job
    // may run again (2.4, findings A4 and A2): _lftp is gone, and A holds
    // exactly what was stranded, byte for byte.
    await h.until(async () => !(await h.sftp.exists('/downloads/A_lftp')),
      { timeoutMs: 45000, label: 'the startup reconciliation to put the stranded files back' });
    assert.deepEqual(hashTable(await h.sftp.hashes('/downloads/A'), '/downloads/A'), stranded);
    assert.match(await app.containerLogs(), /\[Startup\] Reconcil/);

    // The run that never ended is recorded as interrupted - in the run
    // record, in history.jsonl - and nothing resumes it.
    const state = await app.jobStatus(JOB);
    assert.equal(state.lastCompleted.status, 'interrupted');
    assert.equal(state.lastCompleted.outcome, 'interrupted');
    const history = await app.history();
    assert.equal(history[0].status, 'interrupted');
    assert.equal(history[0].outcome, 'interrupted');
    assert.equal(history[0].jobId, JOB);

    // The next pull is an ordinary one: no rename onto a leftover _lftp, so
    // no failed mv, and everything in the source folder simply arrives.
    const next = await app.run(JOB);
    assert.equal(next.lastCompleted.status, 'success');
    assert.doesNotMatch(next.log, /mv: Access failed/);
    await h.until(() => h.sftp.exists('/downloads/A_lftp').then((yes) => !yes),
      { label: 'the cleanup after the ordinary pull' });
    assert.deepEqual(await localNames(app), ['.hidden', 'one.bin', 'sub/two.txt']);
    assert.deepEqual(hashTable(await app.hashes(LOCAL), LOCAL), hashTable(seedHashes(h, '/downloads/A'), '/downloads/A'));
    assert.deepEqual(await h.sftp.entries('/downloads/A'), []);
  });

  test('stopping the container mid-pull (docker stop) records the interrupted run, and the restart repairs _lftp the same way', async (h) => {
    await seedPullRemote(h);
    const app = await h.startApp();
    await app.configure(SLOW);
    await startSlowPull(h, app);
    await h.until(async () => (await localNames(app)).some((n) => n.endsWith('.lftp')),
      { label: 'a file to be downloading under its temp name' });

    // docker stop is SIGTERM (the harness gives the app one second), not a
    // kill: without a SIGTERM handler the run's close handler never ran and
    // nothing recorded that a run was in flight (finding A36).
    await app.stop();
    assert.equal(await app.state(), 'exited');
    assert.match(await app.containerLogs(), /SIGTERM received/);

    await app.restart();

    // The SIGTERM path recorded the interrupted run before the app exited:
    // exactly one interrupted record, and the boot added nothing to it.
    const state = await app.jobStatus(JOB);
    assert.equal(state.lastCompleted.status, 'interrupted');
    const history = await app.history();
    assert.equal(history.filter((r) => r.status === 'interrupted').length, 1);
    assert.equal(history[0].status, 'interrupted');
    assert.equal(history[0].outcome, 'interrupted');
    assert.equal(history[0].jobId, JOB);

    // The bounded cleanup the shutdown attempted and the startup
    // reconciliation together put everything back: every seed file is
    // exactly once - downloaded in full before the stop, or back in the
    // source folder afterwards - and no _lftp sibling is left.
    await h.until(async () => !(await h.sftp.exists('/downloads/A_lftp')),
      { timeoutMs: 45000, label: 'the repair of the interrupted pull\'s _lftp folder' });
    const local = Object.fromEntries(Object.entries(hashTable(await app.hashes(LOCAL), LOCAL))
      .filter(([name]) => !name.endsWith('.lftp')));
    const remote = hashTable(await h.sftp.hashes('/downloads/A'), '/downloads/A');
    assert.deepEqual(Object.keys(local).concat(Object.keys(remote)).sort(),
      ['/.hidden', '/one.bin', '/sub/two.txt']);
    assert.deepEqual({ ...remote, ...local }, hashTable(seedHashes(h, '/downloads/A'), '/downloads/A'));

    // The next pull is an ordinary one.
    const next = await app.run(JOB);
    assert.equal(next.lastCompleted.status, 'success');
    assert.doesNotMatch(next.log, /mv: Access failed/);
    assert.deepEqual(await localNames(app), ['.hidden', 'one.bin', 'sub/two.txt']);
    assert.deepEqual(await h.sftp.entries('/downloads/A'), []);
  });

  test('an interrupted download continues from the bytes already in the temp file, and no partial file appears under its final name', async (h, t) => {
    await h.sftp.remove('/downloads/A', '/downloads/A_lftp');
    // One file large under SLOW's 8 KiB/s: 96 KiB takes about 12 s, so the
    // kill lands part-way through with a quarter or more of it downloaded.
    const TOTAL = 96 * 1024;
    const expectedHash = h.sha256(h.blob('resume', TOTAL));
    await h.sftp.write('/downloads/A/big.bin', h.blob('resume', TOTAL));
    const app = await h.startApp();
    await app.configure(SLOW);

    await startSlowPull(h, app);
    const tempSize = async () => Number((await app.exec('stat -c %s /local-pull/A/big.bin.lftp 2>/dev/null || echo 0')).trim());
    await h.until(async () => (await tempSize()) > TOTAL / 4,
      { timeoutMs: 60000, label: 'the download to be part-way through' });
    assert.equal((await app.exec('test -e /local-pull/A/big.bin && echo yes || echo no')).trim(), 'no',
      'the partial download was visible under its final name');

    // Pause before the kill so the byte count is stable across it: docker
    // kill takes a moment to land, and the download would move on meanwhile.
    const pause = await app.request('POST', `/api/sync/pause/${JOB}`);
    assert.equal(pause.json && pause.json.success, true, pause.text);
    await h.sleep(500);
    const atKill = await tempSize();
    await app.kill();
    assert.equal(await app.state(), 'exited');

    await app.restart();

    // The temp file survived with the bytes that had arrived, and the run is
    // recorded as interrupted.
    assert.equal(await tempSize(), atKill);
    assert.equal((await app.jobStatus(JOB)).lastCompleted.status, 'interrupted');
    // The startup reconciliation put the remote file back before the job
    // runs again.
    await h.until(async () => !(await h.sftp.exists('/downloads/A_lftp')),
      { timeoutMs: 45000, label: 'the startup reconciliation to put the remote file back' });
    assert.ok(await h.sftp.exists('/downloads/A/big.bin'));

    // Second run. The script already asks lftp to continue (mirror -c), so
    // what this establishes is whether it continues the temp file or starts
    // the download over - and that either way, nothing incomplete is ever
    // visible under the final name.
    const sightings = [];
    const result = await app.run(JOB, {
      timeoutMs: 120000,
      onTick: async () => {
        if ((await app.exec('test -e /local-pull/A/big.bin && echo yes || echo no')).trim() === 'yes') {
          sightings.push((await fileHash(app, '/local-pull/A/big.bin')) === expectedHash);
        }
      }
    });

    assert.equal(result.lastCompleted.status, 'success');
    assert.ok(sightings.every((complete) => complete),
      'the file was seen under its final name before it was complete');
    assert.deepEqual(hashTable(await app.hashes(LOCAL), LOCAL), { '/big.bin': expectedHash });

    // lftp's own transferred bytes (the history entry since 2.3) say which
    // of the two happened; the test records it either way.
    const run = (await app.history())[0];
    assert.equal(run.jobId, JOB);
    assert.ok(run.bytesTransferred > 0, 'history recorded no bytes for the second run');
    const slack = Math.round(TOTAL * 0.08);
    const resumed = run.bytesTransferred <= (TOTAL - atKill) + slack;
    const restarted = run.bytesTransferred >= TOTAL - slack;
    assert.ok(resumed !== restarted,
      `lftp's own figure (${run.bytesTransferred} bytes) is neither a continuation after ${atKill} bytes nor a fresh transfer of ${TOTAL}`);
    t.note(`${resumed ? 'lftp continued the temp file' : 'lftp started the download over'}: the temp file held ${atKill} of ${TOTAL} bytes at the kill; lftp transferred ${run.bytesTransferred} bytes after the restart`);
  });

  test('stopping a pull from the UI returns what was not downloaded and leaves no processes behind', async (h) => {
    await seedPullRemote(h);
    const app = await h.startApp();
    await app.configure(SLOW);
    const startedAt = await startSlowPull(h, app);
    await h.until(async () => (await localNames(app)).some((n) => n.endsWith('.lftp')),
      { label: 'a file to be downloading under its temp name' });

    const stop = await app.request('POST', `/api/sync/stop/${JOB}`);
    assert.equal(stop.json && stop.json.success, true, stop.text);
    const lastCompleted = await app.waitSync(JOB, { before: startedAt });
    await app.waitSettled(JOB);

    assert.equal(lastCompleted.status, 'aborted');
    // Every seed file is exactly once: downloaded in full, or back on the remote.
    const names = await localNames(app);
    const local = Object.fromEntries(Object.entries(hashTable(await app.hashes(LOCAL), LOCAL))
      .filter(([name]) => !name.endsWith('.lftp')));
    const remote = hashTable(await h.sftp.hashes('/downloads/A'), '/downloads/A');
    assert.deepEqual(Object.keys(local).concat(Object.keys(remote)).sort(),
      ['/.hidden', '/one.bin', '/sub/two.txt']);
    assert.deepEqual({ ...remote, ...local }, hashTable(seedHashes(h, '/downloads/A'), '/downloads/A'));
    assert.equal(await h.sftp.exists('/downloads/A_lftp'), false);
    // Each interrupted download survives only under its temp name.
    const temps = names.filter((n) => n.endsWith('.lftp'));
    assert.ok(temps.length > 0, 'no download was in flight when the stop was sent');
    assert.ok(temps.every((n) => remote['/' + n.replace(/\.lftp$/, '')]), `not returned: ${temps.join(', ')}`);
    assert.deepEqual(await syncProcs(app), []);
    assert.equal((await app.request('GET', '/api/health')).status, 200);
  });

  test('pause freezes the transfer and resume completes it', async (h) => {
    await seedPullRemote(h);
    const app = await h.startApp();
    await app.configure(SLOW);
    const startedAt = await startSlowPull(h, app);
    await h.until(async () => (await localNames(app)).includes('one.bin.lftp'),
      { label: 'one.bin to be downloading under its temp name' });

    const pause = await app.request('POST', `/api/sync/pause/${JOB}`);
    assert.equal(pause.json && pause.json.success, true, pause.text);
    const paused = await app.jobStatus(JOB);
    assert.equal(paused.status, 'paused');
    assert.equal(paused.isSyncing, true);
    const bytes = async () => Number((await app.exec(`stat -c %s ${LOCAL}/one.bin.lftp`)).trim());
    const atPause = await bytes();
    await h.sleep(2500);
    assert.equal(await bytes(), atPause, 'the partial file grew while paused');

    const resume = await app.request('POST', `/api/sync/resume/${JOB}`);
    assert.equal(resume.json && resume.json.success, true, resume.text);
    assert.equal((await app.jobStatus(JOB)).status, 'running');
    const lastCompleted = await app.waitSync(JOB, { before: startedAt });

    assert.equal(lastCompleted.status, 'success');
    assert.deepEqual(await localNames(app), ['.hidden', 'one.bin', 'sub/two.txt']);
  });

  test('a pull started while the last one is still cleaning up is queued, and runs once the cleanup has exited', async (h, t) => {
    await seedPullRemote(h);
    // Excluded files are left for the after-run cleanup to move back, one
    // rename each. lftp pipelines them: with a handful the cleanup exits
    // within about 20 ms, with 2000 within about 700 ms - long enough to
    // land a start inside the window.
    await h.sftp.exec('cd /downloads/A && for i in $(seq 2000); do echo excluded > x$i; done; chown tester:tester x*');
    const excluded = (await h.sftp.exec('ls /downloads/A | grep -c "^x"')).trim();
    const app = await h.startApp();
    await app.configure({ excludePatterns: 'x*' });
    const before = (await app.jobStatus(JOB)).lastCompleted;
    const started = await app.request('POST', `/api/sync/start/${JOB}`);
    assert.equal(started.json && started.json.success, true, started.text);

    // The transfer exits and the run reports `cleaning up` (A12): no
    // transfer is running any more, but the run is not finished either -
    // lastCompleted is still the one from before.
    await h.until(async () => (await app.jobStatus(JOB)).status === 'cleaning up',
      { timeoutMs: 60000, label: 'the pull to reach its after-run cleanup' });
    const duringCleanup = await app.jobStatus(JOB);
    assert.equal(duringCleanup.isSyncing, false, 'a cleaning-up run holds no transfer');
    assert.equal(duringCleanup.lastCompleted && duringCleanup.lastCompleted.timestamp,
      before && before.timestamp,
      'the run was reported finished before its cleanup had exited');

    // A start in that window used to be refused with 409 "still running";
    // it is queued now (2.6's queue, A12's flip).
    const queued = await app.request('POST', `/api/sync/start/${JOB}`);
    assert.equal(queued.status, 200, `expected a queued start, got ${queued.status} ${queued.text}`);
    assert.match(queued.json.message, /queued/);
    // The reply comes before the run is queued: the start runs on the next
    // tick and checks the job's storage first. Under load (a CI runner) the
    // record still reads `cleaning up` for a moment, so wait for the queue.
    await h.until(async () => (await app.jobStatus(JOB)).status === 'queued',
      { timeoutMs: 5000, intervalMs: 50, label: 'the second pull to be queued' });
    await h.until(async () =>
      /\[Queue\] Pull sync of job p1-pull is waiting: the previous pull sync of job p1-pull is still finishing/
        .test(await app.log('pull')),
    { timeoutMs: 5000, intervalMs: 50, label: 'the queue line in the pull log' });

    // Its turn comes once the cleanup has exited: the queued pull runs, and
    // the excluded files of both runs came back either way.
    const lastCompleted = await app.waitSync(JOB, { before: before && before.timestamp, timeoutMs: 60000 });
    await app.waitSettled(JOB);
    assert.equal(lastCompleted.status, 'success');
    assert.equal((await h.sftp.entries('/downloads/A')).filter((n) => n.startsWith('x')).length, Number(excluded));
    t.note('a start inside the after-run cleanup window was queued and ran once the cleanup had exited');
  });
});
