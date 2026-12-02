'use strict';
// Integration tests for SyncHarbor. `pnpm test` (or `npm test`) runs
// this file; it needs docker and nothing else, because lftp, /proc and the
// `script` pty wrapper are Linux-only and the app under test is the real
// image built from the repo's Dockerfile.
//
//   pnpm test                      run everything
//   LSM_TEST_ONLY=pull pnpm test   run the tests whose name contains "pull"
//   LSM_TEST_FAST=1 pnpm test      leave out the slow tests (see lib/runner.js)
//   LSM_TEST_JOBS=4 pnpm test      suites run four at a time (1: one at a time)
//   LSM_TEST_UPDATE_SNAPSHOTS=1    rewrite test/integration/snapshots
//   LSM_TEST_KEEP=1                leave containers up after the run
//
// Exit code is 0 only when no test failed; a skipped test says why.
//
// Parallel runs. Almost all of a run is spent waiting on real things (cron
// ticks, throttled transfers, an NFS server coming back), not on the CPU, so
// the suites run side by side. The top-level runner sweeps the docker host
// and builds the images once, then starts one worker process per `describe`
// suite, at most LSM_TEST_JOBS at a time, longest first. Each worker is a
// whole run of its own: its own run id, network, SFTP server, NFS server and
// mounts, all removed by its own sweep, so workers cannot see each other.
// Tests inside a suite keep their order and run in one worker. A suite's
// output is printed in one piece when it finishes.
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { docker } = require('./lib/docker');
const harness = require('./lib/harness');
const { test, registry } = require('./lib/runner');

const CASES = path.join(__dirname, 'cases');
// How long each suite took last time, so the longest start first. Local to the
// checkout and ignored by git; without it a guess from the slow marks is used.
const TIMINGS = path.join(__dirname, '.timings.json');
const {
  LSM_TEST_ONLY, LSM_TEST_FAST, LSM_TEST_UPDATE_SNAPSHOTS, LSM_TEST_KEEP,
  LSM_TEST_JOBS, LSM_TEST_WORKER_SUITE
} = process.env;
// A worker gets its suite's name as JSON: the baseline test's suite is the
// empty string, and Windows drops an environment variable whose value is empty.
const isWorker = LSM_TEST_WORKER_SUITE !== undefined;
const workerSuite = isWorker ? JSON.parse(LSM_TEST_WORKER_SUITE) : null;

// ---------------------------------------------------------------- baseline tests

// The one test that existed before this harness. It string-slices server.js and
// has to be run as root inside the image, so it runs here unchanged, piped
// in over stdin instead of through a bind mount.
test('test/fix-permissions.js passes inside the image', async () => {
  const script = fs.readFileSync(path.join(harness.ROOT, 'test', 'fix-permissions.js'));
  const r = await docker(['run', '--rm', '-i', '--entrypoint', 'node', harness.IMAGES.app, '-'], { input: script });
  assert.equal(r.code, 0, `fix-permissions.js exited ${r.code}\n${r.stdout}${r.stderr}`);
  assert.equal((r.stdout.match(/^ok /gm) || []).length, 20, 'expected 20 ok lines from fix-permissions.js');
  assert.doesNotMatch(r.stdout, /^FAIL/m);
});

// ------------------------------------------------------------------- case files

// Every cases/*.test.js registers its tests as it loads. A tree with only
// the harness has no such directory and runs the baseline test alone.
const caseFiles = fs.existsSync(CASES) ? fs.readdirSync(CASES).filter((f) => f.endsWith('.test.js')).sort() : [];
for (const file of caseFiles) {
  require(path.join(CASES, file));
}

// ------------------------------------------------------------------------ runner

// Runs the given tests one after another in this process and returns the
// counts. `startOpts` goes to harness.start.
async function runTests(selected, startOpts) {
  await harness.start(startOpts);

  let failed = 0;
  let skipped = 0;
  let lastSuite = null;
  for (const t of selected) {
    if (t.suite !== lastSuite) {
      lastSuite = t.suite;
      if (lastSuite) console.log(`\n# ${lastSuite}`);
    }
    const ctx = {
      skipped: null,
      notes: [],
      skip(reason) { this.skipped = reason; },
      // Reports an observation worth reading even when the test passes.
      note(text) { this.notes.push(text); }
    };
    const started = Date.now();
    const appsFrom = harness.apps.length;
    let outcome = 'ok';
    let detail = '';
    try {
      await t.fn(harness, ctx, assert);
      detail = ctx.skipped ? ctx.skipped : ctx.notes.join('\n');
      if (ctx.skipped) outcome = 'skip';
    } catch (err) {
      outcome = 'not ok';
      detail = `${err.message}\n${err.stack ? err.stack.split('\n').slice(1, 3).join('\n') : ''}`;
    }
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    console.log(`${outcome.padEnd(6)} ${t.name} (${secs}s)`);
    if (detail) console.log(detail.split('\n').map((l) => `       ${l}`).join('\n'));
    // The test's containers and volumes go now, not at the suite's final
    // sweep: every app is a running Node process, and a run that keeps them
    // all (one to three per test) fills the docker VM's memory until
    // everything crawls. Removals are best-effort; the start and stop sweeps
    // still catch anything that fails here. LSM_TEST_KEEP leaves everything
    // up, for looking around after a failure.
    if (!LSM_TEST_KEEP) {
      const mine = harness.apps.splice(appsFrom);
      await Promise.allSettled(mine.flatMap((a) =>
        [a.remove(), ...a.volumes.map((v) => docker(['volume', 'rm', '-f', v]))]));
    }
    if (outcome === 'not ok') failed++;
    if (outcome === 'skip') skipped++;
  }

  if (!LSM_TEST_KEEP) await harness.stop();
  return { passed: selected.length - failed - skipped, failed, skipped };
}

const summary = ({ passed, failed, skipped }) => `# ${passed} passed, ${failed} failed, ${skipped} skipped`;

// The suites of the selected tests, in registration order, each with its tests.
function suitesOf(selected) {
  const bySuite = new Map();
  for (const t of selected) {
    if (!bySuite.has(t.suite)) bySuite.set(t.suite, []);
    bySuite.get(t.suite).push(t);
  }
  return [...bySuite].map(([name, tests]) => ({ name, tests }));
}

function readTimings() {
  try { return JSON.parse(fs.readFileSync(TIMINGS, 'utf8')); } catch (e) { return {}; }
}

// One worker per suite. Resolves with the suite's counts, parsed from the
// worker's closing summary line; a worker that dies without one counts as one
// failure, so a crash can never read as a pass.
function runWorker(suite, children) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [__filename], {
      env: { ...process.env, LSM_TEST_WORKER_SUITE: JSON.stringify(suite.name) },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    children.add(child);
    const out = [];
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => out.push(d));
    child.on('close', (code) => {
      children.delete(child);
      const text = Buffer.concat(out).toString('utf8');
      const m = text.match(/^# (\d+) passed, (\d+) failed, (\d+) skipped$/m);
      const counts = m
        ? { passed: +m[1], failed: +m[2], skipped: +m[3] }
        : { passed: 0, failed: 1, skipped: 0 };
      if (!m) counts.crash = `worker exited ${code} without a summary`;
      resolve({ suite, text, counts, secs: (Date.now() - started) / 1000 });
    });
  });
}

async function runParallel(selected, jobs) {
  const children = new Set();
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.removeAllListeners(signal);
    process.on(signal, async () => {
      console.log(`\n# ${signal}: stopping workers and removing containers`);
      for (const c of children) c.kill();
      await harness.sweep({ all: true }).catch(() => {});
      process.exit(130);
    });
  }

  await docker(['info', '--format', '{{.ServerVersion}}']);
  await harness.sweep({ all: true });
  await harness.buildImages();

  const timings = readTimings();
  const guess = (s) => s.tests.reduce((sum, t) => sum + (t.slow ? 120 : 10), 0);
  const queue = suitesOf(selected)
    .map((s) => ({ ...s, weight: timings[s.name] ?? guess(s), nfs: s.tests.some((t) => t.nfs) }))
    .sort((a, b) => b.weight - a.weight);
  console.log(`# ${queue.length} suites, ${jobs} at a time`);

  // At most one suite with NFS tests runs at a time (see lib/runner.js). A
  // lane that finds only NFS suites left while one is running waits for it
  // to finish, then takes the next.
  let nfsFree = null;   // a promise while an NFS suite runs, resolved when it ends
  let releaseNfs = () => {};
  const next = () => {
    const i = queue.findIndex((s) => !(s.nfs && nfsFree));
    return i === -1 ? null : queue.splice(i, 1)[0];
  };

  const totals = { passed: 0, failed: 0, skipped: 0 };
  const lane = async () => {
    while (queue.length) {
      const s = next();
      if (!s) { await nfsFree; continue; }
      if (s.nfs) nfsFree = new Promise((resolve) => { releaseNfs = resolve; });
      const r = await runWorker(s, children);
      if (s.nfs) { nfsFree = null; releaseNfs(); }
      // The worker's own header and summary lines are dropped: the suite
      // heading below replaces the first, the run's total the second.
      const body = r.text.split('\n')
        .filter((l) => !/^# (syncharbor integration tests|\d+ passed, )/.test(l) && l !== `# ${s.name}`)
        .join('\n').trim();
      console.log(`\n# ${s.name || '(baseline)'} [${r.secs.toFixed(0)}s]\n${body}`);
      if (r.counts.crash) console.log(`not ok ${s.name}: ${r.counts.crash}`);
      timings[s.name] = Math.round(r.secs);
      for (const k of Object.keys(totals)) totals[k] += r.counts[k];
    }
  };
  await Promise.all(Array.from({ length: jobs }, lane));

  try { fs.writeFileSync(TIMINGS, `${JSON.stringify(timings, null, 2)}\n`); } catch (e) { /* best effort */ }
  return totals;
}

// Half the docker host's CPUs, between 1 and 6: the tests mostly wait, but
// every worker runs an SFTP server, sometimes an NFS server, and one to three
// app containers, and timing-sensitive tests (throttles, watchdogs) get
// flaky on an overloaded host.
async function defaultJobs() {
  const r = await docker(['info', '--format', '{{.NCPU}}']).catch(() => null);
  const ncpu = r && r.code === 0 ? parseInt(r.stdout, 10) : 2;
  return Math.max(1, Math.min(6, Math.floor((ncpu || 2) / 2)));
}

async function main() {
  const selected = registry.filter((t) =>
    (!LSM_TEST_ONLY || t.name.includes(LSM_TEST_ONLY)) && !(LSM_TEST_FAST && t.slow) &&
    (!isWorker || t.suite === workerSuite));

  if (isWorker) {
    // The parent swept the host and built the images; this worker only owns
    // its own run id's containers.
    console.log(`# syncharbor integration tests: ${selected.length} (worker ${harness.RUN_ID})`);
    const counts = await runTests(selected, { build: false, sweepAll: false });
    console.log(`\n${summary(counts)}`);
    process.exitCode = counts.failed ? 1 : 0;
    return;
  }

  const started = Date.now();
  const jobs = LSM_TEST_JOBS ? Math.max(1, parseInt(LSM_TEST_JOBS, 10) || 1) : await defaultJobs();
  const suiteCount = new Set(selected.map((t) => t.suite)).size;
  console.log(`# syncharbor integration tests: ${selected.length} of ${registry.length} (run ${harness.RUN_ID})`);
  const counts = jobs > 1 && suiteCount > 1
    ? await runParallel(selected, Math.min(jobs, suiteCount))
    : await runTests(selected);
  console.log(`\n${summary(counts)} in ${((Date.now() - started) / 1000).toFixed(0)}s`);
  process.exitCode = counts.failed ? 1 : 0;
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    console.log(`\n# ${signal}: removing containers`);
    await harness.stop().catch(() => {});
    process.exit(130);
  });
}

main().catch(async (err) => {
  console.error(`# harness failed: ${err.stack || err.message}`);
  await harness.stop().catch(() => {});
  process.exitCode = 1;
});
