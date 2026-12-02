'use strict';
// Unit tests for lib/runs.js's health classifier. /api/health's reasons come
// from the run records plus one pass over /proc - both plain data here, so the
// orphaned-ssh case (finding A10) can be fed straight to the classifier
// instead of waited for inside a container. A run's processes are matched by
// its tag (lftp-r17, ssh-r17, 1.6), so each case sets the record's tag the
// way the app's beginRunTag() would.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const runsLib = require('../../lib/runs.js');

const proc = (pid, comm, state = 'S') => ({ pid, comm, state, ppid: 1, start: '1' });

test('the health classifier reports a process table with an orphaned tagged ssh', () => {
  const runs = runsLib.createRuns();
  runs.get('pull').tag = 'r4';
  // A password login's ssh children carry the run's tag too (1.5); with no
  // lftp left they are orphaned connections the guard has to name.
  const table = new Map([
    [1, proc(1, 'node')],
    [21, proc(21, 'ssh-r4')],
    [22, proc(22, 'ssh-r4')]
  ]);
  const health = runsLib.healthReasons(runs, table, 240);
  assert.equal(health.healthy, false);
  assert.deepEqual(health.reasons, ['2 pull ssh processes are alive with no lftp left']);
});

test('the health classifier reports more than one lftp carrying the run tag', () => {
  const runs = runsLib.createRuns();
  runs.get('push').tag = 'r5';
  const table = new Map([
    [1, proc(1, 'node')],
    [31, proc(31, 'lftp-r5')],
    [32, proc(32, 'lftp-r5', 'D')]
  ]);
  const health = runsLib.healthReasons(runs, table, 240);
  assert.equal(health.healthy, false);
  assert.deepEqual(health.reasons, ['2 push lftp processes are alive (expected at most 1)']);
});

test('the health classifier reports a wedged run and its detail', () => {
  const runs = runsLib.createRuns();
  const run = runs.get('pull');
  run.wedged = { since: '2026-11-30T00:00:00Z', detail: 'lftp-r4 22 (D)' };
  const health = runsLib.healthReasons(runs, new Map(), 240);
  assert.equal(health.healthy, false);
  assert.deepEqual(health.reasons, ['pull sync is wedged: lftp-r4 22 (D)']);
});

test('the health classifier clears when the table holds nothing of the runs', () => {
  const runs = runsLib.createRuns();
  runs.get('pull').tag = 'r6';
  const table = new Map([
    [1, proc(1, 'node')],
    [2, proc(2, 'script')],
    [3, proc(3, 'lftp-r6')],
    [4, proc(4, 'ssh-r6')]
  ]);
  assert.deepEqual(runsLib.healthReasons(runs, table, 240), { healthy: true, reasons: [] });
});

// The outcome classifier on recorded lftp output: the shapes the suite has
// captured from real runs. lftp exits 0 when mirror fails on a file, so the
// reports - not the code - decide (A1).
describe('the outcome classifier', () => {
  // A pull whose one unreadable file mirror reported, the rest moving: the
  // shape captured from the real run, chmod and rmdir command failures
  // included, three errors detected in lftp's count.
  const PARTIAL = `Transferring file \`.hidden'
Getting files of directory \`/downloads/A_lftp'
mirror: Access failed: Permission denied (noperm.txt)
chmod: Access failed: ./noperm.txt: No such file or directory
rmdir: Access failed: Failure (/downloads/A_lftp)
Transferring file \`one.bin'
Total: 1 directory, 3 files, 0 symlinks
New: 2 files, 0 symlinks
42060 bytes transferred in 4 seconds (9.7 KiB/s)
3 errors detected
`;

  test('a failed transfer line reports a partial failure with the file count', () => {
    assert.deepEqual(runsLib.classifyLftpReport(PARTIAL),
      { reported: true, category: 'partial', failedFiles: 1 });
  });

  test('an errors-detected count with no failed transfer reports nothing', () => {
    // A run that left an excluded file behind: the rmdir the script ends
    // with fails, lftp counts the error, and everything the run was asked
    // to move still moved.
    const excluded = `Removing source directory \`sub'
rmdir: Access failed: Failure (/downloads/A_lftp)
Total: 1 directory, 3 files, 0 symlinks
New: 3 files, 0 symlinks
42060 bytes transferred
1 error detected
`;
    assert.deepEqual(runsLib.classifyLftpReport(excluded),
      { reported: false, category: 'remote', failedFiles: 0 });
  });

  test('several failed files are all counted', () => {
    const two = PARTIAL.replace('mirror: Access failed: Permission denied (noperm.txt)',
      'mirror: Access failed: Permission denied (a.txt)\rmirror: Access failed: Permission denied (b.txt)')
      .replace('3 errors detected', '4 errors detected');
    assert.deepEqual(runsLib.classifyLftpReport(two),
      { reported: true, category: 'partial', failedFiles: 2 });
  });

  test('a clean run reports nothing', () => {
    const clean = `Transferring file \`one.bin'
Total: 1 directory, 3 files, 0 symlinks
New: 3 files, 0 symlinks
42060 bytes transferred in 4 seconds (9.7 KiB/s)
`;
    assert.deepEqual(runsLib.classifyLftpReport(clean),
      { reported: false, category: null, failedFiles: 0 });
  });

  test('a refused login reports auth', () => {
    assert.deepEqual(runsLib.classifyLftpReport('ssh: Permission denied (publickey,password)\nLogin failed\n'),
      { reported: true, category: 'auth', failedFiles: 0 });
  });

  test('a failed mv alone reports nothing: the stranded-_lftp recovery stays a success', () => {
    // The failed rename of a container-kill recovery, as lftp prints it -
    // mid-line, after the progress output of the command before it - with no
    // errors-detected count behind it: lftp reports the command, not a
    // failed run. The chmod and rmdir around a failed mirror are command
    // errors too, not files that did not transfer.
    const recovery = `mkdir \`/downloads/A' [Connecting...]                    mv: Access failed: Failure (/downloads/A)
chmod: Access failed: ./noperm.txt: No such file or directory
rmdir: Access failed: Failure (/downloads/A_lftp)
mkdir ok, \`/downloads/A' created
New: 3 files, 0 symlinks
`;
    assert.deepEqual(runsLib.classifyLftpReport(recovery),
      { reported: false, category: 'remote', failedFiles: 0 });
    // On a line of its own, a failed transfer command names the file it
    // could not move, which the failed-file count counts; the report still
    // hides no exit 0.
    assert.deepEqual(runsLib.classifyLftpReport('mv: Access failed: Failure (/downloads/A)\n'),
      { reported: false, category: 'remote', failedFiles: 0 });
    assert.equal(runsLib.countFailedFiles('mirror: Access failed: Permission denied (noperm.txt)\n'), 1);
  });

  test('timeouts and refusals categorize as connect, without hiding an exit 0', () => {
    assert.deepEqual(runsLib.classifyLftpReport('ssh: connect to host sftp port 22: Connection refused\n'),
      { reported: false, category: 'connect', failedFiles: 0 });
    assert.deepEqual(runsLib.classifyLftpReport('delaying before reconnect: 9 seconds\nTimeout while connecting\n'),
      { reported: false, category: 'connect', failedFiles: 0 });
  });

  test('a report with nothing recognizable in it says so', () => {
    assert.deepEqual(runsLib.classifyLftpReport(''),
      { reported: false, category: null, failedFiles: 0 });
  });
});

// The admission arithmetic of the queue (2.6): pure functions, fed the runs
// that occupy and the stored limits directly. 0 means no cap; the
// per-connection run limit defaults to 1, the others to none.
describe('the admission arithmetic', () => {
  const admit = (running, limits, candidate) =>
    runsLib.admissionDecision({ running, limits }, candidate);

  test('the per-connection limit holds a second run of the same connection', () => {
    const running = [{ jobId: 'a-pull', connectionId: 'p1', sshReserved: 32 }];
    const candidate = { jobId: 'b-pull', connectionId: 'p1', sshReserved: 32 };
    const held = admit(running, { perConnection: 1, global: 0, sshCap: 0 }, candidate);
    assert.equal(held.admit, false);
    assert.match(held.reason, /per-connection run limit \(1\)/);
    // The same candidate on another connection is not held by it.
    assert.equal(admit(running, { perConnection: 1, global: 0, sshCap: 0 },
      { ...candidate, connectionId: 'p2' }).admit, true);
  });

  test('a per-connection limit of 2 admits the second run and holds the third', () => {
    const limits = { perConnection: 2, global: 0, sshCap: 0 };
    const running = [{ jobId: 'a-pull', connectionId: 'p1', sshReserved: 32 }];
    const candidate = { jobId: 'b-pull', connectionId: 'p1', sshReserved: 32 };
    assert.equal(admit(running, limits, candidate).admit, true);
    const third = admit([...running, candidate], limits,
      { jobId: 'c-pull', connectionId: 'p1', sshReserved: 32 });
    assert.equal(third.admit, false);
    assert.match(third.reason, /per-connection run limit \(2\)/);
  });

  test('the global limit holds across connections', () => {
    const running = [{ jobId: 'a-pull', connectionId: 'p1', sshReserved: 32 }];
    const candidate = { jobId: 'o-pull', connectionId: 'p2', sshReserved: 32 };
    const held = admit(running, { perConnection: 1, global: 1, sshCap: 0 }, candidate);
    assert.equal(held.admit, false);
    assert.match(held.reason, /global run limit \(1\)/);
  });

  test('a limit of 0 means no cap', () => {
    const running = [
      { jobId: 'a', connectionId: 'p1', sshReserved: 32 },
      { jobId: 'b', connectionId: 'p1', sshReserved: 32 },
      { jobId: 'c', connectionId: 'p2', sshReserved: 32 }
    ];
    const candidate = { jobId: 'd', connectionId: 'p1', sshReserved: 32 };
    assert.equal(admit(running, { perConnection: 0, global: 0, sshCap: 0 }, candidate).admit, true);
  });

  test('the ssh cap counts reserved processes and only refuses what would pass it', () => {
    const limits = { perConnection: 0, global: 0, sshCap: 24 };
    // Two runs that each reserve 16 wait when the cap is 24: 16 + 16 = 32.
    const second = admit([{ jobId: 'a', connectionId: 'p1', sshReserved: 16 }], limits,
      { jobId: 'b', connectionId: 'p2', sshReserved: 16 });
    assert.equal(second.admit, false);
    assert.match(second.reason, /ssh process cap \(24\) would be passed \(16 reserved, this run reserves 16\)/);
    // Reaching the cap exactly still starts: 16 + 8 = 24.
    assert.equal(admit([{ jobId: 'a', connectionId: 'p1', sshReserved: 16 }], limits,
      { jobId: 'b', connectionId: 'p2', sshReserved: 8 }).admit, true);
    // 24 + 1 = 25 passes it.
    assert.equal(admit([{ jobId: 'a', connectionId: 'p1', sshReserved: 16 },
      { jobId: 'b', connectionId: 'p2', sshReserved: 8 }], limits,
      { jobId: 'c', connectionId: 'p3', sshReserved: 1 }).admit, false);
    // A cap of 0 does not count at all.
    assert.equal(admit([{ jobId: 'a', connectionId: 'p1', sshReserved: 32 }], { perConnection: 0, global: 0, sshCap: 0 },
      { jobId: 'b', connectionId: 'p2', sshReserved: 32 }).admit, true);
  });

  test('runLimitsFromConfig defaults, reads and repairs the stored limits', () => {
    // Absent keys: per-connection 1 (the plan's default), the others no cap.
    assert.deepEqual(runsLib.runLimitsFromConfig({}),
      { perConnection: 1, global: 0, sshCap: 0 });
    assert.deepEqual(runsLib.runLimitsFromConfig(null),
      { perConnection: 1, global: 0, sshCap: 0 });
    // Set values are read, numbers or strings.
    assert.deepEqual(runsLib.runLimitsFromConfig({ perConnectionRunLimit: 2, globalRunLimit: '3', sshProcessCap: 24 }),
      { perConnection: 2, global: 3, sshCap: 24 });
    // Anything that does not parse as a non-negative integer falls back to
    // the default.
    assert.deepEqual(runsLib.runLimitsFromConfig({ perConnectionRunLimit: 'two', globalRunLimit: -1, sshProcessCap: null }),
      { perConnection: 1, global: 0, sshCap: 0 });
  });
});

// Overlapping paths (2.7, acceptance 5): a run waits when its source or
// target equals, contains or sits inside a running job's, on the same
// connection (remote side) or the same local root (local side, always).
// Pure predicates over job descriptors - the paths are compared textually
// after normalisation, so no container is involved.
describe('overlapping paths', () => {
  // The two jobs start disjoint on the local side, so a test varies one
  // side at a time: the candidate writes /local-pull/C, the running job
  // /local-pull/R, and both read /downloads/A remotely.
  const pull = (over = {}) => ({ jobId: 'cand', connectionId: 'p1', direction: 'pull',
    source: '/downloads/A', target: '/local-pull/C', ...over });
  const runningPull = (over = {}) => ({ jobId: 'run', connectionId: 'p1', direction: 'pull',
    source: '/downloads/A', target: '/local-pull/R', ...over });
  const reason = (candidate, running) => runsLib.overlapBlockReason(candidate, running ? [running] : []);

  test('equal, containing and inside each refuse; disjoint does not', () => {
    assert.match(reason(pull(), runningPull()), /\(equal\)/);
    // The candidate's source contains the running job's.
    assert.match(reason(pull({ source: '/downloads' }), runningPull()), /\(contains\)/);
    // The candidate's source sits inside the running job's.
    assert.match(reason(pull({ source: '/downloads/A/sub' }), runningPull()), /\(inside\)/);
    // A longer name that shares a prefix is neither.
    assert.equal(reason(pull({ source: '/downloads/AB' }), runningPull()), null);
    assert.equal(reason(pull({ source: '/downloads/B' }), runningPull()), null);
    assert.equal(reason(pull(), null), null);
  });

  test('trailing slashes and duplicate slashes change nothing', () => {
    assert.match(reason(pull({ source: '/downloads/A/' }), runningPull({ source: '//downloads//A//' })), /\(equal\)/);
  });

  test('dot-dot is resolved before the comparison', () => {
    // /downloads/B/../A is /downloads/A once resolved.
    assert.match(reason(pull({ source: '/downloads/B/../A' }), runningPull()), /\(equal\)/);
    // A path that climbs out and back somewhere disjoint stays disjoint.
    assert.equal(reason(pull({ source: '/downloads/A/../B' }), runningPull()), null);
    // /downloads/A/sub/../.. is /downloads again: contains.
    assert.match(reason(pull({ source: '/downloads/A/sub/../..' }), runningPull()), /\(contains\)/);
  });

  test('segment boundaries are respected: /a is not inside /ab', () => {
    assert.equal(reason(pull({ source: '/downloads/AB' }), runningPull()), null);
    assert.equal(runsLib.pathRelation('/a/bc', '/a/b'), null);
    assert.equal(runsLib.pathRelation('/a/b', '/a'), 'inside');
    assert.equal(runsLib.pathRelation('/', '/a'), 'contains');
  });

  test('the _lftp sibling counts as part of the running job, and of the candidate', () => {
    // A run pulling the sibling the running job's rename lives in.
    assert.match(reason(pull({ source: '/downloads/A_lftp' }), runningPull()), /\(equal\)/);
    // A run whose own _lftp sibling would land on the running job's folder.
    assert.match(reason(pull({ source: '/downloads' }), runningPull({ source: '/downloads/A_lftp' })), /\(contains\)/);
    // A sibling of a disjoint folder is disjoint.
    assert.equal(reason(pull({ source: '/downloads/B_lftp' }), runningPull()), null);
  });

  test('the remote side compares only on the same connection; the local side always', () => {
    // Same remote path, different connections: two folders, no refusal.
    assert.equal(reason(pull({ connectionId: 'p2' }), runningPull()), null);
    // Overlapping local folders refuse across connections all the same.
    assert.match(
      reason(pull({ connectionId: 'p2', source: '/downloads/B', target: '/local-pull/R/sub' }), runningPull()),
      /\(inside\)/);
  });

  test('a pull and a push are compared on the sides their directions put them', () => {
    // A push into the folder a running pull is draining, same connection.
    const runningPushOf = (over = {}) => ({ jobId: 'push-run', connectionId: 'p1', direction: 'push',
      source: '/local-push/up', target: '/downloads/inbox', ...over });
    assert.match(reason(pull(), runningPushOf({ target: '/downloads/A' })), /\(equal\)/);
    // The push's local source against the pull's local target.
    assert.match(reason(pull(), runningPushOf({ source: '/local-pull/C/up' })), /\(contains\)/);
    // A push reading a folder inside the running pull's local target, on
    // another connection: the local side still refuses it.
    assert.match(reason(pull(), runningPushOf({ connectionId: 'p2', source: '/local-pull/C/up' })), /\(contains\)/);
  });

  test('an empty or missing path compares as nothing', () => {
    assert.equal(reason(pull({ source: '', target: '' }), runningPull()), null);
    assert.equal(reason(pull({ source: undefined, target: undefined }), runningPull()), null);
  });

  test('normalizeSyncPath strips, collapses and resolves', () => {
    assert.equal(runsLib.normalizeSyncPath('/a/b/'), '/a/b');
    assert.equal(runsLib.normalizeSyncPath('//a//b'), '/a/b');
    assert.equal(runsLib.normalizeSyncPath('/a/./b'), '/a/b');
    assert.equal(runsLib.normalizeSyncPath('/a/b/..'), '/a');
    assert.equal(runsLib.normalizeSyncPath('/../../a'), '/a');
    assert.equal(runsLib.normalizeSyncPath('/'), '/');
    assert.equal(runsLib.normalizeSyncPath('relative/dir'), 'relative/dir');
    assert.equal(runsLib.normalizeSyncPath('../up'), '../up');
    assert.equal(runsLib.normalizeSyncPath(''), null);
    assert.equal(runsLib.normalizeSyncPath(null), null);
  });
});

// The wedge scope (2.9, finding A9): a wedge halts the automatic triggers of
// the jobs that share the wedged run's connection or its local filesystem,
// and nothing else. wedgeScopeHoldsJob is pure over precomputed standings
// ({ connectionId, mount }); which filesystem a folder is on is decided
// from the job's config through /proc/mounts in the runner, never from the
// process (A38).
describe('the wedge scope', () => {
  const holds = (scope, job) => runsLib.wedgeScopeHoldsJob(scope, job);

  test('a job on the same connection is held, whatever its folders', () => {
    const scope = { connectionId: 'p1', mount: '/local-pull' };
    assert.equal(holds(scope, { connectionId: 'p1', mount: '/local-push' }), true);
    assert.equal(holds(scope, { connectionId: 'p1', mount: null }), true);
  });

  test('a job on the same filesystem is held across connections', () => {
    // The acceptance case: the wedged pull is on connection p1 under
    // /local-pull/A, and a pull of /local-pull/B on connection p2 stands on
    // the same mount.
    const scope = { connectionId: 'p1', mount: '/local-pull' };
    assert.equal(holds(scope, { connectionId: 'p2', mount: '/local-pull' }), true);
  });

  test('a job that shares neither is not held', () => {
    // A push whose local folder is a volume of its own, on its own
    // connection: the wedge does not reach it.
    const scope = { connectionId: 'p1', mount: '/local-pull' };
    assert.equal(holds(scope, { connectionId: 'p3', mount: '/local-push' }), false);
  });

  test('a missing mount or connection on either side can only narrow the scope', () => {
    const full = { connectionId: 'p1', mount: '/local-pull' };
    assert.equal(holds(full, { connectionId: 'p2', mount: null }), false);
    assert.equal(holds({ connectionId: 'p1', mount: null }, { connectionId: 'p2', mount: '/local-pull' }), false);
    assert.equal(holds({ connectionId: null, mount: '/local-pull' }, { connectionId: null, mount: '/local-pull' }), true);
    assert.equal(holds(null, full), false);
    assert.equal(holds(full, null), false);
  });

  test("localFolderOf reads the folder the job's direction says, and skips what is not there", () => {
    // The run config is job-shaped (2.11): direction, source and target say
    // which side is local.
    const pull = { direction: 'pull', source: '/downloads/A', target: '/local-pull/A' };
    const push = { direction: 'push', source: '/local-push/up', target: '/downloads/inbox' };
    assert.equal(runsLib.localFolderOf(pull), '/local-pull/A');
    assert.equal(runsLib.localFolderOf(push), '/local-push/up');
    assert.equal(runsLib.localFolderOf(null), null);
    assert.equal(runsLib.localFolderOf({ direction: 'pull', source: '/r', target: '  ' }), null);
  });
});

// The connection cooldown's arithmetic (2.8, finding A8): per connection,
// category-gated where it starts (that gating lives in the runner), bounded
// in retries, with the pre-check's own retry counted among the attempts.
// Pure functions over a state and a clock.
describe('the connection cooldown', () => {
  const MIN = 60 * 1000;

  test('a failure sets the deadline and counts its attempts, the pre-check\'s retry included', () => {
    let state = { failures: 0, cooldownUntil: 0 };
    // A pre-check that tried, retried once and failed: two attempts.
    state = runsLib.cooldownAfterFailure(state, 2, 0);
    assert.equal(state.failures, 2);
    assert.equal(state.cooldownUntil, runsLib.CONNECTION_COOLDOWN_MS);
    assert.match(runsLib.cooldownHoldReason(state, MIN),
      new RegExp(`still within post-failure connection cooldown \\(${Math.ceil((runsLib.CONNECTION_COOLDOWN_MS - MIN) / MIN)} min left\\)`));
  });

  test('a failure during a cooldown pushes the deadline out from now', () => {
    let state = { failures: 1, cooldownUntil: 30 * MIN };
    state = runsLib.cooldownAfterFailure(state, 1, 20 * MIN);
    assert.equal(state.failures, 2);
    assert.equal(state.cooldownUntil, 20 * MIN + runsLib.CONNECTION_COOLDOWN_MS);
  });

  test('the attempt bound gives automatic triggers up; only a success clears it', () => {
    // The deadline has passed but the bound is spent.
    const spent = { failures: runsLib.CONNECTION_ATTEMPT_BOUND, cooldownUntil: 0 };
    assert.match(runsLib.cooldownHoldReason(spent, 60 * MIN),
      /giving up after 3 failed connection attempts without a success; start the job manually to try again/);
    const cleared = runsLib.cooldownAfterSuccess(spent);
    assert.deepEqual(cleared, { failures: 0, cooldownUntil: 0 });
    assert.equal(runsLib.cooldownHoldReason(cleared, 0), null);
  });

  test('a state below the bound with no deadline holds nothing back', () => {
    assert.equal(runsLib.cooldownHoldReason({ failures: 1, cooldownUntil: 0 }, 0), null);
    // A deadline that has passed leaves nothing either.
    assert.equal(runsLib.cooldownHoldReason({ failures: 1, cooldownUntil: MIN }, 2 * MIN), null);
  });
});

// The durable in-flight registry (2.4): what a restart learns from it is the
// one thing the runs map cannot survive to tell - which jobs had a run going
// when the process died.
describe('the in-flight run store', () => {
  const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-inflight-'));

  test('a run that started and ended leaves no entry; one that only started does', () => {
    const d = dir();
    try {
      const store = runsLib.createInFlightStore({ file: path.join(d, 'runs-in-flight.json') });
      const run = { jobId: 'p1-pull', direction: 'pull', tag: 'r3', startTime: new Date('2026-11-30T10:00:00Z') };
      store.started(run);
      assert.deepEqual(store.takeAll(), [{ jobId: 'p1-pull', direction: 'pull', tag: 'r3', startedAt: '2026-11-30T10:00:00.000Z' }]);

      // The entry was taken: a second read of the same file finds nothing.
      assert.deepEqual(runsLib.createInFlightStore({ file: path.join(d, 'runs-in-flight.json') }).takeAll(), []);

      store.started(run);
      store.ended(run);
      assert.deepEqual(store.takeAll(), []);
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  test('a missing or unreadable file means no run was in flight', () => {
    const d = dir();
    try {
      assert.deepEqual(runsLib.createInFlightStore({ file: path.join(d, 'absent.json') }).takeAll(), []);
      fs.writeFileSync(path.join(d, 'broken.json'), '{"p1-pull": {"jobId"');
      assert.deepEqual(runsLib.createInFlightStore({ file: path.join(d, 'broken.json') }).takeAll(), []);
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  test('one entry per job: a second run of the same job replaces, not accumulates', () => {
    const d = dir();
    try {
      const store = runsLib.createInFlightStore({ file: path.join(d, 'runs-in-flight.json') });
      store.started({ jobId: 'a-pull', direction: 'pull', tag: 'r1', startTime: new Date() });
      store.started({ jobId: 'a-pull', direction: 'pull', tag: 'r2', startTime: new Date() });
      store.started({ jobId: 'b-pull', direction: 'pull', tag: 'r3', startTime: new Date() });
      const taken = store.takeAll();
      assert.equal(taken.length, 2);
      assert.deepEqual(taken.map((e) => e.tag).sort(), ['r2', 'r3']);
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });
});
