# LFTP Sync Manager: multi-folder jobs and cleanup

You are taking ownership of this fork of cj0r/lftp-sync-manager. There are two goals:

1. **Multiple folders.** One container runs several independent transfer jobs, including several folder pairs over the same remote connection, on their own schedules, whether or not the browser is open.
2. **Cleanup.** Remove duplicated logic, hidden shared state and fragile workarounds, without a rewrite and without new infrastructure.

Example: volume `/mnt/NAS3:/local-pull`, with these jobs on one connection:

- Job A: remote `/downloads/A` → `/local-pull/A`
- Job B: remote `/downloads/B` → `/local-pull/B`

## Facts about the current code

Read these before designing anything. Each one changes the design.

- **Transfers are moves, not mirrors.**
  - Pull renames the remote folder to `<dir>_lftp`, then runs `mirror --Move`, which deletes each remote file once it has been downloaded (`server.js` ~3332, ~3361).
  - Leftovers are moved back by `cleanupRemotePullDir` (~4675), which runs only from the lftp close handler (~3462).
  - Push uses `--Remove-source-files` (~2692).
  - So the main data-loss risk is on the **source** side.
- **Every sync ends with a recursive chown** to `PUID:PGID` (default 99:100, Unraid nobody:users) via `fixOwnershipAndPermissions` (~1341, ~3565). The image runs as root. Existing users depend on this.
- **The run guard attributes processes by name.** It uses symlinked binaries named `lftp-push`, `ssh-pull`, etc. (`prepareRunTags`, ~237) and walks `/proc` (~2117). Linux truncates process names to 15 characters. `anySyncWedged()` (~2164) halts every automatic sync when any one is stuck in uninterruptible I/O.
- **Bandwidth.** Network-stats speed reads `/proc/net/dev` (~302), which covers the whole container. The `net:limit-total-rate` throttle (~3324) applies to each lftp process separately.
- **Process count.** Each sync spawns about nsegment × nfile ssh processes (32 by default).
- **Everything goes through `getActiveConfig()`.** That covers the scheduler (~3702), the chokidar push watcher (~3626), file explorer roots and transfers (~4774 onward), notification channels stored per profile (~950), and saved dry run, which also blocks explorer delete, rename and mkdir (~4941).
- **Field names are inverted.** Pull reads from `remotePushDir` (~3073).
- **State is hard-coded to two workflows:** `pushState`, `pullState`, `runGuard.push/.pull`, `lastSyncSpawnAt`, `explorerJobs.push/.pull`, and `pendingRun` (push only).
- **Already in place (preserve these, don't rebuild them):**
  - temp-file downloads and resume (`xfer:use-temp-file`, `*.lftp`)
  - tini as PID 1
  - the healthcheck that fails on a stuck sync
  - the lftp script written to a 0600 temp file, so the password never reaches argv
  - lockfile installs, `pnpm audit`, the CI image smoke test
  - OCI labels and amd64/arm64 release builds
- **Tests.** The baseline is effectively nothing: one test that string-slices `server.js` (`test/fix-permissions.js`) and no `test` script.

## Owner's deployment: NFS on Ubuntu

Downloads go to an NFS share mounted on an Ubuntu host and bind-mounted into the container. Design and test for this setup:

- **Root squash.** Most exports map root to `nobody`, so a root container writes files as 65534 and `chown` fails. Transfers must run as the UID:GID that owns the export on the NAS. Use numeric IDs and check NFSv4 ID mapping.
- **Unmounted share.** If the share isn't mounted, the mount point is an empty folder on the host's root disk, and transfers fill it silently. The sentinel check is required here, not optional. Document `RequiresMountsFor=` (or an equivalent) so Docker starts after the mount. Also document that a share mounted after the container starts isn't visible without `rslave` bind propagation.
- **Hard mounts.** With a hard mount (the default and the safe choice), an outage puts processes in uninterruptible sleep. That's exactly what the stuck-process guard handles, so it has to stop only the jobs on that mount.
- **Slow metadata.** Every `stat` is a network round trip, so recursive passes such as the chown are slow. Keep them out of the default path.
- **No inotify.** inotify doesn't see changes other NFS clients make. A push watcher on NFS needs polling, or should be refused.
- **Config stays local.** `/config` (config, history, logs) must be on local disk, never on the share.
- **Tests.** The integration harness should include an NFS-exported destination with root squash.

## Decisions

The owner has made all four decisions. Copy them into `docs/DECISIONS.md` during Phase 0:

1. **Upstream: decided.** This fork diverges, and its changes will not be merged upstream. Upstream compatibility doesn't constrain file layout, config schema or naming. Upstream fixes may still be ported by hand, so record the upstream commit the fork branched from (`7479d52`) in `docs/DECISIONS.md`.
2. **Ownership: decided, run as `PUID:PGID`.**
   - The container starts as root, prepares `/config` and the SSH key files, then switches to `PUID:PGID` (numeric) before starting Node. lftp and ssh inherit that user, so new files have the right owner from the start.
   - `UMASK` defaults to `002`. The `PUID:PGID` default stays 99:100, and the docs say to set it to the export owner on NFS.
   - "Fix ownership after sync" becomes a per-job option. It's on for migrated jobs and off for new ones. When the process can't chown (non-root, or root-squashed NFS), the job's settings say so instead of logging a failure on every run.
   - Fully non-root (`user:` set in Compose) is supported: skip the setup that needs root and fail clearly if `/config` isn't writable.
3. **Storage: decided, JSON files on local disk. No SQLite.**
   - `config.json` holds connections and jobs. It's cached in memory and saved atomically (write a temp file, fsync, rename).
   - `history.jsonl` gets one line appended per run, with a count or age limit applied at startup and daily.
   - Each job gets its own log file with the same trimming.
   - Back up the original `config.json`/`history.json` before migrating.
4. **Notifications: decided, per connection.** Each connection has its own channels. A notification names the job it's about, and migration moves each profile's channels onto the connection made from it.

## Phase 0: Audit and test harness (stop for review afterwards)

- Write `docs/AUDIT.md`. For every finding give file:line, severity, and whether it is **confirmed** (reproduced or plainly visible in the code) or **suspected**. Do not claim a vulnerability without evidence.
  - Cover lftp/ssh command construction and escaping, path containment, symlinks, auth and WebSocket checks, secret handling, sync filesystem calls on request paths, and shared mutable state.
  - Known leads to verify: `summaryText` appears to be an undeclared global and there is no strict mode (~3527); `getConfig()` re-reads `config.json` synchronously on every call; `StrictHostKeyChecking=accept-new` with one global SSH key.
- Trace a scheduled pull, a scheduled push, a manual run, an explorer transfer, pause, resume, stop, and the run guard's stuck-process path, end to end.
- Build an **integration harness** that runs in Docker, because lftp, `/proc` and `script` are Linux-only. It needs an SFTP server container, temp directories, and a test runner wired to `pnpm test` and CI. Add characterization tests for current behaviour:
  - the generated lftp scripts for pull and push (snapshot them)
  - pull moves files and leaves the remote folder empty
  - the remote `_lftp` rename and its cleanup on normal exit
  - push removes source files
  - dry run moves nothing
  - the chown step runs
- Write `docs/REFACTOR_PLAN.md` with the phases below refined into commits, each with its risk and acceptance test.

## Phase 1: One runner, keyed by ID (no behaviour change)

- Merge `runPushSync` / `runPullSync` / `startMainPullSync` into one runner parametrised by direction, and collapse the repeated status, log and history blocks.
- Pull command building (lftp script, mirror flags, filters, throttle) into pure functions, and test them directly.
- Replace `pushState`/`pullState`, `runGuard`, `lastSyncSpawnAt`, `explorerJobs` and `pendingRun` with maps keyed by run ID, still holding exactly two entries.
- Replace the run-guard process tags with short per-run tags that fit in 15 characters (for example `lftp-r12`).
- Cache the config in memory and save it atomically.
- Split `server.js` only along these seams. Update the Dockerfile `COPY`, CI's `node --check` and the test in the same commit.
- **Exit check:** characterization tests pass unchanged and the lftp script snapshots are identical.

## Phase 2: Connections and jobs

- **Connection:** host, port, login, password or credential file, SSH identity, known host key, default segments and files.
- **Job:** connection ID; direction; source; destination; **transfer mode (move or copy)**; triggers (cron, and for push, an optional watcher); filters; delete flag; dry run; throttle; enabled.
- **Run:** ID, job ID, a frozen copy of the job's config, timestamps, progress, outcome (success / no change / skipped + reason / failed + category / cancelled), and bytes.
- **Migration:**
  - Back up the original `config.json` and `history.json`.
  - Each profile becomes one connection plus up to two jobs (pull and push), mapping the inverted field names correctly.
  - Migrated jobs keep move mode, chown, delete and dry-run exactly as they were. A job is enabled only if its old profile was active and scheduled. Nothing destructive gets turned on.
  - Auth, MFA and the session secret stay global.
- **Scheduler:** one cron or watcher per enabled job. Saving a job restarts only that job's triggers.
- **Concurrency:**
  - one run per job at a time
  - per-connection limit (default 1) and a global limit
  - FIFO queue, with a cap on total ssh processes (segments × files per run) as well as job count
- **Overlap rules:** refuse to start a run whose source *or* destination equals, contains, or sits inside a running job's path. On the remote side, include the `<dir>_lftp` sibling.
- **Retries:** keep the existing connection cooldown, now per connection. Retries are bounded. No jitter or fair-share scheduler unless a test shows it's needed.
- **Stuck-process guard:** scope halts to the mount or connection involved, not the whole app. Keep the D-state handling and the health endpoint's meaning.
- **Throttle:** split the global limit across running jobs.
- **Speed:** per-job speed comes from lftp's own output. `/proc/net/dev` is used for the aggregate only.
- **On startup:**
  - mark interrupted runs as interrupted
  - for each move-mode pull, run the `_lftp` reconciliation on its remote folder before scheduling anything
  - never resume a destructive run automatically
- **Minimal UI in the same phase:** a job list (status, next run, last result, run now, pause, cancel) and a job editor. Remove the active-profile selector. Point the explorer at a chosen connection and job.

## Phase 3: Storage safety

- An optional mount sentinel file per local root. Before every run, check the destination exists, is writable and has free space. If the mount is missing, nothing is written to the underlying disk.
- Allowed local roots are configurable. Resolve real paths and refuse anything that escapes a root through traversal or symlinks.
- Delete stays off by default. If a remote listing fails or returns ambiguous results, `--delete` is never run, and a move-mode run doesn't start.
- Dry run performs no remote rename, no chown and no writes.
- Implement Decision 2: the switch to `PUID:PGID`, `UMASK`, the per-job "fix ownership after sync" option, and fully non-root mode. Document what changes for Unraid and NFS.

## Phase 4: Hardening and deployment

- Per-connection SSH identities and verified host keys, replacing `accept-new` once a key has been confirmed.
- Credentials read from mounted files.
- Secrets kept out of logs, API responses and exports.
- Per-job log files with retention.
- Point the fork's image names, OCI labels and release workflow at this fork.
- Document Compose and Unraid examples for several jobs sharing one NAS mount.

## Rules

- Small commits, each passing `pnpm test`, with no unrelated changes and no cosmetic rewrites.
- No Redis, Postgres, frontend framework or other new infrastructure. Every new dependency needs a written reason.
- Keep working features unless the owner approves removing them.
- Every confirmed bug that gets fixed comes with a test.
- Never test against real NAS data or real credentials.
- At the end of each phase, report regressions, unfinished work and tradeoffs.

## Acceptance tests

1. Jobs A and B on one connection transfer into `/local-pull/A` and `/local-pull/B` independently, with the UI closed.
2. Editing or selecting job A doesn't affect job B's schedule or a running B.
3. A failing job doesn't stop another job. A stuck process on one mount halts only jobs on that mount.
4. The per-connection limit, the global limit and the ssh process cap are all respected.
5. A run is refused when its remote or local path overlaps a running job's, including the `_lftp` sibling.
6. A missing mount or sentinel blocks the run, and nothing is written to the underlying disk.
7. A dry run changes nothing on either side: no rename, no chown, no deletes.
8. A failed or empty remote listing never triggers `--delete` or a move.
9. Killing the container mid-pull and restarting it returns the stranded `_lftp` files and marks the run interrupted.
10. Cancelling one run kills only that run's lftp/ssh tree and leaves no orphan processes.
11. An interrupted download resumes and no partial file appears under its final name.
12. Migration keeps credentials and each profile's behaviour (move mode, chown, delete, dry run) and turns nothing destructive on.
13. Logs, speed and history for concurrent runs are attributed to the right job.
14. Login, MFA, the file explorer, notifications and the healthcheck still work.
