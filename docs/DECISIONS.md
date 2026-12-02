# Decisions

The owner has made these. They are settled: later phases work inside them
and do not re-open them. Each entry records the decision, then what Phase 0
established that later phases have to account for. Evidence is in
[AUDIT.md](AUDIT.md); the work that follows is in
[REFACTOR_PLAN.md](REFACTOR_PLAN.md).

## 1. Upstream: this fork diverges

**Decision.** This fork diverges from cj0r/lftp-sync-manager and its changes
will not be merged upstream. Upstream compatibility does not constrain the
file layout, the config schema or naming. Upstream fixes may still be ported
by hand.

**Branch point.** The fork branched from upstream commit `7479d52`
("Merge pull request #40 from cj0r/pull-precheck-retry", 2026-11-17, the
2.6.3 line). Two commits by the fork's owner come after it on the branch
(`95b9aa2`, `52dc4db`: the web UI redesign). To port an upstream fix, diff
against `7479d52`.

**Renamed to SyncHarbor (2026-12-02).** The project diverged far enough that
it was renamed and published as a new repository,
[MiddlePathLabs/SyncHarbor](https://github.com/MiddlePathLabs/SyncHarbor),
starting from a single initial commit. The fork's full history (Phase 0 to
Phase 4) is not part of this repository; the owner keeps it in a private
archive, and the commit ids in these documents refer to it. Upstream's own
history is in cj0r/lftp-sync-manager. The image is `ghcr.io/middlepathlabs/syncharbor`, on the GitHub Container Registry. Upstream's
copyright and the GPL-3.0 notice are kept in `LICENSE`, `NOTICE` and the
README's credits.

**From Phase 0.**

- Nothing in the harness or the plan depends on upstream's layout. The only
  upstream artifacts that still point at the original project are the image
  names, OCI labels and the release workflow (`release.yml` is gated on
  `github.repository == 'cj0r/lftp-sync-manager-private'` and so never runs on
  this fork). Re-pointing them is Phase 4.
- Upstream's README roadmap lists "SQLite history and analytics (2.7.0)".
  It is not adopted here; see decision 3.
- Upstream's `CONTRIBUTING.md` and `public-release.yml` describe a private
  development repository and a public mirror that this fork does not have.

## 2. Ownership: the app runs as `PUID:PGID`

**Decision.**

- The container starts as root, prepares `/config` and the SSH key files,
  then switches to `PUID:PGID` (numeric) before starting Node. lftp and ssh
  inherit that user, so new files have the right owner from the start.
- `UMASK` defaults to `002`. The `PUID:PGID` default stays 99:100, and the
  docs say to set it to the export owner on NFS.
- "Fix ownership after sync" becomes a per-job option. It is on for migrated
  jobs and off for new ones. When the process cannot chown (non-root, or
  root-squashed NFS), the job's settings say so instead of logging a failure
  on every run.
- Fully non-root (`user:` set in Compose) is supported: skip the setup that
  needs root and fail clearly if `/config` is not writable.

**From Phase 0.**

- The root-squash problem is reproduced: with the app as root, a pull into a
  root-squashed export succeeds but every file lands owned by `nobody`
  (65534), and the unconditional chown step fails on every run with
  "Operation not permitted" (test: `local disk / into a root-squashed NFS
  export`). Today `PUID`/`PGID` only feed that chown (`server.js:2945`,
  `3565`); the process always runs as root.
- The chown step runs after **every** sync, including pushes, dry runs and
  aborted runs, and it walks the whole local folder with `find`
  (`server.js:2948`, `3568`). On NFS its `find` blocks for as long as the
  server is away. The per-job switch and the non-root path are what take it
  out of the default path.
- Setup that needs root today: `fs.chmodSync(CONFIG_FILE, 0o600)` on boot
  (`server.js:108`), the `/run/lftp` private copies with `0600`/`0700`
  (`server.js:153`), the run-tag symlinks under `/run/lftp/bin`
  (`server.js:237`), and `ssh-keygen` writing `/config/id_rsa`
  (`server.js:5162`). Each needs a non-root answer; `/run` is writable only by
  root, so the runtime directory moves (an `XDG_RUNTIME_DIR`-style path or a
  tmpfs `/run/lftp` with the right owner).
- The image's `ssh` reads `~/.ssh/known_hosts` under `HOME=/root`. After the
  switch it must be told where its files are, in the `sftp:connect-program`
  for key logins (`server.js:2652`) and through `HOME` or `-F` for password
  logins, which today rely on that root home (finding A27).

## 3. Storage: JSON files on local disk, no SQLite

**Decision.**

- `config.json` holds connections and jobs. It is cached in memory and saved
  atomically (write a temp file, fsync, rename).
- `history.jsonl` gets one line appended per run, with a count or age limit
  applied at startup and daily.
- Each job gets its own log file with the same trimming.
- The original `config.json` and `history.json` are backed up before anything
  is migrated.

**From Phase 0.**

- There is no config cache today: `getConfig()` reads and parses
  `config.json` on every call and may rewrite it (`server.js:1434`), and
  `saveConfig()` is a plain `writeFileSync` (`server.js:1733`). One
  `/api/status` request performs about seven synchronous reads.
- History is one JSON array rewritten in full on every run that transferred
  bytes, capped at 50 entries (`server.js:2907`, `3546`). Runs that moved
  nothing, were skipped or were aborted are never recorded.
- Logs are two files (`push-sync.log`, `pull-sync.log`), appended
  synchronously from the data handlers (`server.js:2754`) and trimmed by
  rewriting the whole file (`server.js:2380`). There is no per-job log.
- A read whose JSON does not parse returns `defaultConfig`, which has no
  `sessionSecret`; sign-in then throws on `HMAC` with an undefined key
  (`server.js:1535`, `1780`). The cache and the atomic save replace this path.
- Upstream's roadmap item "SQLite history and analytics" is dropped.

## 4. Notifications: channels belong to the connection

**Decision.** Each connection has its own channels. A notification names the
job it is about. Migration moves each profile's channels onto the connection
made from it.

**From Phase 0.**

- Channels are already stored per profile (`profile.notifications.channels`)
  and the senders are plain functions keyed by type (`server.js:931`), so the
  move is a schema change, not a rewrite.
- Dispatch reads the **active** profile at send time (`dispatchNotification`,
  `server.js:950`), so today an event about one profile can be delivered
  through whichever profile is selected. Keying by connection ID removes that.
- `authAlert` is a global event with no natural connection. It goes to a
  global list of channels, decided at the Phase 0 review (section 5).
- A failed pre-check sends `syncFailure` (`server.js:3235`) but a skipped-empty
  run sends nothing; a run that fails on one file sends `syncSuccess` because
  the exit code is 0 (finding A1). What "failure" means has to be fixed before
  notifications can be trusted to mean the same thing per job.

## 5. Decisions made at the Phase 0 review (2026-11-30)

The owner approved the recommendations made with the audit. These settle the
questions the plan had left open; the plan says which commit carries each.

- **Step 0.5 runs before Phase 1.** The unauthenticated WebSocket crash (A17)
  and the dry-run stranding of remote dotfiles (A3, A5) are fixed on the
  current code first, because Phase 1 has to be behaviour-neutral and they
  are poor things to carry through it. The one-line stopgap for A1 is not
  adopted: that waits for the outcome model in Phase 2.
- **The crash fix ships as a release ahead of the refactor.** The release is
  the owner's to trigger. It pushes a tag and publishes an image, the fork's
  release workflow still points at upstream until Phase 4, and the image name
  is not decided yet.
- **Pull retries are bounded.** Phase 1 commit 1.4 gives the pull script the
  push script's timeouts and retry limits, a behaviour change inside an
  otherwise neutral phase, approved as such.
- **A run that failed on some files is `failed`**, with the category
  `partial` and a count of the files that did not transfer. There is no
  separate "partial" outcome.
- **Sign-in alerts go to a global list of channels.** A failed sign-in is not
  about any connection. Migration copies the channels of the profile that was
  active into that list, which is where those alerts went before.

## 6. Phase 3.3 remote listing gate (2026-12-01)

**Decision.** A push-move job whose remote destination is verifiably empty or
missing gets a first copy run: it uploads without removing local source files
or applying `--delete`. A later run may use normal move behavior only after
two stable listings show a nonempty destination. A failed or inconsistent
listing blocks destructive behavior. For pulls, a stable listing with no
non-dot regular files is empty; it must not move the remote source or use
`--delete` against local files. Dotfiles and empty directories alone count as
empty.

The gate requires both LFTP processes to exit with numeric status 0 and no
listing error on stderr. It disables the directory cache, compares every path
and directory marker from two recursive reads, then checks long listings for
every parent directory so the metadata covers the same names and types.
Trailing slashes are removed consistently. For a relative configured remote
root, the gate keeps that normalized relative root and any leading `..`
segments. Listed descendants must stay beneath the root and may not add `.` or
`..` path components. Captured LFTP output may remain relative.
Symlinks are not regular files, and a child beneath a non-directory entry
makes the listing ambiguous. The gate's guarantee covers stable paths and
entry types; content and hashes are outside this check. A missing push
destination qualifies for the first-copy exception only when both reads
independently report `No such file` for that exact path, with no partial path
output.

**From the Phase 3.3 review.** The existing push-move characterization starts
with an absent `/downloads/inbox` and expects a successful first upload. The
plan's general empty-listing rule therefore needs a narrow push-move
first-copy case to preserve that supported workflow without deleting either
side on the first run.
