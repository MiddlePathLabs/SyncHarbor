'use strict';
// Acceptance 5: a run is refused - queued, with the reason - when its
// source or target equals, contains or sits inside a running job's source
// or target (2.7). One integration test per relation: equal, containing,
// inside and disjoint. The run limits are all open in here, so the overlap
// rule is the only thing that can hold a run back.
//
// The shape: the holder transfers under a slow throttle on its schedule;
// while it does, the waiting job is started from the API. The waiting job
// is the job the API start names, so each relation puts it on the
// runs, so each relation puts it on the connection and the side it needs.
const assert = require('assert/strict');
const { test, describe } = require('../lib/runner');
const { EVERY_SECONDS } = require('../lib/fixtures');

// A throttle that is active all week, so the holder's run is still
// transferring when the waiting job asks to start. Same values as SLOW,
// spelled on the job where the migration keeps them.
const SLOW_JOB = {
  throttleEnabled: true,
  throttleDownloadLimit: 8,   // KB/s
  throttleUploadLimit: 8,
  throttleScheduleStart: '00:00',
  throttleScheduleEnd: '23:59',
  throttleScheduleDays: [0, 1, 2, 3, 4, 5, 6]
};

// The run limits, all open: only the overlap rule can hold a run here.
const NO_LIMITS = { perConnectionRunLimit: 0, globalRunLimit: 0, sshProcessCap: 0 };

// The queue's log line of a waiting job.
const queueLineOf = (log, jobId) =>
  (new RegExp(`\\[job ${jobId}\\] \\[Queue\\] Pull sync of job ${jobId} is waiting: ([^\\n]+)`).exec(log) || [])[1];

// One relation. `waiter` and `holder` describe the two jobs; `active` is
// the connection whose pull job the API start runs (always the waiter).
// `expectQueued` says whether the waiter must wait, and with what reason.
async function overlapRelation(h, t, { holder, waiter, active, expectQueued }) {
  const app = await h.startApp();
  await app.configureJobs([
    app.connection(),
    app.connection({ id: 'p2', name: 'Second', login: 'other', pass: 'other-password' })
  ], [
    app.job({ id: waiter.id, connectionId: waiter.connectionId, source: waiter.source, target: waiter.target }),
    app.job({
      id: 'holder', connectionId: 'p1', source: holder.source, target: holder.target,
      enabled: true, pullCronEnabled: true, pullCronSchedule: EVERY_SECONDS(6), ...SLOW_JOB
    })
  ], NO_LIMITS);

  // The holder starts on its own schedule and gets as far as transferring.
  await h.until(() => h.sftp.exists(`${holder.source}_lftp`),
    { timeoutMs: 30000, label: 'the scheduled run to be transferring' });

  // The waiting job asks to start beside it.
  const started = await app.request('POST', '/api/sync/start/' + waiter.id);
  assert.equal(started.json && started.json.success, true, started.text);

  if (expectQueued) {
    const reason = await h.until(async () => queueLineOf(await app.log('pull'), waiter.id),
      { timeoutMs: 15000, label: `job ${waiter.id} to queue` });
    assert.match(reason, expectQueued);
    const status = await app.jobStatus(waiter.id);
    assert.equal(status.isSyncing, true);
    assert.equal(status.status, 'queued');
    // Nothing of it has run: its own source folder still holds its file
    // while the holder still holds the overlapping folder.
    assert.ok(await h.sftp.exists(`${holder.source}_lftp`), 'the holder finished too soon to prove the wait');
    assert.ok((await h.sftp.entries(waiter.source)).includes(waiter.file),
      `${waiter.id} started while its paths overlapped a running job`);
    t.note(`${waiter.id} queued with: ${reason}`);

    // Its turn comes when the holder's folder is free again.
    const lastCompleted = await app.waitSync(waiter.id, { timeoutMs: 60000 });
    assert.notEqual(lastCompleted, null, `${waiter.id} never ran after the holder finished`);
    assert.equal((await app.jobStatus(waiter.id)).status, 'idle');
    if (waiter.expectHash) {
      await h.until(async () => (await app.hashes(waiter.target)).some((l) => l.startsWith(waiter.expectHash)),
        { timeoutMs: 30000, label: `the waiting job's file to arrive in ${waiter.target}` });
    }
  } else {
    // Disjoint: it runs at once, beside the holder, which is what the open
    // run limits and the disjoint folders leave it free to do.
    await h.until(async () => (await app.hashes(waiter.target)).some((l) => l.startsWith(waiter.expectHash)),
      { timeoutMs: 30000, label: 'the disjoint job to run beside the holder' });
    assert.ok(await h.sftp.exists(`${holder.source}_lftp`),
      'the holder was not transferring any more when the disjoint job ran');
    assert.equal(queueLineOf(await app.log('pull'), waiter.id), undefined,
      'the disjoint job waited behind the holder');
    t.note(`${waiter.id} ran beside the holder without waiting`);
  }

  // Stop the schedules from firing for the rest of the suite.
  await app.configure();
    await app.waitJobsIdle();
}

describe('overlapping paths', () => {
  test('equal: a second pull of the same local target waits, then runs', async (h, t) => {
    await h.sftp.remove('/downloads/A', '/downloads/A_lftp', '/downloads/W', '/downloads/W_lftp');
    await h.sftp.write('/downloads/A/big.bin', h.blob('ov-big', 64 * 1024));
    await h.sftp.write('/downloads/W/wait.bin', h.blob('ov-wait', 12 * 1024));
    // The waiter reads its own remote folder but writes the holder's local
    // target; the limits are open, so only the equal local folder refuses.
    await overlapRelation(h, t, {
      active: 'p1',
      holder: { source: '/downloads/A', target: '/local-pull/A' },
      waiter: {
        id: 'w-pull', connectionId: 'p1', source: '/downloads/W', target: '/local-pull/A',
        file: 'wait.bin', expectHash: h.sha256(h.blob('ov-wait', 12 * 1024))
      },
      expectQueued: /its target \/local-pull\/A overlaps the local folder \/local-pull\/A of the running job holder \(equal\)/
    });
  });

  test('containing: a pull of the folder around the running job\'s source waits, then runs', async (h, t) => {
    await h.sftp.remove('/downloads/ov', '/downloads/ov_lftp');
    await h.sftp.write('/downloads/ov/inner/big.bin', h.blob('ov-inner', 64 * 1024));
    await h.sftp.write('/downloads/ov/extra.txt', 'extra file\n');
    // The waiter's source contains the holder's source, on the same
    // connection: the holder's rename lives inside what the waiter reads.
    await overlapRelation(h, t, {
      active: 'p1',
      holder: { source: '/downloads/ov/inner', target: '/local-pull/H' },
      waiter: {
        id: 'w-pull', connectionId: 'p1', source: '/downloads/ov', target: '/local-pull/W',
        file: 'extra.txt', expectHash: h.sha256('extra file\n')
      },
      expectQueued: /its source \/downloads\/ov overlaps the remote folder \/downloads\/ov\/inner of the running job holder \(contains\)/
    });
  });

  test('inside: a pull whose local target sits inside the running job\'s waits - across connections, then runs', async (h, t) => {
    await h.sftp.remove('/downloads/A', '/downloads/A_lftp');
    await h.sftp.write('/downloads/A/big.bin', h.blob('in-big', 64 * 1024));
    await h.sftp.remove('/home/other/w', '/home/other/w_lftp');
    await h.sftp.write('/home/other/w/wait.bin', h.blob('in-wait', 12 * 1024), 'other');
    // The waiter is on another connection, so the remote side never
    // compares; the local side does, always - one filesystem.
    await overlapRelation(h, t, {
      active: 'p2',
      holder: { source: '/downloads/A', target: '/local-pull/A' },
      waiter: {
        id: 'w-pull', connectionId: 'p2', source: '/home/other/w', target: '/local-pull/A/inner',
        file: 'wait.bin', expectHash: h.sha256(h.blob('in-wait', 12 * 1024))
      },
      expectQueued: /its target \/local-pull\/A\/inner overlaps the local folder \/local-pull\/A of the running job holder \(inside\)/
    });
  });

  test('disjoint: a pull of its own folders runs beside the running job', async (h, t) => {
    await h.sftp.remove('/downloads/A', '/downloads/A_lftp', '/downloads/D', '/downloads/D_lftp');
    await h.sftp.write('/downloads/A/big.bin', h.blob('d-big', 64 * 1024));
    await h.sftp.write('/downloads/D/wait.bin', h.blob('d-wait', 12 * 1024));
    // Same connection, same shapes, nothing shared: with the run limits
    // open, the overlap rule is the only gate and it lets it through.
    await overlapRelation(h, t, {
      active: 'p1',
      holder: { source: '/downloads/A', target: '/local-pull/A' },
      waiter: {
        id: 'w-pull', connectionId: 'p1', source: '/downloads/D', target: '/local-pull/D',
        file: 'wait.bin', expectHash: h.sha256(h.blob('d-wait', 12 * 1024))
      },
      expectQueued: null
    });
  });
});
