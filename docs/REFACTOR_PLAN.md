# Refactor plan

The phases and rules are the owner's, from `docs/REFACTOR_BRIEF.md`. This
turns them into commits. Findings are numbered as in [AUDIT.md](AUDIT.md);
decisions as in [DECISIONS.md](DECISIONS.md).

**How to read a commit.** *Change* is what lands. *Risk* is what could go
wrong and what bounds it. *Acceptance* is the test that has to pass before it
is committed. "Flip" means a characterization test that asserts today's
defect is rewritten, in the same commit, to assert the fixed behaviour.

**Standing rules.** One `pnpm test` per commit and it passes. No unrelated
changes, no cosmetic rewrites. Every new dependency comes with a written
reason; none is planned. Working features stay unless the owner agrees to
remove one. Nothing is tested against real NAS data or real credentials. At
the end of each phase: a report of regressions, unfinished work and tradeoffs.

**What exists after Phase 0.** `pnpm test` runs 49 tests against the real
image with an SFTP server and a root-squashed NFS export (`test/integration/`).
Six of them compare the lftp scripts the app generates with
`test/integration/snapshots/`, byte for byte. That is the safety net every
commit below relies on.

## Phase 0: audit and test harness — done, reviewed

On branch `phase0-audit-harness`, one commit per step:

1. The brief, as `docs/REFACTOR_BRIEF.md`.
2. The integration harness: docker fixtures (SFTP server, root-squashed NFS
   export), the runner, `.gitattributes` keeping the fixtures' line endings
   LF, and the baseline `test/fix-permissions.js` wired in unchanged.
3. The sync characterization tests and the six script snapshots.
4. The tests for failures, the scheduler and the run guard.
5. The tests for sign-in, the WebSocket, the explorer, configuration and
   lftp quoting.
6. The tests for the local disk: the root-squashed export, an unmounted
   share, a share mounted late, and a hung mount.
7. The CI job, the pointers in README and CONTRIBUTING, and the changelog
   line.
8. `docs/DECISIONS.md`.
9. `docs/AUDIT.md`.
10. `docs/REFACTOR_PLAN.md` (this file).
11. The review: the decisions recorded in `docs/DECISIONS.md` and here, and
    one finding that came with them, A38, with its test.

No line of `server.js`, `public/` or the `Dockerfile` changes. The owner
reviewed it on 2026-11-30; the last section records what was decided.

## Step 0.5: two fixes on the current code — approved, before Phase 1

Phase 1 has to be behaviour-neutral, and two of the defects are poor things
to carry through it: one is an unauthenticated crash (A17), the other turns
the README's own advice, "start with a dry run", into stranded files on the
remote (A3, A5). Both are small and test-flipped on today's code. The step is
outside the brief's phase list; the owner approved it at the Phase 0 review.

### 0.5.1 A malformed cookie can no longer kill the app (A17)

- **Change.** `parseCookie()` (`server.js:1871`) catches a failed decode and
  treats that cookie as absent.
- **Risk.** Low. A session cookie that fails to decode is already unusable.
- **Acceptance.** Flip `a WebSocket handshake with a malformed session cookie
  kills the app`: the handshake is refused with `401`, the app stays up, the
  log shows no stack. The HTTP control (`500`) becomes `401`.

### 0.5.2 A dry run renames nothing and fixes no ownership (A3, A5)

- **Change.** With `syncDryRun` on, the pull script mirrors `<dir>` itself
  and leaves out `mkdir -f`, `mv` and the second `mkdir -f`
  (`server.js:3360-3362`); neither direction runs `fixOwnershipAndPermissions`
  (`2948`, `3568`). Independently of dry run, the cleanup also returns
  dotfiles (`4715`), so one leftover `.something` no longer keeps `_lftp`
  alive. The mechanism for that last part is chosen with a harness test first
  (`.*` as a second `mmv` pattern, or `cls -1` plus one `mv` per entry).
- **Risk.** Low to medium. The dry-run mirror output is the same listing it
  gives today. The cleanup change touches every pull's last step; the
  snapshot changes with it.
- **Acceptance.** Flip `pull / dry run: …`: the remote folder is exactly as
  it was afterwards, dotfiles included, and the local file keeps its owner
  and mode. Flip `pull / with an excluded dotfile in the source …`: the
  second run pulls the new files. Snapshots updated for the dry-run script.
  README's description of dry run becomes true as written.

### 0.5.3 A run that failed on some files is not a success (A1) — not adopted

Left to Phase 2's outcome model (2.3), as recommended at the review. The
stopgap is recorded here in case the owner wants it after all:

- **Change.** The outcome reads lftp's own report: a line matching
  `N errors detected` or `Access failed` makes the run a failure even when
  the exit code is 0.
- **Risk.** Medium, in what it means for users: runs that used to end green
  and send `syncSuccess` now end red and send `syncFailure`, which is the
  point but will be noticed.
- **Acceptance.** Flip `a pull that cannot read one file reports success`.

## Phase 1: one runner, keyed by ID

Goal: the same behaviour from one code path. Exit check: every
characterization test passes unchanged and the six snapshots are identical,
except where a commit below says its snapshots change, by named lines.

### 1.1 Strict mode, and `summaryText` declared (A33)

- **Change.** `'use strict'` at the top of `server.js`; the two assignments
  at `2900`/`2916` and `3527`/`3554` write a declared local.
- **Risk.** Low. Strict mode can expose another sloppy-mode habit; the suite
  covers every path that runs in practice.
- **Acceptance.** `pnpm test` green with no test changed. The suite is the
  test: a `ReferenceError` fails every pull and push.

### 1.2 Script builders become pure functions

- **Change.** New `lib/lftp-script.js` (CommonJS, no dependencies) with
  `syncScript()`, `preCheckScript()`, `cleanupScript()` and
  `explorerScript()`, and the helpers they need moved verbatim:
  `escapeLftpArg`, `sanitizeLftpHost`, the mirror flags, the throttle
  arithmetic, `isThrottleActive`. Every input is a parameter: host, port,
  login, password, key path, known-hosts path, the tagged binary names, the
  tuning numbers, the flags and filters, source and target. Nothing inside
  reads the config, the environment or the clock. The two runners, the
  pre-check, the cleanup and the explorer call them. To keep the snapshots
  identical, the direction differences of A32 are passed in from a table next
  to the runner; 1.4 removes that table.
- **Risk.** Medium. A transcription slip in a template changes what lftp
  runs. Bounded by the byte-for-byte snapshots for the six sync variants. The
  pre-check and cleanup scripts have no baseline, because the app never logs
  them: they are checked against `server.js` at `52dc4db` (`3188-3199`,
  `4697-4718`) by eye in this commit and snapshotted from then on.
- **Acceptance.** New `test/unit/lftp-script.test.js`, run with
  `node --test` and added to `pnpm test`: the builders' output equals the six
  snapshot files exactly, plus cases for the helpers (the three
  `lftp quoting` unit tests move here). Integration snapshots unchanged.

### 1.3 State keyed by run ID, in three steps

- **Change.**
  - **1.3a** A `runs` map (in `lib/runs.js`) replaces `pushState`, `pullState`
    and `runGuard`; `explorerJobs` is one map keyed by job ID with a
    direction field; `pendingRun` and `lastSyncSpawnAt` become fields of a
    run record. Exactly two sync records exist, one per direction. The API and
    WebSocket shapes do not change: the `push` and `pull` objects are built
    from the two records.
  - **1.3b** `runPushSync`, `runPullSync` and `startMainPullSync` become one
    `runSync(direction)`, with the output attachment, the outcome, the
    history entry and the permissions step each written once. The nine
    hand-built status broadcasts inside them collapse into the one
    `broadcastSyncStatus()` that already exists (`server.js:679`). Six more
    stand in the endpoints and the WebSocket's `init` message (`5112`,
    `5698`, `5729`, `5767`, `5798`, `6072`); they can use it too, as long as
    what goes over the wire does not change.
  - **1.3c** The old names are deleted.
- **Risk.** High. It touches every state transition. Bounded by doing it in
  three commits, each green on its own, and by the tests for stop, pause,
  resume, kill, the refusal window and the wedge, which exercise the paths
  that are easiest to get subtly wrong.
- **Acceptance.** Every fast test unchanged. One intended difference,
  asserted by flipping `after a skipped pull, /api/status and the WebSocket
  disagree about startTime` (A16): with one place that writes the status, the
  two agree.

### 1.4 One set of connection options for both directions (A32) — behaviour change, approved at the review

- **Change.** The table from 1.2 goes. The pull script gets the push script's
  `net:timeout 30`, `net:max-retries 3`, `net:reconnect-interval-base 10` and
  `net:reconnect-interval-max 10`, and its key variant gets the push's
  `ConnectTimeout=30`, `ServerAliveInterval=15`, `ServerAliveCountMax=3`.
- **Risk.** Medium. A pull that today retries without limit until the
  watchdog stops it after hours will give up after three retries. That is the
  intended change, and it is what a push already does.
- **Acceptance.** The three pull snapshots change by exactly those lines and
  the test prints the diff; the push snapshots do not change.

### 1.5 ssh processes are tagged for password logins too (A10) — behaviour change

- **Change.** `sftp:connect-program` is always set, to the tagged ssh with
  `-a -x`; the key options follow only when a key exists. lftp then appends
  `-s -l <login> -p <port> <host> sftp` as it does for its default program.
- **Risk.** Low to medium. It relies on lftp's command line for the default
  program, which `lftp -d` shows verbatim. Bounded by the four no-key
  snapshots and by every password-login test in the suite.
- **Acceptance.** The four no-key snapshots gain that one line. Flip the
  process-name assertion in `killing the container mid-pull …`: the ssh
  children are named `ssh-<tag>`. A unit test feeds the health classifier a
  process table with an orphaned tagged ssh and expects the reason.

### 1.6 Process tags per run

- **Change.** A run gets a short ID (`r17`) and its tag is `lftp-r17`,
  `ssh-r17`, well inside the kernel's 15-character limit on process names.
  The symlinks live in a directory made for the run and removed when it ends.
  The guard and the health check find a run's processes through its record
  instead of by direction, so "more than one lftp of a kind" becomes "more
  than one lftp for one run".
- **Risk.** Medium. It is the mechanism Phase 2's concurrency limits rest on,
  so it is worth doing while there are still only two runs to watch.
- **Acceptance.** A new test reads `/proc` during a pull: every tagged name
  is at most 15 characters and contains the run's ID. The snapshot comparison
  normalises the run ID in the script, documented in the test. The refusal
  window test and the wedge test pass with the new names.

### 1.7 The config is cached and saved atomically (A34)

- **Change.** `lib/config.js` reads `config.json` once at start, runs the
  migration once, and keeps the result in memory. `getConfig()` returns it.
  `saveConfig()` writes a temp file in the same directory, fsyncs it, renames
  it over the old one and fsyncs the directory. A `config.json` that does not
  parse is a startup error with the path and the parse message, not a silent
  fallback to defaults.
- **Risk.** Low to medium, with one tradeoff: a hand edit of `config.json`
  while the app runs is no longer picked up at once. The README's lockout
  procedure already says to stop the container first, and the docs say so
  explicitly now.
- **Acceptance.** New unit tests with a temp directory: a failure between the
  write and the rename leaves the previous file intact; the saved file parses
  and equals what was saved; mode `0600` on a fresh file. A new integration
  test: editing `config.json` inside the container changes nothing until a
  restart.

### 1.8 `server.js` is split along the seams

- **Change.** `lib/lftp-script.js` (1.2), `lib/config.js` (1.7), `lib/runs.js`
  (the runner, the guard), `lib/proc.js` (the `/proc` readers and the
  signals), `lib/ownership.js` (`runFixStep`,
  `fixOwnershipAndPermissions`), `lib/notify.js`, `lib/auth.js`,
  `lib/explorer.js`, and `server.js` as the entry that wires them. CommonJS
  with `'use strict'`, to stay as close to the current file as possible. The
  `Dockerfile` `COPY`, CI's `node --check` (one loop over `server.js` and
  `lib/*.js`) and `test/fix-permissions.js`, which slices a function out of
  the source, are updated in the same commit.
- **Risk.** Low, provided nothing moves in the same commit that also changes.
- **Acceptance.** `pnpm test` green; the image builds; CI's syntax step
  covers every file.

**Phase 1 report.** Regressions, unfinished work and tradeoffs, with the list
of snapshots that changed and why.

## Phase 2: connections and jobs

### 2.1 Schema, and migration with backups (decision 3, decision 4)

- **Change.** `config.json` gains `connections[]` and `jobs[]`; auth, MFA and
  the session secret stay global. Each profile becomes one connection plus up
  to two jobs. The inverted names are mapped once, in one function: a pull
  job's source is the profile's `remotePushDir` and its target the
  `localPullDir`; a push job's source is the `localPushDir` and its target the
  `remotePullDir`. Every job gets `transferMode: "move"`, and keeps the
  profile's delete flag, dry run and ownership flag exactly. A job is enabled
  only if its profile was the active one **and** had that direction
  scheduled. The profile's channels move onto its connection. Before any of
  it, `config.json` and `history.json` are copied to
  `<name>.bak-<timestamp>`, and nothing is deleted.
- **The web API does not change in this commit.** The UI in `public/` still
  speaks profiles, and so does every test in the harness (`app.configure()`
  posts profiles to `/api/config`). From this commit on, the config is stored
  in the new schema and served in the old one: a translation layer presents
  each connection with its pull and push job as one profile, and maps a
  profile posted back onto them, the exact inverse of the migration. It stays
  until 2.11 replaces the UI, and is deleted with it.
- **Risk.** High: it is the one step that cannot be undone by a container
  restart. Bounded by making the migration a pure function over a parsed
  object, tested on fixtures, and by the backups. The translation layer is
  the second risk: a profile posted back through it must change nothing that
  the user did not touch, credentials and channels included.
- **Acceptance.** Unit tests on fixtures in `test/unit/migrate.test.js`: one
  empty profile (the shape a fresh install has); several profiles with
  different folders; a legacy flat config with `remoteDir`; profiles with
  dry run, delete and channels set; unknown keys preserved. For each: the
  mapping, the enabled flags, that running it twice changes nothing, and
  that translating the result back gives the original. Every existing
  integration test passes unchanged through the translation layer. New
  integration test, acceptance 12: the app starts on a `config.json` written
  for the old schema, the backups exist, and a migrated pull does to the seed
  exactly what `pull / moves files to the local folder …` records today.

### 2.2 One run record per job

- **Change.** The `runs` map is keyed by run ID with one live entry per job
  instead of two fixed ones. A run record holds its ID, the job ID, a frozen
  copy of the job's config, timestamps, progress, outcome and bytes. The old
  `push` and `pull` objects stay in the API and on the WebSocket, computed
  from the records, until 2.11 replaces the UI.
- **Risk.** Medium. Mostly mechanical after 1.3 and 1.6.
- **Change for cancel.** A run's processes are found through its own tag
  (1.6). Cancelling, pausing and the watchdog signal that run's tree and no
  other, with several runs alive at once.
- **Acceptance.** Every test unchanged. New test, acceptance 1 in miniature:
  two jobs on one connection, each with its own remote and local folder, both
  scheduled, run with no browser connected and move the right files. New
  test, acceptance 10: two slow runs at once (two connections, or the
  per-connection limit raised); cancel one; the other keeps transferring;
  afterwards no lftp, ssh or `script` process of the cancelled run is left.
  The existing `stopping a pull from the UI …` test keeps passing.

### 2.3 Outcomes, and `history.jsonl`

- **Change.** A run ends as `success`, `no change`, `skipped` with a reason,
  `failed` with a category, `cancelled` or `interrupted`. The category comes
  from what lftp reported, not from the exit code alone: `errors detected`,
  `Access failed`, `Login failed`, the timeouts. A run with some files failed
  is `failed` with category `partial` and the file count. Every run appends
  one line to `history.jsonl`, including the ones that moved nothing; a count
  and an age limit are applied at startup and daily. `history.json` is read
  once for the average-speed display and not written again. Each line of the
  run's log carries the job's ID and the run's ID, so that lines of
  concurrent runs can be told apart in the shared log file; a file per job
  follows in 4.3.
- **Risk.** Medium. This changes what users see in the UI and in
  notifications, deliberately.
- **Acceptance.** Flip `a pull that cannot read one file reports success`.
  Flip `a pull holds up to nsegment x nfile …`: the history entry's bytes
  equal lftp's own figure. New unit tests for the outcome classifier on
  recorded lftp output and for the trimming with an injected clock.

### 2.4 Startup: interrupted runs, and `_lftp` put back

- **Change.** On start, a run still marked running is marked `interrupted`.
  Before anything is scheduled, every move-mode pull job reconciles its
  remote folder: if `<dir>_lftp` exists, its contents go back to `<dir>`, and
  the job does not start until that has succeeded. On `SIGTERM`, running runs
  are marked `interrupted`, each gets a bounded attempt at its cleanup, and
  the app exits. A destructive run is never resumed by itself.
- **Risk.** Medium. The reconciliation runs an lftp command against the real
  remote at every start, so it must be read-only unless `_lftp` is there, and
  it must not merge into a folder that has changed under it (a same-name
  collision is left in `_lftp` and reported).
- **Acceptance.** Flip `killing the container mid-pull …`, acceptance 9: after
  the restart the stranded file is back in the source, the run is recorded as
  interrupted, and the next pull is an ordinary one. The same with `docker
  stop` in place of `docker kill`, which also closes A36. New test,
  acceptance 11: kill the container part-way through a large download,
  restart, run the job; the download continues from the bytes already in the
  `<name>.lftp` temp file rather than from zero (lftp is asked to continue,
  and whether it does with a temp file is what this test establishes), and at
  no moment is there a file under its final name that is not complete.

### 2.5 A scheduler per job

- **Change.** One cron entry and, for a push job, one watcher per enabled
  job. Saving a job tears down and rebuilds that job's triggers only. The
  watcher is re-evaluated when its folder appears instead of being dropped,
  and it ignores events caused by the app's own run. The log line that opens a
  run says what started it.
- **Risk.** Medium. chokidar on many folders; and the watcher's "own run"
  filter must not swallow a file that arrived during the run.
- **Acceptance.** New tests for acceptance 1 and 2: two jobs on one
  connection, both on schedules, no browser; editing job A, and starting A,
  leave job B's schedule and a running B untouched. Flip `only the active
  profile is ever scheduled`, `a watch on a folder that does not exist yet is
  dropped …` and `one new file in the watched push folder starts two pushes`.
  A37 cannot happen any more: there is no shared stagger delay.

### 2.6 Limits and the queue

- **Change.** One run per job at a time. A per-connection limit, default 1,
  and a global limit, both settings. A FIFO queue. Admission also counts ssh
  processes: a run reserves segments × files (A31), and it waits when the
  total would pass a cap.
- **Risk.** Medium. Head-of-line blocking in a single FIFO is the known
  tradeoff; a fair-share scheduler is added only if a test shows it is needed.
- **Acceptance.** New tests for acceptance 4 with small limits: two jobs on
  one connection and the second waits; the global limit holds across
  connections; two jobs that each reserve 16 ssh processes wait when the cap
  is 24. A unit test covers the admission arithmetic.

### 2.7 Overlapping paths

- **Change.** A run is refused, and queued with the reason, when its source or
  target equals, contains, or sits inside a running job's source or target,
  on the same connection or the same local root. On the remote side the
  `<dir>_lftp` sibling counts as part of the job.
- **Risk.** Low to medium. Paths are compared after normalisation; symlinks
  on the remote cannot be resolved, so the comparison is textual there and
  documented as such.
- **Acceptance.** Unit tests for equal, containing, inside, disjoint, trailing
  slashes, `..`, and the `_lftp` sibling. An integration test for acceptance 5
  in each of the four relations.

### 2.8 Retries and cooldown, per connection

- **Change.** The cooldown becomes a per-connection backoff that starts on a
  failure of category `connect`, `auth` or `remote`. Retries are bounded.
  The pre-check's own retry counts toward the bound.
- **Risk.** Low. Today the cooldown almost never starts (A8), so this can only
  reduce the load on a sick remote.
- **Acceptance.** Flip `a wrong remote password is a check error that does not
  start the connection cooldown …` and `after a failed connection the schedule
  keeps firing …`. New: a job on another connection is not held back by the
  cooldown.

### 2.9 The stuck-process guard, scoped

- **Change.** A wedge halts the automatic triggers of the jobs that share the
  wedged run's local root or connection, and nothing else. The D-state
  handling, the kill ladder and the meaning of the health endpoint are kept:
  unhealthy while any run is wedged. The wall-clock timer of a run ends when
  its transfer process exits; the after-run cleanup gets its own, shorter
  limit (A11). A run is not reported finished until its cleanup has exited
  (A12); until then it is `cleaning up`.
- **No synchronous filesystem call on a job's paths, from here on (A38).**
  Scoping a wedge is worth nothing while one such call can stop the whole
  process: on a hung mount, `fs.existsSync` for a path the kernel has not
  seen puts Node's main thread into state `D`, and health, status and every
  other job stop until the server is back. The eleven calls that touch a
  configured folder today are listed in the audit (A38). They become
  asynchronous, and the code that follows them moves into callbacks. That
  includes anything new this phase adds; the guard reads `/proc`, never a
  mount.
- **Risk.** Medium. Deciding which root a hung process is on is done from the
  job's config, not from the process, so a job whose local folder is not on a
  mount is grouped by connection.
- **Acceptance.** Flip `a pull into a hard NFS mount whose server vanishes …`,
  acceptance 3: a scheduled push whose local folder is a docker volume still
  runs while the pull is wedged; a scheduled pull on the same mount does not;
  health is 503 throughout and 200 after. Flip `a pull started right after the
  last one reports idle is refused as still running`: the start is queued.
  Flip `local disk / on a hung mount, one request for an uncached path freezes
  the whole app`: the request gets no answer while the mount is hung, and
  health keeps answering.

### 2.10 Throttle and speed

- **Change.** The configured limit is divided among the running jobs. Each
  job's speed comes from its own lftp output. `/proc/net/dev` is used for one
  aggregate figure, labelled as such.
- **Risk.** Low.
- **Acceptance.** New test for the log, speed and history part of acceptance
  13: two jobs pulling at once; every history entry and every speed reading
  belongs to the job that produced it, and each job gets the share of the
  limit it was given; each line of the shared log names its job. A log file
  per job is 4.3, and the rest of acceptance 13 is closed there.

### 2.11 The UI

- **Change.** A job list with status, next run, last result, run now, pause
  and cancel; a job editor; the explorer pointed at a connection and a job.
  The active-profile selector is removed. Still plain HTML, CSS and JavaScript
  in `public/`. The translation layer from 2.1 goes with the selector it
  existed for, and the harness helpers (`app.profile()`, `app.configure()`)
  and the tests that use them are rewritten for the jobs API in the same
  commit.
- **Risk.** Medium, and the largest single change by surface. It is last so
  that everything it displays already exists. It is also the commit after
  which the old and the new API are both gone for good: nothing may still
  speak profiles afterwards, in the server or in the tests.
- **Acceptance.** Acceptance 14, as tests: sign-in with and without MFA, the
  explorer's listing and one transfer, a notification delivered to a local
  receiver, the healthcheck. The UI itself is checked in a browser: by a
  script against a running container for the flows, and by hand before the
  phase is called done.

**Phase 2 report.**

## Phase 3: storage safety

### 3.1 Allowed local roots, resolved

- **Change.** The local folders a job may use must sit under a configured
  list of roots. Each is resolved with `fs.realpath` before every comparison,
  so a symlink or `..` that leaves the root is refused, on save and again at
  run time. `/` and relative paths are refused outright.
- **Risk.** Medium. An existing install whose folder is reached through a
  symlink needs that real path in the list; migration warns when a job's
  folder is not under any root and leaves the job disabled.
- **Acceptance.** Flip `a symlink inside the local folder lets the explorer
  list and delete outside it`, `deleting '.' removes the job's local folder
  itself` and `any local folder is accepted, including /`. New unit tests on
  resolution with symlinks created in a temp directory.

### 3.2 The mount sentinel, and checks before every run

- **Change.** Each local root may name a sentinel file. Before a run writes
  anything, the job's target must exist, be writable, have free space, and
  show its sentinel. A missing sentinel blocks the run with that reason and
  nothing is written. Every one of these checks is asynchronous: it is the
  first thing to touch a mount at the start of a run, so a synchronous one
  would freeze the app exactly when the mount has just gone (A38). A check
  that gets no answer within a limit counts as "not ready".
- **Risk.** Low. A root without a sentinel is checked for existence and
  writability only, which is what protects an Unraid user who sets none.
- **Acceptance.** Flip `when the share is not mounted, the pull fills whatever
  is at the mount point …` and `with no mount at all …`: the run is blocked
  and the host directory and the container filesystem stay empty. Acceptance 6.
  Flip `local disk / on a hung mount, one request for an uncached path freezes
  the whole app`: the request waits, and health keeps answering.

### 3.3 Delete and move, gated

- **Change.** Delete is off by default for a new job. A run that would delete
  or move first takes two cache-disabled recursive listings and verifies the
  listed names and types with long listings of each parent directory. Both
  processes must exit with numeric code 0, with no listing error on stderr.
  If a listing fails, is incomplete or changes, `--delete` is not run and a
  move-mode run does not start. Symlinks are not regular files; a child below
  a non-directory entry makes the listing ambiguous. A stable pull source
  with no non-dot regular files is empty; dotfiles and empty directories
  alone count as empty. A push-move job whose destination is verified empty
  or missing gets a first copy run without
  `--Remove-source-files` or `--delete`; a later run may move only after a
  stable nonempty destination listing. The missing case requires two exact
  `No such file` errors for the configured destination and no partial output.
  Trailing slashes are normalized for all listing phases. Relative remote
  roots retain their configured path context and any leading `..` segments.
  Listed descendants must stay beneath the root and may not add `.` or `..`
  path components. Captured LFTP output may remain relative.
  This first-copy exception records the owner's 2026-12-01 decision in
  [DECISIONS.md](DECISIONS.md). The gate's guarantee covers paths and entry
  types; content and hashes are outside this check.
- **Risk.** Medium. The listing must distinguish a missing push destination
  from other errors and compare the two reads before any destructive action.
- **Acceptance.** Flip `with Delete Target Files on, an emptied remote folder
  wipes the local one` to preserve the local files. Acceptance 8 also has
  tests for a failed or incomplete listing, a listing that changes between
  reads, a killed probe, a first copy to an empty or missing push destination,
  a later stable nonempty push move, a relative pull source and a trailing-
  slash listing root.

### 3.4 Running as `PUID:PGID` (decision 2)

- **Change.** The entrypoint starts as root, prepares `/config` and the SSH
  files, sets `UMASK` (default `002`), then switches to the numeric
  `PUID:PGID` before starting Node. The runtime directory for the SSH copies
  and the run tags moves out of root-only `/run`. `PUID:PGID` still defaults
  to 99:100. Fully non-root is supported: the root-only setup is skipped, and
  an unwritable `/config` is a clear startup failure.
- **Risk.** High. It changes the user every process runs as, for every
  existing install. Existing users who rely on the chown to fix files written
  by other containers keep it through 3.5's per-job flag, on for migrated jobs.
- **Acceptance.** New tests: with `PUID=1000:PGID=1001` the app runs as 1000,
  a pull writes files owned `1000:1001`, `UMASK` shows `0002`; with
  `--user 1000:1001` and a writable `/config` the app starts; with an
  unwritable one it exits with a message naming the path. Every existing test
  passes with the image as built.

### 3.5 "Fix ownership after sync", per job

- **Change.** A job option, on for migrated jobs and off for new ones. When
  the process cannot chown (not root, or a root-squashed export), the job's
  settings say so and the run does not log an error for it.
- **Risk.** Low.
- **Acceptance.** Flip `into a root-squashed NFS export …`: run as the
  export's owner, files land owned by that ID and no chown error is logged;
  with the option on and impossible, the settings page states it and the log
  has no error. The three `ownership step` tests assert the option's
  behaviour explicitly.

### 3.6 A watcher on NFS

- **Change.** inotify does not report what other NFS clients write. A push
  watcher whose folder is on an NFS mount (detected from the filesystem type)
  is refused with a reason, or uses polling if the owner prefers it.
- **Risk.** Low.
- **Acceptance.** A test that enables the watcher on the NFS mount in the
  harness and gets the refusal or the polled run.

### 3.7 Dry run changes nothing (A5): acceptance 7

- **Change.** None. 0.5.2 delivered it.
- **Acceptance.** One test closes the gap the rewritten dry-run tests leave:
  with Delete Target Files on as well, a dry run in either direction renames
  nothing, deletes nothing on either side and changes no owner or mode.

### 3.8 What changes for Unraid and NFS

- **Change.** Documentation: `RequiresMountsFor=` (or the equivalent) so
  docker starts after the mount; a share mounted after the container starts
  is invisible without `rslave` propagation; a hard mount's outage is what the
  guard handles, and it now halts only that mount's jobs; `/config` on local
  disk; set `PUID:PGID` to the export's owner, as numbers, and check NFSv4 ID
  mapping on the real NAS (the harness cannot, see AUDIT.md).
- **Acceptance.** The two `local disk` propagation tests and the wedge test
  are the evidence behind each claim; the doc says what they show.

**Phase 3 report.**

## Phase 4: hardening and deployment

### 4.1 An SSH identity and a verified host key per connection (A27)

- **Change.** Each connection has its own key and its own `known_hosts` under
  `/config/ssh/<connection id>/`. A host key seen for the first time is shown
  in the UI with its fingerprint and has to be confirmed; from then on a
  change is refused and reported. Password logins use the same file and
  confirm the same way, so `sftp:auto-confirm` answers nothing.
- **Risk.** Medium. Existing users have one global key and one `known_hosts`:
  migration copies them onto each connection made from a profile, so nothing
  has to be authorized again.
- **Acceptance.** New tests: first contact stores the key under `/config`; a
  changed key is refused; after the container is recreated it is still
  refused, for a password login too.

### 4.2 Credentials from files; secrets out of everything

- **Change.** A connection's password and a channel's token may be a path to a
  mounted file. The two remaining unmasked log lines (A29) go through the
  mask. Exports and API responses are checked to carry no secret.
- **Risk.** Low.
- **Acceptance.** Tests for a file-backed password end to end; the existing
  masking tests gain the explorer and cleanup failure paths.

### 4.3 A log file per job

- **Change.** Each job writes its own log with the same trimming as the
  history. The two direction logs, which every job has shared until now, are
  no longer written.
- **Risk.** Low.
- **Acceptance.** A test with two jobs running at once finds each run's lines
  only in that job's file (part of acceptance 13).

### 4.4 The fork's own identity

- **Change.** Image names, the OCI `source` label, the Unraid icon and WebUI
  labels and the release workflow point at this fork. `release.yml` loses the
  private-repository gate and the public mirror; `public-release.yml` goes.
  README, CONTRIBUTING, SECURITY and the issue templates stop describing the
  upstream setup.
- **Risk.** Low for the code; a release workflow mistake publishes the wrong
  tag, so the first release is watched.
- **Acceptance.** CI builds the image with the new labels; `docker inspect`
  shows the fork's source.

### 4.5 Examples

- **Change.** Compose and Unraid templates for several jobs sharing one NAS
  mount.
- **Acceptance.** The Compose example is the one the harness's NFS tests run,
  reduced to what a user needs.

## Which acceptance test is proven where

The brief's fourteen acceptance tests, and the commit whose test proves each.
A phase is not done until every test mapped to one of its commits passes.

| # | Acceptance test | Proven in |
| --- | --- | --- |
| 1 | Jobs A and B on one connection transfer independently, with the UI closed | 2.5 |
| 2 | Editing or selecting job A leaves job B's schedule and a running B alone | 2.5 for the schedule, 2.11 for selecting in the UI |
| 3 | A failing job does not stop another; a stuck process on one mount halts only that mount's jobs | 2.8 for the first half (a failure backs off its own connection only), 2.9 for the second |
| 4 | The per-connection limit, the global limit and the ssh process cap hold | 2.6 |
| 5 | A run is refused when its paths overlap a running job's, the `_lftp` sibling included | 2.7 |
| 6 | A missing mount or sentinel blocks the run, and nothing is written | 3.2 |
| 7 | A dry run changes nothing on either side | 0.5.2 |
| 8 | A failed listing or empty pull source never triggers `--delete` or a move. An empty or missing push destination gets copy-first behavior | 3.3 |
| 9 | Killing the container mid-pull and restarting returns the stranded files and marks the run interrupted | 2.4 |
| 10 | Cancelling one run kills only that run's processes and leaves no orphans | 2.2 |
| 11 | An interrupted download resumes, and no partial file appears under its final name | 2.4 |
| 12 | Migration keeps credentials and each profile's behaviour and turns nothing destructive on | 2.1 |
| 13 | Logs, speed and history of concurrent runs are attributed to the right job | 2.3 and 2.10 for history, speed and the shared log; 4.3 for a log file per job |
| 14 | Login, MFA, the file explorer, notifications and the healthcheck still work | Every gate keeps the existing tests green; explicit tests for the gaps in 2.11 |

## Which commit closes which finding

| Finding | Closed in |
| --- | --- |
| A1 partial failure reported as success | 2.3 |
| A2 failed rename unreported | 2.4 (nothing is left to collide with) |
| A3 cleanup never returns dotfiles | 0.5.2 |
| A4 no startup reconciliation | 2.4 |
| A5 dry run has side effects | 0.5.2 |
| A6 nearly empty remote folder wipes local | 3.3 |
| A7 NFS: a file is flushed before it is complete | nothing to fix; 3.8 says what a success means |
| A8 cooldown never starts | 2.8 |
| A9 one wedge halts everything | 2.9 |
| A10 untagged ssh | 1.5 |
| A11 wall-clock timer through the cleanup | 2.9 |
| A12 idle before the cleanup exits | 2.9 |
| A13 only the active profile is scheduled | 2.5 |
| A14 watcher dropped, never retried | 2.5 |
| A15 double push; "started manually" | 2.5 |
| A16 stale `startTime` | 1.3 |
| A17 malformed cookie kills the app | 0.5.1 |
| A18 explorer follows symlinks out | 3.1 |
| A19 remote paths unconfined | kept, with a confirmation outside the job's folders in 2.11 |
| A20 `GET` creates directories | 2.11 (the UI creates a folder explicitly; the listing stops doing it) |
| A21 deleting `.` | 3.1 |
| A22 explorer transfers apply delete | 2.11 (the explorer asks; it does not inherit the job's flag) |
| A23 any local folder accepted | 3.1 |
| A24 no mount check | 3.2 |
| A25 logout does not revoke | left as it is unless the owner wants token revocation |
| A26 unconditional chown | 3.5 |
| A27 host-key trust | 4.1 |
| A28, A29 quoting and masking sound | kept; 1.2 and 4.2 extend the tests |
| A30 bytes and speed are the container's | 2.3, 2.10 |
| A31 thirty ssh processes per run | 2.6 |
| A32 script builders drifted | 1.4 |
| A33 undeclared global | 1.1 |
| A34 `getConfig()` re-reads and rewrites | 1.7 |
| A35 shared mutable state | 1.3, 2.2 |
| A36 `docker stop` strands `_lftp` | 2.4 |
| A37 profile switch during the stagger delay | 2.5 (the delay is gone) |
| A38 one call on a hung mount freezes the app | 2.9 makes the eleven calls asynchronous; 3.2 keeps the new checks so |

## Decisions made at the Phase 0 review (2026-11-30)

The owner approved the recommendations made with the audit:

1. **Step 0.5 runs first.** The WebSocket crash and the dry-run stranding are
   fixed on the current code, before Phase 1. 0.5.3 is not adopted: a run
   that failed on some files stays reported as success until 2.3 replaces the
   outcome model. The crash fix is meant to ship as a release ahead of the
   refactor; the release itself is the owner's to trigger, since it pushes a
   tag and publishes an image.
2. **Pull retries become bounded (1.4).** The pull gets the push script's
   timeouts and retry limits.
3. **A partially failed run is `failed`**, with the category `partial` and a
   count of the files that did not transfer. There is no separate outcome.
4. **Sign-in alerts go to a global list of channels.** They are not about any
   connection. Migration copies the channels of the profile that was active
   into that list, which is where those alerts went before.
