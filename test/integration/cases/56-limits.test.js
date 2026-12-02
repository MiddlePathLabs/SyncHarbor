'use strict';
// Acceptance 4: the per-connection run limit, the global run limit and the
// ssh process cap are all respected (2.6). A run that does not fit is
// queued, FIFO, with the reason in the log, and runs when its turn comes.
// Each test pins one cap with the other two open, so the reason in the
// queue's log line says which one held the run.
//
// The shape: one job (the holder) transfers under a slow throttle on its
// schedule; while it does, the waiting job is started from the API by its
// job id, so each test puts it where its cap needs it.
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

// The queue's log line of a waiting job: `[job <id>] [Queue] Pull sync of
// job <id> is waiting: <reason>. It starts when its turn comes.`
const queueLineOf = (log, jobId) =>
  (new RegExp(`\\[job ${jobId}\\] \\[Queue\\] Pull sync of job ${jobId} is waiting: ([^\\n]+)`).exec(log) || [])[1];

// One pinned cap. `holder` and `waiter` describe the two jobs (their blob
// seed is their id), `active` the connection whose pull job the API start
// runs (always the waiter), `top` the stored limits and `reasonRe` what the
// queue's log line has to say.
async function pinCap(h, t, { holder, waiter, active, tuning = {}, top, reasonRe }) {
  const app = await h.startApp();
  await app.configureJobs([
    app.connection(tuning),
    app.connection({ id: 'p2', name: 'Second', login: 'other', pass: 'other-password', ...tuning })
  ], [
    app.job({ id: waiter.id, connectionId: waiter.connectionId, source: waiter.source, target: waiter.target }),
    app.job({
      id: holder.id, connectionId: holder.connectionId, source: holder.source, target: holder.target,
      enabled: true, pullCronEnabled: true, pullCronSchedule: EVERY_SECONDS(6), ...SLOW_JOB
    })
  ], top);

  // The holder starts on its own schedule and gets as far as transferring.
  await h.until(() => h.sftp.exists(`${holder.source}_lftp`),
    { timeoutMs: 30000, label: 'the scheduled run to be transferring' });

  // The waiting job asks to start while the holder holds the cap.
  const started = await app.request('POST', '/api/sync/start/' + waiter.id);
  assert.equal(started.json && started.json.success, true, started.text);
  const reason = await h.until(async () => queueLineOf(await app.log('pull'), waiter.id),
    { timeoutMs: 15000, label: `job ${waiter.id} to queue` });
  assert.match(reason, reasonRe);

  // It queued rather than started: the status says so, and nothing of it
  // has touched its own folder.
  const status = await app.jobStatus(waiter.id);
  assert.equal(status.isSyncing, true, 'the queued run does not hold its job\'s run slot');
  assert.equal(status.status, 'queued');
  assert.deepEqual(await h.sftp.entries(waiter.source), ['one.bin'], `${waiter.id} started while the cap was held`);

  // Its turn comes: both folders empty, both files where they belong.
  await h.until(async () =>
    (await h.sftp.entries(holder.source)).length === 0 && (await h.sftp.entries(waiter.source)).length === 0,
  { timeoutMs: 60000, label: 'both pulls to finish' });
  await h.until(async () =>
    !(await h.sftp.exists(`${holder.source}_lftp`)) && !(await h.sftp.exists(`${waiter.source}_lftp`)),
  { timeoutMs: 45000, label: 'both after-run cleanups to finish' });
  assert.deepEqual(await app.hashes(holder.target),
    [`${h.sha256(h.blob(holder.id, 48 * 1024))}  ${holder.target}/one.bin`]);
  assert.deepEqual(await app.hashes(waiter.target),
    [`${h.sha256(h.blob(waiter.id, 24 * 1024))}  ${waiter.target}/one.bin`]);
  t.note(`${waiter.id} queued with: ${reason}`);

  // Stop the schedules from firing for the rest of the suite.
  await app.configure();
    await app.waitJobsIdle();
}

describe('limits and the queue', () => {
  test('two jobs on one connection: the second waits for the per-connection run limit, then runs', async (h, t) => {
    for (const dir of ['/downloads/A', '/downloads/B']) await h.sftp.remove(dir, `${dir}_lftp`);
    await h.sftp.write('/downloads/A/one.bin', h.blob('a-pull', 48 * 1024));
    await h.sftp.write('/downloads/B/one.bin', h.blob('b-pull', 24 * 1024));
    // Both jobs on connection p1; the default per-connection limit of 1 is
    // set explicitly, and the other two caps are open.
    await pinCap(h, t, {
      active: 'p1',
      top: { perConnectionRunLimit: 1, globalRunLimit: 0, sshProcessCap: 0 },
      holder: { id: 'a-pull', connectionId: 'p1', source: '/downloads/A', target: '/local-pull/A' },
      waiter: { id: 'b-pull', connectionId: 'p1', source: '/downloads/B', target: '/local-pull/B' },
      reasonRe: /the per-connection run limit \(1\) is already held by 1 run on connection p1/
    });
  });

  test('the global run limit holds across connections', async (h, t) => {
    await h.sftp.remove('/downloads/A', '/downloads/A_lftp');
    await h.sftp.write('/downloads/A/one.bin', h.blob('a-pull', 48 * 1024));
    await h.sftp.remove('/home/other/g', '/home/other/g_lftp');
    await h.sftp.write('/home/other/g/one.bin', h.blob('o-pull', 24 * 1024), 'other');
    // The two jobs sit on different connections with their per-connection
    // limits open, so it is the global limit of 1 that holds the second.
    await pinCap(h, t, {
      active: 'p2',
      top: { perConnectionRunLimit: 0, globalRunLimit: 1, sshProcessCap: 0 },
      holder: { id: 'a-pull', connectionId: 'p1', source: '/downloads/A', target: '/local-pull/A' },
      waiter: { id: 'o-pull', connectionId: 'p2', source: '/home/other/g', target: '/local-pull/O' },
      reasonRe: /the global run limit \(1\) is already held/
    });
  });

  test('two jobs that each reserve 16 ssh processes wait when the cap is 24', async (h, t) => {
    await h.sftp.remove('/downloads/A', '/downloads/A_lftp');
    await h.sftp.write('/downloads/A/one.bin', h.blob('a-pull', 48 * 1024));
    await h.sftp.remove('/home/other/g', '/home/other/g_lftp');
    await h.sftp.write('/home/other/g/one.bin', h.blob('o-pull', 24 * 1024), 'other');
    // nsegment 8 x nfile 2 = 16 reserved per run (finding A31): a cap of 24
    // fits one such run but not two, and the run limits are open.
    await pinCap(h, t, {
      active: 'p2',
      tuning: { nsegment: '8' },
      top: { perConnectionRunLimit: 0, globalRunLimit: 0, sshProcessCap: 24 },
      holder: { id: 'a-pull', connectionId: 'p1', source: '/downloads/A', target: '/local-pull/A' },
      waiter: { id: 'o-pull', connectionId: 'p2', source: '/home/other/g', target: '/local-pull/O' },
      reasonRe: /the ssh process cap \(24\) would be passed \(16 reserved, this run reserves 16\)/
    });
  });
});
