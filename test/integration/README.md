# Integration tests

`pnpm test` (or `npm test`, or `node test/integration/run.js`) builds the app
image from the repository's `Dockerfile` and drives the real container: every
sync, the scheduler, the run guard, sign-in, the file explorer and the
permissions step run against a real SFTP server and a real root-squashed NFS
export. lftp, `/proc` and the `script` pty wrapper are Linux-only, so nothing
in here runs on a developer machine outside docker.

The suite has no npm dependencies: Node's built-in modules and the `docker`
CLI are all it uses.

## What it needs

- Docker, reachable by the current user. On Windows that means Docker
  Desktop with Linux containers.
- A privileged docker for the NFS tests. The NFS server is a kernel thread, so
  the server container needs `--privileged` and the host's `/lib/modules`, and
  the client mount is made in the docker host's own mount namespace, which is
  where a real NAS share is mounted before it is bind-mounted into the app
  container. Where the host cannot provide that, those tests are skipped and
  the report says why.

Nothing is bind-mounted from the checkout. Files move through `docker exec -i`,
so ownership and modes inside the containers are real, and the suite behaves
the same on Windows, macOS and Linux.

## Running it

```
pnpm test                      everything
LSM_TEST_ONLY=pull pnpm test   tests whose name contains "pull"
LSM_TEST_FAST=1 pnpm test      without the tests marked slow
LSM_TEST_JOBS=1 pnpm test      one suite at a time (default: half the docker
                               host's CPUs, at most 6)
LSM_TEST_UPDATE_SNAPSHOTS=1    rewrite snapshots/ (see below)
LSM_TEST_KEEP=1                leave the containers up, for looking around
```

A full run is about 14 minutes of test time, almost all of it spent waiting
on real things: cron ticks, throttled transfers, an NFS server coming back.
So the suites run side by side. The runner sweeps the docker host and builds
the images once, then starts one worker process per `describe` suite, at
most `LSM_TEST_JOBS` at a time, longest first (it remembers each suite's
time in `.timings.json`, which git ignores). Each worker is a run of its
own: its own run id, network, SFTP server, NFS server and mounts. The tests
of one suite keep their order in one worker, and a suite's output is
printed in one piece when it finishes.

The suites with NFS tests never run at the same time. Every worker's NFS
server runs in the docker host's one kernel, and on a Linux host a second
server does not come up while another one is serving. The runner finds those
tests by their use of `h.nfs` (or `nfsOrSkip`); `{ nfs: true }` as a test's
options says so explicitly. The three NFS suites, about five minutes
together, are therefore the length of a full run, while every other suite
runs beside them.

A test's app containers and volumes are removed when the test ends
(`LSM_TEST_KEEP=1` keeps them, for looking around after a failure) instead
of holding every one of them until the run's final sweep: a run's worth of
running Node processes fills the docker VM's memory, and container starts
and execs crawl as the run progresses.

Everything a run creates carries the label `lsm-test=<run id>` and mount
points under `/mnt/lsm-t-<run id>-`, and a worker's sweeps remove only its
own. The top-level runner, before any worker starts, removes every run's
leftovers, so two separate `pnpm test` runs on one docker host still get in
each other's way.

## Layout

- `run.js` loads every `cases/*.test.js`, hands the suites to parallel
  workers (or runs them itself with `LSM_TEST_JOBS=1`) and prints one
  TAP-style line per test. A skipped test prints its reason; a passed test
  may print observations worth reading.
- `lib/harness.js` owns the fixtures: the network, the SFTP server, the NFS
  export, app containers and the HTTP helpers the tests use.
- `lib/fixtures.js` holds what several case files share (the remote seed, a
  throttle that is always active).
- `sftp/`, `nfs/` are the two server images.
- `snapshots/` are the lftp scripts the app generates today, one file per
  direction and option set, with the password masked. The app only reveals a
  script at log level 3, in a `[DEBUG] Executing LFTP script` block, and that
  block is what is compared. Rewriting a snapshot is a behaviour change and
  should say so in its commit.

## What the suite is for

Most of the tests are *characterization* tests: they pin down what the app
does today, including the things `docs/AUDIT.md` lists as defects, so that a
refactor can prove it changed nothing and a fix can show exactly what it
changed. A test name that describes a bug is deliberate; when the bug is
fixed, the test is rewritten to assert the new behaviour in the same commit.

## Limits

- The NFS mount is version 3, without file locking. A version 4 mount inside
  the Docker Desktop VM stalls for about 100 seconds on its first write,
  because the kernel's id-mapping upcall has no `nfsidmap` to answer it
  there, and a version 3 mount with locking refuses to mount on a freshly
  started VM, which has no `rpc.statd`. lftp takes no NFS locks, so nothing
  is lost. So the suite does not exercise NFSv4 ID mapping; that has to be
  checked on a real host.
- The SFTP server is OpenSSH with password login and no chroot. Host keys are
  regenerated for every run, so the first-connection path is exercised each
  time.
