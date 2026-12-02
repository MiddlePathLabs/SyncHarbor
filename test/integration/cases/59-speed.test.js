'use strict';
// The log, speed and history part of acceptance 13 (2.10, 4.3): two jobs
// pulling at once, on two connections because the per-connection limit is 1.
// Every history entry, every speed reading and every log line belongs to the
// job that produced it - each job writes its own log file (4.3), so this is
// also where the two logs are read side by side and neither is found in the
// other's. Each job gets the share of the configured limit it was given (the
// limit is divided among the running jobs - each lftp process applies
// net:limit-total-rate to itself, so two of them would otherwise get twice
// the configured figure, A30). The /proc/net/dev figure is one aggregate,
// labelled as such.
const assert = require('assert/strict');
const { test, describe } = require('../lib/runner');
const { EVERY_SECONDS } = require('../lib/fixtures');

// A throttle that is active all week: 8 KB/s configured, 4 KB/s each once
// two jobs transfer at once. Same values as SLOW, spelled on the job where
// the migration keeps them.
const SLOW_JOB = {
  throttleEnabled: true,
  throttleDownloadLimit: 8,   // KB/s
  throttleUploadLimit: 8,
  throttleScheduleStart: '00:00',
  throttleScheduleEnd: '23:59',
  throttleScheduleDays: [0, 1, 2, 3, 4, 5, 6]
};

const JOBS = ['a-pull', 'o-pull'];
const SOURCE = { 'a-pull': '/downloads/A', 'o-pull': '/home/other/s' };
const TARGET = { 'a-pull': '/local-pull/A', 'o-pull': '/local-pull/O' };

// The lines of a sync log with the [DEBUG] script blocks removed: those are
// written verbatim for the snapshot tests (byte for byte), so they are the
// one part of a job's log that does not carry a job prefix. The block is
// framed by two dash lines; the first opens it, the second closes it.
function linesWithoutScriptBlocks(log) {
  const out = [];
  let inBlock = false;
  let dashesSeen = 0;
  for (const line of log.split('\n')) {
    if (line.includes('[DEBUG] Executing LFTP script:')) {
      inBlock = true;
      dashesSeen = 0;
      continue;
    }
    if (inBlock) {
      if (line.trim() === '-------------------------------------') dashesSeen++;
      if (dashesSeen === 2) inBlock = false;
      continue;
    }
    out.push(line);
  }
  return out;
}

describe('throttle and speed', () => {
  test('two pulling jobs at once: the log, the speed and the history of each belong to the job that produced them, and the limit is shared', async (h, t) => {
    await h.sftp.remove('/downloads/A', '/downloads/A_lftp');
    await h.sftp.remove('/home/other/s', '/home/other/s_lftp');
    await h.sftp.write('/downloads/A/one.bin', h.blob('a-speed', 48 * 1024));
    await h.sftp.write('/home/other/s/one.bin', h.blob('o-speed', 48 * 1024), 'other');

    const app = await h.startApp();
    const schedule = EVERY_SECONDS(6);
    // logLevel 3 so each run logs the [DEBUG] script block its share is
    // read from. Both jobs fire on the same cron tick, so both hold a
    // transfer slot before either script is built - the divisor each sees
    // is 2.
    await app.configureJobs([
      app.connection({ logLevel: 3 }),
      app.connection({ id: 'p2', name: 'Second', login: 'other', pass: 'other-password', logLevel: 3 })
    ], [
      app.job({ id: 'a-pull', source: SOURCE['a-pull'], target: TARGET['a-pull'],
        enabled: true, pullCronEnabled: true, pullCronSchedule: schedule, ...SLOW_JOB }),
      app.job({ id: 'o-pull', connectionId: 'p2', source: SOURCE['o-pull'], target: TARGET['o-pull'],
        enabled: true, pullCronEnabled: true, pullCronSchedule: schedule, ...SLOW_JOB })
    ]);

    const socket = h.openSocket(app);
    await socket.opened;

    // Both runs go at once (48 KiB at the 4 KiB/s share is about 12 s).
    // The folders' state settles before the runs are reported: _lftp is
    // gone as soon as the drained mirror removes it, so the thing waited
    // for is each job's transferring entry in the history, which is written
    // only once the run (and its after-run cleanup) has fully ended.
    const transferring = async () => (await app.history())
      .filter((e) => JOBS.includes(e.jobId) && e.bytesTransferred > 0);
    try {
      await h.until(async () => (await transferring()).length === 2,
        { timeoutMs: 90000, label: 'both pulls to be recorded' });
    } finally {
      socket.close();
    }
    const messages = socket.messages;

    // Read the logs and the history as they stand: the sources are drained
    // and move mode means no second transferring run can begin, so later
    // cron ticks only append skip entries the filters below step over.
    // (Stopping the schedules restarts the container, and docker stop
    // landing on one of those skip runs would append [System] interrupt
    // lines to these logs - so the stop comes after the reads.)
    const logs = {};
    for (const job of JOBS) logs[job] = await app.log(job);
    const history = (await app.history()).filter((e) => JOBS.includes(e.jobId));

    // One file per job (4.3): each run's lines are in its own job's log, and
    // in no other job's - the two runs that wrote them ran at the same time.
    for (const job of JOBS) {
      const other = JOBS.find((j) => j !== job);
      assert.match(logs[job], new RegExp(`\\[job ${job} r\\d+\\]`),
        `${job}'s own log carries none of its lines`);
      assert.doesNotMatch(logs[job], new RegExp(`\\[job ${other} `),
        `${job}'s log carries lines of ${other}`);
      assert.doesNotMatch(logs[job], new RegExp(`--Move "${SOURCE[other]}_lftp"`),
        `${job}'s log carries the script of ${other}`);
    }

    // The share: each run's script carries half the configured 8 KiB/s.
    for (const job of JOBS) {
      const blocks = logs[job].split('[DEBUG] Executing LFTP script:');
      const block = blocks.filter((b) => b.includes(`--Move "${SOURCE[job]}_lftp"`))[0];
      assert.ok(block, `no script block mirrors ${SOURCE[job]}_lftp`);
      assert.match(block, /set net:limit-total-rate 4096:4096/,
        `${job} did not get half of the configured limit`);
      assert.match(logs[job], new RegExp(`\\[job ${job} r\\d+\\] \\[Throttle\\] Bandwidth limits active: Download 4 KB/s, Upload 4 KB/s`));
    }

    // The history: each job's entry carries that job's own lftp accounting,
    // read from the lines of its own log.
    for (const job of JOBS) {
      const transferred = Number((new RegExp(`\\[job ${job} r\\d+\\][^\\n]*?(\\d+) bytes transferred`)
        .exec(logs[job]) || [])[1]);
      const entries = history.filter((e) => e.jobId === job && e.bytesTransferred > 0);
      assert.equal(entries.length, 1, `${job} recorded ${entries.length} transferring runs`);
      assert.equal(entries[0].bytesTransferred, transferred,
        `${job}'s history bytes are not its own lftp figure`);
      assert.ok(entries[0].speedMbps > 0, `${job}'s history has no speed`);
      assert.ok(entries[0].durationSeconds > 0, `${job}'s history has no duration`);
    }

    // The live speed readings: each carries the job that produced it, and
    // the /proc/net/dev figure is one aggregate labelled as such.
    const perJob = messages.filter((m) => m.type === 'current_speed');
    assert.ok(perJob.length > 0, 'no live speed reading was broadcast');
    for (const m of perJob) {
      assert.ok(JOBS.includes(m.jobId), `a speed reading belongs to no job: ${JSON.stringify(m)}`);
      assert.equal(typeof m.speedMbps, 'number');
    }
    for (const job of JOBS) {
      assert.ok(perJob.some((m) => m.jobId === job), `no speed reading of ${job} while it transferred`);
    }
    const aggregate = messages.filter((m) => m.type === 'container_speed');
    assert.ok(aggregate.length > 0, 'the container-wide figure was never broadcast');
    for (const m of aggregate) {
      assert.equal('jobId' in m, false, 'the aggregate figure names a job');
      assert.equal(m.type, 'container_speed');
    }
    t.note(`${perJob.length} per-job speed readings (${JOBS.map((j) => perJob.filter((m) => m.jobId === j).length).join('/')}); ` +
      `${aggregate.length} container-wide readings`);

    // Each job's own log: outside the [DEBUG] script blocks, every line
    // names the job whose log it is.
    for (const job of JOBS) {
      const foreign = linesWithoutScriptBlocks(logs[job])
        .filter((l) => l.trim())
        .filter((l) => !l.startsWith(`[job ${job} `));
      assert.deepEqual(foreign, [], `lines of ${job}'s log that are not its own`);
    }

    // Stop the schedules from firing for the rest of the suite.
    await app.configure();
    await app.waitJobsIdle();
  });
});
