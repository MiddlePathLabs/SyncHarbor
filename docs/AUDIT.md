# Audit

Phase 0 of the refactor described in [REFACTOR_PLAN.md](REFACTOR_PLAN.md).
Baseline: `server.js` at `52dc4db` (6,106 lines), image built from the
repository's `Dockerfile` (LFTP 4.9.3, OpenSSH 10.3, Node 24.22, BusyBox 1.37,
running as root). The suite ran on Docker Desktop 4.100.1 (Engine 29.9.3,
linux/amd64), whose VM kernel is 6.18.58 (WSL2); where an observation depends
on the kernel, the finding says so.

**How to read this.**

- **Status.** *Confirmed* means reproduced in the integration suite or seen in
  a run recorded below, or plainly visible in the code with no runtime
  assumption. *Suspected* means reasoned from the code and not run. Nothing in
  here is called a vulnerability unless it was reproduced.
- **Severity.** *High*: crashes the app, or loses, strands or deletes data, or
  lets a request act outside what the UI says. *Medium*: wrong or misleading
  results, or silent misbehaviour with a workaround. *Low*: drift,
  inconsistency, or a maintenance risk.
- **Tests.** Names in backquotes are tests in `test/integration/cases/`; every
  one of them passes against the baseline, which means it asserts today's
  behaviour, defect included. "Exploration" marks a one-off run whose output
  is quoted in the finding.

## Summary

| ID | Sev. | Status | Finding |
| --- | --- | --- | --- |
| A1 | High | Confirmed | A pull that fails on some files is reported as success |
| A2 | High | Confirmed | A failed `_lftp` rename is not reported; the pull then mirrors the wrong folder |
| A3 | High | Confirmed | The `_lftp` cleanup never returns dotfiles; a dry run strands them |
| A4 | High | Confirmed | Nothing reconciles a stranded `_lftp` after a crash or restart |
| A5 | Medium | Confirmed | Dry run renames the remote folder and runs chown/chmod |
| A6 | Medium | Confirmed | With Delete Target Files on, a nearly empty remote folder wipes the local one |
| A7 | Fact | Confirmed | On NFS a run cannot finish before the server has the data |
| A8 | Medium | Confirmed | The connection cooldown almost never starts |
| A9 | Medium | Confirmed | One wedged run halts every automatic sync |
| A10 | Medium | Confirmed | The run guard cannot see ssh processes of password-login profiles |
| A11 | Low | Confirmed | The wall-clock timer keeps running through the after-run cleanup |
| A12 | Low | Confirmed | The app reports idle before its after-run cleanup has exited |
| A13 | Fact | Confirmed | Only the active profile is ever scheduled |
| A14 | Medium | Confirmed | The push watcher is dropped if its folder is missing at save time, and never retried |
| A15 | Low | Confirmed | Each watcher push is followed by an empty one; scheduled runs are logged as manual |
| A16 | Low | Confirmed | `/api/status` and the WebSocket disagree about `startTime` |
| A17 | High | Confirmed | An unauthenticated WebSocket request kills the app when a password is set |
| A18 | High | Confirmed | The explorer follows symlinks out of the local job folder |
| A19 | Medium | Confirmed | Remote explorer paths are not confined to anything |
| A20 | Low | Confirmed | A `GET` on the local explorer creates directories |
| A21 | Low | Confirmed | Deleting `.` removes the job's local folder itself |
| A22 | Medium | Confirmed | One-off explorer transfers apply Delete Target Files |
| A23 | Medium | Confirmed | Any local folder is accepted, including `/` |
| A24 | High | Confirmed | Nothing checks that a local folder is a mounted share |
| A25 | Low | By design | Logout does not revoke the signed-in token |
| A26 | Medium | Confirmed | Every sync ends with a recursive chown/chmod that cannot be switched off |
| A27 | Medium | Confirmed | Host-key trust for password logins does not survive the container |
| A28 | None | Confirmed sound | lftp quoting of login, password and host |
| A29 | None | Confirmed sound | Secrets are masked in the API and the logs |
| A30 | Medium | Confirmed | Bytes and speed are the container's, not the job's; the throttle is per process |
| A31 | Fact | Confirmed | One pull held 30 ssh processes |
| A32 | Medium | Confirmed | The two script builders have drifted apart |
| A33 | Low | Confirmed | `summaryText` is an undeclared global; there is no strict mode |
| A34 | Medium | Confirmed | `getConfig()` re-reads, and can rewrite, `config.json` on every call |
| A35 | Fact | Confirmed | Shared mutable state is spread over a dozen module-level variables |
| A36 | Low | Suspected | `docker stop` mid-pull strands `_lftp` like a kill does |
| A37 | Low | Suspected | A profile switch during the stagger delay runs the wrong profile's job |
| A38 | High | Confirmed | On a hung mount, one request for an uncached path freezes the whole app |

## Sync correctness and data safety

### A1. A pull that fails on some files is reported as success — High, confirmed

`mirror` reports a file it could not transfer and still exits 0: `mirror:
Access failed: Permission denied (noperm.txt)` … `3 errors detected`, exit
code 0 (exploration). The app decides the outcome from the exit code only
(`server.js:2861` push, `3502` pull); the error lines go to the log and
nothing else. So the run ends `success` in the UI and in history, a
`syncSuccess` notification goes out (`2876`, `3514`), and no cooldown starts.
The files that failed were put back on the source by the cleanup and are
retried on the next run, so nothing is lost, but nobody is told.

Test: `failures and interruptions / a pull that cannot read one file reports
success`.

### A2. A failed `_lftp` rename is not reported; the pull then mirrors the wrong folder — High, confirmed

Every pull begins with `mv "<dir>" "<dir>_lftp"` (`server.js:3361`). When
`<dir>_lftp` already exists and is not empty, lftp prints `mv: Access failed:
Failure (/downloads/A)` and carries on with the next command, exiting 0
(exploration). The mirror that follows transfers whatever is in the old
`_lftp` folder, and the files that arrived in `<dir>` are left there. The run
is reported `success`.

Test: `failures and interruptions / killing the container mid-pull …` (pull #1
after the restart), `pull / with an excluded dotfile in the source …`.

### A3. The `_lftp` cleanup never returns dotfiles; a dry run strands them — High, confirmed

The cleanup moves leftovers back with `mmv "<dir>_lftp/*" "<dir>/"`
(`server.js:4715`), and lftp's `*` does not match dotfiles (exploration). The
`rmdir` on the next line then fails and `<dir>_lftp` stays, which is what
puts A2 in motion. Two ways to get there:

- **Any dry-run pull.** The dry run renames the folder (A5) and moves nothing,
  so every dotfile in the source is left in `_lftp`. The README recommends
  starting with a dry run (`README.md:52`) and says it changes nothing
  (`README.md:133`). Test: `pull / dry run: moves no file, but renames the
  remote folder, strands dotfiles in _lftp …`.
- **An excluded dotfile in the source.** `mirror` leaves it in `_lftp`, the
  cleanup cannot move it back, and from then on every pull is a no-op that
  reports success while new files pile up in the source. Test: `pull / with an
  excluded dotfile in the source, later runs report success and pull nothing`.

A same-name collision is handled safely (the leftover is not overwritten),
but leaves `_lftp` behind the same way (exploration).

Fixed in 0.5.2 (Step 0.5): the cleanup runs a second
`mmv "<dir>_lftp/.[!.]*" "<dir>/"` after the `*` one, and a dry-run pull no
longer renames the folder in the first place.

### A4. Nothing reconciles a stranded `_lftp` after a crash or restart — High, confirmed

`cleanupRemotePullDir` is called from one place, the lftp close handler
(`server.js:3462`). If the container dies mid-pull the handler never runs.
After a restart the app does nothing about it: status is `idle` with no last
run, and the container log never mentions `_lftp`, cleanup or an interrupted
run. The stranded file is recovered only when something new arrives in the
source folder, and then by the misfire in A2; while the source stays empty,
every pull is `success (skipped - empty)` and the file stays stranded.

Test: `failures and interruptions / killing the container mid-pull strands the
in-flight file in _lftp, and a restart neither notices nor repairs it`.

### A5. Dry run renames the remote folder and runs chown/chmod — Medium, confirmed

`syncDryRun` adds `--dry-run` to `mirror` (`server.js:2696`, `3336`) and to
nothing else. The pull still runs `mkdir -f`, `mv <dir> <dir>_lftp` and
`mkdir -f <dir>` on the remote (`3360-3362`), and both directions still run
`fixOwnershipAndPermissions` on the local folder afterwards (`2948-2964`,
`3568-3584`): a local file put there with mode `600` owned by root comes out
`664 99:100` after a "dry run".

Tests: `pull / dry run: …`, `push / dry run: moves nothing on either side`.

Fixed in 0.5.2 (Step 0.5): a dry-run pull mirrors the source folder itself,
and neither direction runs the ownership step after a dry run.

### A6. With Delete Target Files on, a nearly empty remote folder wipes the local one — Medium, confirmed

The pre-check is `cls -1 "<dir>"` (`server.js:3198`) and it passes whenever the
folder lists at least one entry. `cls -1` lists dotfiles and empty
directories (exploration), so a folder that was emptied but still contains an
empty subdirectory passes, the pull proceeds, and `mirror --delete`
(`3333-3334`) removes every local file that is not on the remote. Only with
`syncDelete` on, which is off by default.

Test: `pull / with Delete Target Files on, an emptied remote folder wipes the
local one`.

### A7. On NFS a run cannot finish before the server has the data — fact, confirmed

Writes to an NFS mount return from the client's page cache, but the `close()`
that ends each file blocks until that file has been flushed to the server.
That close is exactly where lftp stood when the server was cut off in the
wedge test: state `D`, waiting on `folio_wait_bit_common`. So a run that
reports success on an NFS target has had every file acknowledged by the
server. What the app cannot know, and the docs should not promise, is
anything about the NAS's own disks.

## Scheduling, cooldown and the run guard

### A8. The connection cooldown almost never starts — Medium, confirmed

`startConnectionCooldown()` is reached only from the main sync's exit
(`server.js:2879`, `3517`). A failure in the pre-check, which is where a wrong
password, a full disk on the remote or an unreachable host shows up, ends in
the skip path (`3221-3263`) without it. And because of A1 the main sync exits
0 for most of its failures too. The effect: with a wrong password, every
scheduled tick starts a new attempt, each one two failed logins (the pre-check
retries once after 15 s), about one attempt every 17 seconds, indefinitely.

Tests: `configuration and secrets / a wrong remote password is a check error
that does not start the connection cooldown …`, `scheduler and watcher / after
a failed connection the schedule keeps firing: the cooldown never starts`.

### A9. One wedged run halts every automatic sync — Medium, confirmed

`anySyncWedged()` (`server.js:2164`) gates both cron callbacks (`3722`,
`3745`), the push watcher (`3633`, `3677`) and the pending run (`2979`), and
`markWedged` stops the push watcher (`2229`). A pull stuck on one hung mount
therefore stops scheduled pushes to a different, healthy connection. Manual
starts of the other direction are still accepted. The wedge itself is real:
on the test host lftp blocked in state `D` (`folio_wait_bit_common`), ignored
SIGTERM and survived SIGKILL.

Test: `processes and the run guard / a pull into a hard NFS mount whose server
vanishes …`. This is the behaviour acceptance test 3 changes.

### A10. The run guard cannot see ssh processes of password-login profiles — Medium, confirmed

The tagged binaries `lftp-<workflow>` and `ssh-<workflow>` exist to let the
guard and the health check recognise a run's processes by name
(`server.js:237-263`). But `set sftp:connect-program` is only written when an
SSH key exists (`2651`, `3189`, `3301`). Without one, lftp starts plain `ssh`,
and those children are named `ssh`: observed during a pull. The guard matches
`ssh-${workflow}` (`2127`, `2273`), so for password-login profiles its "ssh
processes are alive with no lftp left" health reason can never fire, and an
orphaned ssh is found only while its lftp parent is still alive.

Explorer, test-connection and key-authorization processes are untagged by
design (`spawn('lftp')` at `3918`, `4105`, `4179`, `4248`, `5225`, `5295`,
`5534`; untagged `script` at `4349`, `4533`), so the guard does not see them
at all.

Tests: `failures and interruptions / killing the container mid-pull …` (asserts
the names), `file explorer / explorer transfers are not tagged …`.

### A11. The wall-clock timer keeps running through the after-run cleanup — Low, confirmed

`runStartedAt` is reset only on a tick that finds no process left
(`server.js:2297-2303`). Between the sync's exit and the cleanup's exit the
cleanup's lftp is still tagged `lftp-<workflow>` (`4678`), so the workflow
still counts as running, against its original start time
(`2294`, `2306-2312`). Seen once with a 1.8-second limit:

```
[Pull] Starting remote directory cleanup and file reversion...
[Watchdog] Pull sync has been running for over 0.03 minutes (SYNC_MAX_RUNTIME_MINUTES); stopping it.
[Pull] Remote directory cleanup failed (exit code: null ):
```

The watchdog killed the cleanup; whatever it had not moved back yet is left
in `_lftp` (A4). With the default 240-minute limit it needs a run that ends
within about a second of the limit, so it is rare; it is not automated
because it is a timing race.

Related: that cleanup failure goes to the container log only. The UI log and
the notifications never mention it (`4735-4741`).

### A12. The app reports idle before its after-run cleanup has exited — Low, confirmed

`pullState.isSyncing = false` (`server.js:3456`) comes before
`cleanupRemotePullDir` (`3462`). In that window the UI shows Idle, a Start
click gets `409 Previous pull sync is still running`, and a scheduled tick is
skipped rather than delayed. How long it lasts depends on what the cleanup
has to return: about 20 ms after a pull that left nothing behind, about
700 ms when 2,000 excluded files have to be moved back (measured).

Test: `failures and interruptions / a pull started right after the last one
reports idle is refused as still running`. It sends one start after another
until one is accepted and reports the count and the time.

### A13. Only the active profile is ever scheduled — design fact, confirmed

`setupScheduler()` reads the active profile once (`server.js:3703`) and builds
one cron entry per direction from it; at fire time the runner reads the active
profile again (`2566`, `3003`). Profiles that are not selected never run.
This is the root of the first goal in the brief.

Test: `scheduler and watcher / only the active profile is ever scheduled; the
others never run`. That scheduled runs happen with no browser connected is
`… / a scheduled pull runs and moves files with no browser connected`.

### A14. The push watcher is dropped if its folder is missing at save time, and never retried — Medium, confirmed

`setupPushWatcher()` returns after `console.error` when the folder does not
exist (`server.js:3644-3647`). It is called only from `setupScheduler()`, so
the watcher stays off until the next config save or a restart. The one line
goes to the container log; the UI log stays empty. On an unmounted share this
means watching silently stops from the moment the container starts before the
mount.

Test: `scheduler and watcher / a watch on a folder that does not exist yet is
dropped with one container-log line and never retried`.

### A15. Each watcher push is followed by an empty one; scheduled runs are logged as manual — Low, confirmed

A push removes the files it uploads; the `unlink` events re-trigger the
watcher (`server.js:3695-3697`), which after the 5 s debounce (`3691`) queues
a second push (`3686`). Each is a full connection burst for nothing. And every
run's first log line is hard-coded "started manually" (`2624`, `3061`), so the
logs cannot say what started a run.

Test: `scheduler and watcher / one new file in the watched push folder starts
two pushes`.

### A16. `/api/status` and the WebSocket disagree about `startTime` — Low, confirmed

The pre-check's skip and failure paths broadcast `startTime: null`
(`server.js:3135`, `3182`, `3258`) but never clear `pullState.startTime`;
`/api/status` and the WebSocket `init` message read the state (`5115`,
`6076`).

Test: `web sign-in and WebSocket / after a skipped pull, /api/status and the
WebSocket disagree about startTime`.

## HTTP surface

All of A17 to A25 need the UI to be reachable: either a signed-in session, or
no password set and a connection from a private address.

### A17. An unauthenticated WebSocket request kills the app when a password is set — High, confirmed

`parseCookie()` calls `decodeURIComponent()` on each cookie value with no
error handling (`server.js:1876`). On the WebSocket handshake it is called
from `verifyClient` (`36`), which `ws` runs synchronously inside the
`'upgrade'` event, and there is no `uncaughtException` handler. A value such
as `lftp_session=%E0%A4%A` throws `URIError: URI malformed` and Node exits.
Container log of the run:

```
URIError: URI malformed
    at decodeURIComponent (<anonymous>)
    at /app/server.js:1876:36
    at Array.forEach (<anonymous>)
    at parseCookie (/app/server.js:1874:29)
    at Object.verifyClient (/app/server.js:36:19)
    at WebSocketServer.handleUpgrade (…/ws/lib/websocket-server.js:335:22)
Node.js v24.22.3
```

Three things make it worse than a bad request. It needs no credentials. The
Origin check does not stop it, because a client that sends no `Origin` or
`Sec-Fetch-Site` header is treated as a non-browser client and allowed
(`1153-1167`). And it only works **with** a password set: without one the
handshake is accepted before `parseCookie` is reached. So the configuration
the README recommends is the one that is exposed. Any sync running at the time
loses its supervision: the lftp processes carry on unsupervised, the close
handler, the `_lftp` cleanup and the history entry never happen.

Controls that pass: the same cookie over plain HTTP is a 500, because Express
catches a throw from middleware (`3886`); with no password set the handshake
succeeds and the app stays up.

Tests: `web sign-in and WebSocket / a WebSocket handshake with a malformed
session cookie kills the app when a password is set`, `… / control: the same
malformed cookie is harmless without a password`.

The fix is a `try/catch` around the decode. It is not in Phase 0, which
changes no behaviour; it should be the first commit after review.

Fixed in 0.5.1 (Step 0.5).

### A18. The explorer follows symlinks out of the local job folder — High, confirmed

Local containment is `path.resolve()` followed by a string-prefix test
(`server.js:1139-1141`; used at `4788-4791`, `4867-4870`, `4907-4918`,
`5017-5020`, `4517`). Resolving a path does not follow symlinks, and
`fs.rm` (`4880`), `fs.rename` (`4927`), `fs.mkdirSync` (`4795`) and `fs.stat`
(`4815`) all follow one in an intermediate component. The test puts a symlink
to `/srv` inside `/local-pull/A` and deletes `elsewhere/victim/important.txt`
through it: the request answers `success` and `/srv/victim/important.txt` is
gone.

Such a symlink does not have to be created by hand. `mirror` copies a remote
symlink as a symlink; the test pulls one from the SFTP server and it arrives
in the job folder pointing at `/srv` on the local side. From then on the
explorer lists the target's contents as if they were the job's. Running as
root, as the image does, everything in the container is reachable.

Test: `file explorer / a symlink inside the local folder lets the explorer
list and delete outside it`.

### A19. Remote explorer paths are not confined to anything — Medium, confirmed

The five remote explorer endpoints pass `req.query.path` / `req.body.path`
straight to lftp (`server.js:4841`, `4936`, `4955`, `4980`, `5069`); only
`newName` is checked (`4894`, `4959`). Listing, `rm -r` (`4133`), `mv`
(`4207`) and `mkdir` (`4276`) run wherever the login can. That is what makes
the explorer useful, and it is a design choice, but nothing marks the
profile's own folders as special and there is no confirmation for a path
outside them. Quoting does not switch lftp's globbing off: `cls` and `mv`
expand a `*` in a quoted argument, `rm` does not (exploration).

Test: `file explorer / remote paths are not confined to the profile's folders`.

### A20. A `GET` on the local explorer creates directories — Low, confirmed

`GET /api/explorer/local` runs `fs.mkdirSync(resolvedPath, { recursive: true })`
when the path does not exist (`server.js:4793-4800`), on any depth, in dry
run too.

Test: `file explorer / listing a local folder that does not exist creates it,
even in dry run`.

### A21. Deleting `.` removes the job's local folder itself — Low, confirmed

`path.resolve(baseDir, '.')` is the base, which passes the containment test
(`server.js:4867-4870`), and `fs.rm` then removes the folder (`4880`).

Test: `file explorer / deleting '.' removes the job's local folder itself`.

### A22. One-off explorer transfers apply Delete Target Files — Medium, confirmed

`pushSingleItem` and `pullSingleItem` add `--delete` when the profile has it
on (`server.js:4420`, `4601`). Pulling one folder through the explorer then
deletes local files in it that are not on the remote. The comment says this is
for consistency with the sync.

Test: `file explorer / a folder pulled through the explorer applies Delete
Target Files`.

### A23. Any local folder is accepted, including `/` — Medium, confirmed

The validators check only that the four folders are non-empty
(`server.js:2489-2519`), and `/api/config` validates cron expressions only
(`5423-5439`). `/`, `~`, a path relative to `/app`, and a remote path with
`..` are all saved. A push from `/` would upload the container's filesystem
and then delete it; that was not run.

Test: `configuration and secrets / any local folder is accepted, including /
and relative paths`.

### A24. Nothing checks that a local folder is a mounted share — High for the owner's deployment, confirmed

No code looks at mounts, a sentinel file or free space before a run. With the
share absent the pull fills whatever is at the path: a directory on the host's
own disk when docker created the bind-mount target, or the container's own
filesystem when nothing is mounted. Both finish `success`. A share mounted
after the container started is invisible to it under docker's default
`rprivate` propagation, and visible with `rslave`.

Tests: `local disk / when the share is not mounted, the pull fills whatever is
at the mount point and nothing objects`, `… / with no mount at all, the pull
writes into the container itself`, `… / a share mounted after the container
started is invisible to it`, `… / the same late mount is visible with rslave
propagation`.

### A25. Logout does not revoke the signed-in token — Low, by design

Tokens are HMAC-signed and valid for 30 days (`server.js:1776-1802`); logout
only clears the browser's cookie (`6008`). Changing the password rotates the
secret and does revoke them (`5448`). Recorded so it is a decision rather than
an accident.

Test: `web sign-in and WebSocket / sign-in: wrong password is refused and rate
limited …`.

### A38. On a hung mount, one request for an uncached path freezes the whole app — High, confirmed

A hard NFS mount whose server is gone does not return from a filesystem call
until the server answers. Asynchronous calls only wait. A synchronous one
blocks Node's main thread, and with it every request, the health endpoint,
the run guard and every other job.

The test cuts the server off from a mount the app has just pulled into and
sends two explorer requests. The listing of the job folder, whose entries
the kernel still has cached, gets no answer, and health still answers `200`.
The listing of a path the kernel has never looked up goes through
`fs.existsSync()` (`server.js:4793`); after it health gets no answer either,
and the main thread is in state `D`. It recovers by itself when the server
is back.

Eleven synchronous calls touch a configured folder today: `fs.existsSync` on
the local folder after a run (`2948`, `3568`) and when the push watcher is
set up (`3644`); `fs.mkdirSync` for an explorer pull (`4522`); and in the
explorer's listing (`4793`, `4795`), delete (`4872`), rename (`4911`,
`4919`) and push (`5021`, `5028`). On a path a run has just used they are
served from the kernel's cache and return. On any path the kernel has not
seen, they block. In the wedge run of A9 the app stayed responsive only
because nothing asked for such a path.

Two more sets are synchronous and under `/config`, which the owner keeps on
local disk: the log append on every line of output (`1924`) and the log
trimming (`2383-2390`).

Scoping the stuck-process guard (A9) is worth nothing while this is true. It
is why plan commit 2.9 makes these calls asynchronous before it scopes
anything.

Test: `local disk / on a hung mount, one request for an uncached path freezes
the whole app`.

## Ownership, host keys and secrets

### A26. Every sync ends with a recursive chown/chmod that cannot be switched off — Medium, confirmed

`fixOwnershipAndPermissions` runs after every push and pull from the close
handler (`server.js:2945-2964`, `3565-3584`): after dry runs, after aborts,
with `PUID`/`PGID` from the environment only. Into a root-squashed export it
fails on every run (`chown: /local-pull/A: Operation not permitted`). On a
hung mount its `find` blocks for the length of the outage (seen in the wedge
run). Existing users depend on it, which is why decision 2 keeps it as a
per-job option rather than removing it.

Tests: `ownership step / chowns the synced folders to PUID:PGID after every
sync`, `… / runs after a push too, on the now-emptied local push folder`,
`local disk / into a root-squashed NFS export, files land as nobody and the
chown step fails on every run`.

### A27. Host-key trust for password logins does not survive the container — Medium, confirmed

- **Password login (no key in `/config`).** No `sftp:connect-program` is set,
  so lftp runs its default `ssh -a -x` with ssh's own defaults, and
  `set sftp:auto-confirm yes` (`server.js:2660`, `3193`, `3310`, and every
  explorer script) makes lftp answer ssh's "Are you sure you want to continue
  connecting?" with yes (seen with `lftp -d`). The accepted key is written to
  `/root/.ssh/known_hosts`, inside the container's writable layer and not
  under `/config`. After the container is recreated, a changed host key is
  accepted again without a word.
- **Key login.** `StrictHostKeyChecking=accept-new` with one `known_hosts`
  (`136-140`, `2652`): the first connection to a host is trusted on sight and
  later changes are refused, for every profile alike. One key (`/config/id_rsa`)
  serves every profile.

The brief's lead is confirmed in that form: trust on first use everywhere, one
global key, and for password logins no memory of the key across restarts.

### A28. lftp quoting of login, password and host — confirmed sound

`escapeLftpArg` (`server.js:1072-1077`) strips line breaks and escapes `\` and
`"`; `sanitizeLftpHost` (`1255-1258`) keeps only `[A-Za-z0-9.\-:_\[\]]`; port
and the tuning numbers go through `parseInt`. Fifteen accounts whose passwords
contain `;`, `|`, `$()`, backticks, `&&`, `#`, `!`, `*?[]`, `~`, `$HOME`, `"` +
`\`, `>`, `&`, spaces and non-ASCII characters each signed in through the
app's own escaping, under `cmd:interactive yes` and the `script` pty, and none
left a file behind.

Tests: `lftp quoting / signing in with passwords full of metacharacters works
and injects nothing`, `… / a host name keeps only what a hostname can
contain`, `… / an argument keeps every character, escaped, except line
breaks`.

### A29. Secrets are masked in the API and the logs — confirmed sound

The SFTP password, the MFA secret and the channel credentials leave the server
only as `••••••••` (`server.js:1574-1641`); `sessionSecret` and `authPass` are
never sent (`1626`) and cannot be set from the client (`5377-5378`). lftp
echoes each command it runs, `open -u "login,password"` included, and the
handlers mask the password before logging or broadcasting (`1279-1287`,
`2753`, `3395`). A saved password is only ever handed to the host it was
saved for (`1711-1722`). The lftp script for a pty run goes to a `0600` temp
file, never to argv (`1093-1113`).

Tests: `configuration and secrets / the SFTP password is masked in the API and
absent from every log`, `lftp scripts / … with an SSH key …` (the password in
the `[DEBUG]` block is the mask).

One gap, low and not a leak as tested: `[Explorer] lftp stderr output:`
(`3966`) and `[Pull] Remote directory cleanup failed …` (`4736`) print lftp's
stderr without passing it through `maskSecrets`, to the container log. No
password appeared there in the failure paths that were run.

## Reporting

### A30. Bytes and speed are the container's, not the job's; the throttle is per process — Medium, confirmed

`getNetworkBytes()` sums `/proc/net/dev` for every interface but `lo`
(`server.js:302-325`). `useNetworkStats` is on whenever those counters are
non-zero at boot (`328-338`), which in docker is always. From then on history
bytes are the counter delta (`2830-2843`, `3473-3486`) and the live speed is
too (`340-368`), for everything the container sends or receives. A pull of
32 MiB, which lftp accounted as 33,594,444 bytes, was recorded as
139,402,096. With several jobs in one container the numbers would mix as well.
`net:limit-total-rate` (`2678`, `3324`) applies to each lftp process, so N
concurrent jobs get N times the configured limit.

Test: `processes and the run guard / a pull holds up to nsegment x nfile ssh
processes at once` (prints both figures).

### A31. One pull held 30 ssh processes — fact, confirmed

`nsegment × nfile` per run, 16 × 2 by default; the measured peak was 30.
Input for the ssh cap and the per-connection limit.

Test: as A30.

### A32. The two script builders have drifted apart — Medium, confirmed

The push script sets `net:timeout 30`, `net:max-retries 3` and the reconnect
interval (`server.js:2669-2672`); the pull script sets none of them
(`3305-3319`), so its retries are unbounded until the watchdog stops it. The
key-login push passes `ConnectTimeout` and `ServerAlive*` to ssh (`2652`); the
key-login pull does not (`3302`). The same option block is assembled in five
places: `2650-2724`, `3000-3366`, `4379-4445`, `4563-4624`, and the pre-check
at `3188-3199`.

Evidence: `test/integration/snapshots/*.txt`.

## Code health

### A33. `summaryText` is an undeclared global; there is no strict mode — Low, confirmed

Assigned without a declaration at `server.js:2900`, `2916`, `3527`, `3554`;
the file has no `'use strict'` (the brief's lead). It works because the
assignment lands on the global object, and both branches assign before use.
It throws under strict mode or as an ES module, so it has to go before the
module split.

### A34. `getConfig()` re-reads, and can rewrite, `config.json` on every call — Medium, confirmed

`server.js:1434-1537`: `readFileSync` and `JSON.parse` on every call, and a
`writeFileSync` when it decides the config needs migrating (no
`sessionSecret`, no profiles). It is called on every WebSocket handshake
(`30`), every request through `requireAuth` (`3843`), every token check
(`1788`), every notification (`950`), every explorer helper, both runners, and
`/api/status`, which reaches it about seven times through `getActiveConfig()`
and `getAverageSpeed30Days()`. A `config.json` that does not parse yields
`defaultConfig`, which has no `sessionSecret`, so sign-in throws on the HMAC
(`1780`) and the next call reads the file again. The merge also leaves
`defaultConfig`'s folder names at the top level of the saved config (`1440`),
which the UI has to know to ignore (`public/app.js:2046`).

### A35. Shared mutable state is spread over a dozen module-level variables — design fact, confirmed

`pushState` and `pullState` (`server.js:273-294`), with fields added on the
way (`spawnFailed` `2564`, `timedOut` `2321`); `runGuard` (`2076`);
`lastSyncSpawnAt` (`694`); `connectionCooldownUntil` (`598`);
`explorerJobs`, `explorerActive`, `explorerAbortRequested` (`535-559`);
`pendingRun` (`3686`); the transfer maps (`377-380`); the speed ticker and its
counters (`297-300`); `lastRunGuardBroadcast` and `healthState` (`2257-2258`);
`lastUsedTotpStep` (`1868`); the cron and watcher handles (`583-586`). Each
runner's close handler also closes over the `config` object captured at start
(`2566`, `3003`) while the scheduler may have been rebuilt since.

The field names are inverted as the brief says: a pull reads `remotePushDir`
(`3073`, `2512`), a push reads `remotePullDir` (`2687`, `2499`).

### A36. `docker stop` mid-pull strands `_lftp` like a kill does — Low, suspected

There is no `SIGTERM` handler (no `process.on` anywhere in `server.js`), and
`script` is spawned detached (`2630`, `3287`), so Node's default on `SIGTERM`
ends the process without the close handler. Only `docker kill` was run (A4).

### A37. A profile switch during the stagger delay runs the wrong profile's job — Low, suspected

`startStaggered()` defers the start by up to 45 s with a bare function
reference (`server.js:696-706`); the runner then reads whichever profile is
active at that later moment. Switching profiles rebuilds the schedule but
cannot cancel the pending timeout. Not reproduced.

## End-to-end traces

Line numbers are in `server.js`.

### Scheduled pull

1. `setupScheduler()` (`3702`) runs at boot (`3765`), on every config save
   (`5453`) and on every profile switch (`5506`). It reads the active profile
   once (`3703`), stops both cron jobs, and registers the pull callback when
   `pullEnabled && pullCronEnabled` and the expression validates (`3738`).
2. At the tick the callback gives up if the pull is in cooldown (`3741`) or
   anything is wedged (`3745`), otherwise `startStaggered('pull', runPullSync)`
   (`3750`), which may wait up to 45 s for the other direction's connection
   burst (`696-706`).
3. `runPullSync()` (`2991`) returns if already syncing, or if
   `syncBlockReason('pull')` finds a wedge or live tagged processes (`2180`).
   It then reads the active profile **again** (`3003`) and validates four
   non-empty strings (`2505`).
4. State goes to running (`3034-3037`), the guard timer starts (`2204`), and
   the log gets "Pull Sync started manually at" (`3061`).
5. Pre-check: a bare `lftp-pull` (`3084`) gets its script on stdin
   (`3188-3199`), one `cls -1`. It has 30 s (`3099`) and one retry after 15 s
   (`3087-3097`). A failed or empty listing ends the run as `success (skipped
   - empty)` or `failed (check error)` with no cooldown (`3221-3263`).
6. `startMainPullSync` (`3284`) spawns `script` detached (`3287`) and feeds it
   `mkdir -f`, `mv <dir> <dir>_lftp`, `mkdir -f <dir>`, `mirror -c -v --Move`,
   `wait all`, `quit` (`3359-3366`) through a `0600` temp file (`1093`).
7. Output is appended to `pull-sync.log` and broadcast as it arrives
   (`3391-3446`).
8. On close (`3449`) the state goes idle (`3456-3459`), **then** the remote
   cleanup runs (`3462`, `4675`), then the outcome is taken from the exit code
   (`3502`), cooldown and notification follow (`3504-3519`), history is
   rewritten if anything transferred (`3534-3552`), the local folder is chowned
   (`3565-3584`), and status and history are broadcast.

### Scheduled push

Steps 1 to 2 as above with the push callback (`3715-3728`). `runPushSync()`
(`2554`) has no pre-check: it spawns `script` (`2630`) and runs `mkdir -f`
and `mirror -R -c -v --Remove-source-files <local>/ <remote>` (`2719-2724`).
On close (`2807`): outcome, history, chown of the local push folder
(`2945-2964`), then a queued watcher run if one was requested (`2973-2987`).

### Manual run

`POST /api/sync/start/:workflow` (`5605`): `400` if paused or already
syncing, `409` if `syncBlockReason` refuses (`5614`), otherwise
`setTimeout(runXSync, 0)`. A manual start is not gated by the cooldown or by
a wedge.

### Explorer transfer (pull one item)

`POST /api/explorer/remote/pull` (`5068`) calls `pullSingleItem` (`4486`). A
file in dry run returns `{ dryRun: true }` without connecting (`4500`). The
destination is `path.join(localPullDir, itemName)` behind a prefix test
(`4515-4519`); `mkdirSync` (`4522`); `script` is spawned untagged (`4533`),
the job is registered (`4536`), 5-minute timeout (`4546`); `pget` or `mirror`
(`4616-4619`); on close the pulled item is chowned (`4658`). The endpoint
logs and notifies (`5080-5103`). Pause, resume and abort for these jobs are
`POST /api/explorer/transfer/:workflow/:action` (`5824`), which signals the
job's descendant tree.

### Pause

`POST /api/sync/pause/pull` (`5680`): `SIGSTOP` to every descendant of the
`script` process (`5720`), found by walking `/proc` (`1947`), status
`paused`. The guard stops counting paused time (`2308`, `2311`) and the
transfer list is not aged out while paused (`511`).

### Resume

`resumeSyncProcessTree` (`1997`) sends `SIGCONT` to the tree, then again after
300 ms because `script` can stop itself once more; status `running`.

### Stop

`killSyncProcessTree` (`2007`): mark `abortedByUser`; collect descendants of
`script` plus name-matched tagged processes (`2018-2021`); `SIGCONT` if
paused, then `SIGTERM`, then `SIGKILL` after 5 s (`2026-2030`). `script`
exits 0 on `SIGTERM`, so the close handler relies on the flag: status
`aborted`, no notification, no cooldown, no history entry (`2852-2886`,
`3493-3524`). For a pull the remote cleanup still runs (`3462`), so files not
yet downloaded go back to the source, and the partial download stays behind as
`<name>.lftp`.

### The run guard's stuck-process path

`runGuardTick` every 5 s (`2354`): read `/proc` (`2081`), collect the
workflow's processes by name, tracked pid and descent (`2117`). If nothing is
syncing and nothing is alive, reset (`2297-2303`). Otherwise, once
`SYNC_MAX_RUNTIME_MS` has passed: `overdue`, `SIGTERM`, with `abortedByUser`
and `timedOut` set so the close handler reports it (`2319-2325`); 15 s later
`SIGKILL` (`2327-2331`); 30 s after that, anything left in state `D` makes the
workflow wedged (`2332-2340`, `2223`): the wrapper's streams are released, the
push watcher is stopped, a `syncStuck` notification goes out, and
`updateHealth` (`2260`) turns `/api/health` into `503`. It clears by itself
when the process exits (`2298`) or through `POST /api/sync/reset-guard/:workflow`
(`5639`, `2359`), which only stops counting the processes.

Tests: `processes and the run guard / the wall-clock watchdog stops a pull that
runs too long and reports it as failed`, `… / a pull into a hard NFS mount
whose server vanishes …`, `failures and interruptions / pause …`, `…
stopping a pull from the UI …`.

## Checked and found sound

Beyond A28 and A29:

- **Cross-site requests.** A `POST` or a WebSocket handshake with a foreign
  `Origin` is refused with `403`, and so is a handshake with `Sec-Fetch-Site:
  cross-site`. Test: `web sign-in and WebSocket / cross-site requests and
  handshakes are refused`.
- **Sign-in.** Wrong password `401`; the limiter answers `429` after ten
  attempts; the cookie opens HTTP and WebSocket. Test: `… / sign-in: wrong
  password is refused and rate limited …`.
- **Child processes.** Every `spawn` and `execFile` takes an argument array.
  The one shell string is the constant `script -c 'stty …; exec lftp'`
  (`267`, `1083`).
- **Temp-file downloads.** While a pull runs, partial data exists only as
  `<name>.lftp`; nothing under a final name was ever incomplete. Tests:
  `pull / moves files to the local folder …`, `failures and interruptions /
  stopping a pull …`, `… / pause …`.
- **Ownership step itself.** `chown -h` and a chmod that skips symlinks
  (`1345-1357`); `test/fix-permissions.js` passes unchanged.
- **tini as PID 1.** During the wedge, ssh children of the stuck lftp were
  reparented and reaped once it exited.

## Not covered

- **NFSv4 ID mapping.** The harness mounts version 3; inside the Docker
  Desktop VM a version 4 mount stalls for about 100 s on its first write
  because the kernel's id-mapping upcall has no `nfsidmap` to answer it. The
  brief's "check NFSv4 ID mapping" has to be done on the real NAS.
- **The suite on GitHub Actions.** The workflow is added and its YAML parses;
  it has not run there. Whether the runner's host can load `nfsd` is unverified;
  if it cannot, the NFS tests skip with a reason.
- **Key login end to end.** The key variants of the lftp scripts are
  snapshotted, but generate/authorize, the tagged `ssh-<workflow>` path and
  the refusal of a changed host key were not run.
- **`docker stop` mid-pull** (A36), **the profile switch during the stagger
  delay** (A37) and **the watchdog killing the cleanup** (A11) are recorded
  from code or from single observations, not from a test.
- **MFA sign-in, the notification senders, and a push watcher on an NFS
  mount** were not exercised.
- **Per-job speed attribution** is shown through bytes only (A30).
