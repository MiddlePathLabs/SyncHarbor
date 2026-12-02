# SyncHarbor

[![Release](https://img.shields.io/github/v/release/MiddlePathLabs/SyncHarbor?style=flat-square&cacheSeconds=86400)](https://github.com/MiddlePathLabs/SyncHarbor/releases)
[![Container image](https://img.shields.io/badge/image-ghcr.io-blue?style=flat-square&logo=github)](https://github.com/MiddlePathLabs/SyncHarbor/pkgs/container/syncharbor)
[![License: GPL-3.0](https://img.shields.io/badge/license-GPL--3.0-blue?style=flat-square)](LICENSE)

SyncHarbor moves files between an SFTP or FTPS server and your NAS with `lftp`'s segmented, parallel transfers. Each transfer is a **job**: one folder pair on one connection, downloading or uploading, on its own cron schedule or the moment a file lands. One container runs as many jobs as you like, with or without a browser open, and a web UI shows their status, live progress, logs and a two-pane file explorer.

![The dashboard: the job list with each job's status and schedule, a download in progress, and the speed history](docs/screenshots/dashboard.png)

> [!WARNING]
> This software is provided **as is, with no warranty, and is used entirely at your own risk**. It transfers and, depending on your settings, **permanently deletes files** on both your local machine and the remote host. Test with **Dry run mode** first and keep backups of anything irreplaceable. Read [Security](#security) and the [Disclaimer](#disclaimer) before deploying.

## Features

- Jobs: several download (pull) and upload (push) jobs, on one connection or several, each with its own folders, schedule, filters and behaviour. Jobs run independently, with no browser open; editing or failing one leaves the others alone.
- Jobs **copy** files and leave the source alone unless you turn on **Move files** for a job (see [Jobs](#jobs)).
- Downloads use `lftp`'s segmented transfers (`nsegment`) and parallel file queues (`nfile`), with automatic reconnects and resumable temp files, so an interrupted download never appears under its final name.
- Uploads on a cron schedule or the moment a file lands in the job's local folder. The folder watcher skips files your exclude filters match, so partial downloads (`*.part`, `*.!qB`) never start a run, and it stays off on NFS, which can't report other clients' changes.
- A run queue with a per-connection limit (one run at a time by default), an optional global limit and an optional cap on ssh processes. A run whose folders overlap a running job's waits for it.
- Storage checks before every run: the local folder must exist, be writable and have free space, and an optional sentinel file proves a network share is really mounted, so nothing is written to the disk underneath.
- Per-connection SSH keys and confirmed host keys: generate a key pair and install it on the server from the web UI, after which the stored password is deleted.
- A file explorer with a local and a remote pane, pointed at a job's folders: push or pull one file or folder on demand, multi-select for batch push, pull and delete, sort, filter and rename. Transfers show live progress, speed and ETA, and can be paused, resumed or aborted.
- Pause a running job in place and resume it later, or abort it. Pausing also holds off that job's schedule.
- Backs off for 30 minutes after a connection, sign-in or remote failure instead of hammering a rate-limited or soft-banned host. The backoff applies only to that connection's scheduled runs; starting a job by hand still works.
- Notifications to Discord, Telegram, Gotify, ntfy or any JSON webhook on run success or failure, file explorer transfers, a cooldown starting, a stuck run, or a failed sign-in. Channels are set per connection, name the job they are about, and each has its own event toggles and a Test button.
- One log per job, filtered down to what matters, with a one-click switch to the full `lftp` output. Passwords are masked everywhere, and a redacted download also hides host and username so a log is safe to share.
- Bandwidth limits per job, always on or on a time-of-day and day-of-week schedule.
- Include and exclude glob filters, true mirroring (delete on the destination), dry runs, ignore modification time, and only-missing-files.
- Runs as your `PUID:PGID`, so files are written with the right owner from the start, NFS root squash included.
- Password sign-in with optional two-factor codes (any authenticator app) and rate-limited attempts.
- Installable as an app (PWA) on desktop and mobile. Runs on Unraid or any Docker host.

## Screenshots

| | |
|---|---|
| ![The file explorer: local and remote panes side by side](docs/screenshots/file-explorer.png) | ![Live logs of a running sync](docs/screenshots/live-logs.png) |
| **File explorer.** A job's local and remote folders side by side. Push or pull one item, or a whole selection. | **Live logs.** Each job's own log, with the full `lftp` output one click away. |
| ![The job editor for a download job](docs/screenshots/job-editor.png) | ![Connection settings](docs/screenshots/settings-connection.png) |
| **Job editor.** Folders, schedule, filters and behaviour for one job. | **Connection settings.** Host, credentials, SSH key and confirmed host key, per connection. |
| ![Transfer tuning, notifications and web security settings](docs/screenshots/settings-security.png) | ![The sign-in page](docs/screenshots/login.png) |
| **Tuning and security.** Transfer tuning, notification channels, and password and two-factor sign-in. | **Sign-in.** Once a password is set. |

## Quick start (Docker)

1. Get [compose.yaml](compose.yaml) and change the three `/path/to/...` host folders to your own:
   ```bash
   mkdir syncharbor && cd syncharbor
   curl -fsSLO https://raw.githubusercontent.com/MiddlePathLabs/SyncHarbor/main/compose.yaml
   ```
2. Start it:
   ```bash
   docker compose up -d
   ```
   This pulls `ghcr.io/middlepathlabs/syncharbor:latest` from the [GitHub Container Registry](https://github.com/MiddlePathLabs/SyncHarbor/pkgs/container/syncharbor), built for `linux/amd64` and `linux/arm64`.
3. Open `http://<host>:9342` from your local network. Until a password is set, the web UI only opens from the local network (see [Sign-in](#sign-in)), so set one first under **Settings → Web security and authentication**.
4. Set up a connection and add a job (see [Setting it up](#setting-it-up)). Run it once with **Dry run mode** on, then for real.

Or with `docker run`:

```bash
docker run -d \
  --name=syncharbor \
  --init \
  --security-opt no-new-privileges:true \
  -p 9342:9342 \
  -v /path/to/appdata/config:/config \
  -v /path/to/local/upload:/local-push \
  -v /path/to/local/download:/local-pull \
  --restart unless-stopped \
  ghcr.io/middlepathlabs/syncharbor:latest
```

The image has a Docker health check, so Unraid, Portainer, Dockge and `docker ps` show the container as healthy while the web UI answers and no sync is stuck (see [Stuck syncs](#stuck-syncs)).

**Optional: process limit.** Nothing extra is needed for the app to work: runs queue instead of piling up, and `sshProcessCap` (see [Several jobs at once](#several-jobs-at-once)) bounds the ssh processes of all running jobs together. If you want a hard cap as well, set `pids_limit` (compose) or `--pids-limit` (Unraid **Extra Parameters**). Each running job holds about **Segments × Parallel files** ssh processes (32 with the defaults), so allow that for each job that may run at once, plus about 30, for example 256 for a few jobs.

**Updating:** `docker compose pull && docker compose up -d` (or your manager's update button). The `/config` folder carries over.

### Building from source

```bash
git clone https://github.com/MiddlePathLabs/SyncHarbor.git && cd SyncHarbor
docker build -t ghcr.io/middlepathlabs/syncharbor:latest .
docker compose up -d
```

### Folders

| Container path | Example host path | What it holds |
| :--- | :--- | :--- |
| `/config` | `/mnt/user/appdata/syncharbor` | `config.json`, each connection's SSH key and known host keys (`ssh/<connection>/`), transfer history and each job's log (`logs/<job>.log`). |
| `/local-push` | `/mnt/user/share/upload` | The local folders of upload jobs, for example `/local-push/outbox`. |
| `/local-pull` | `/mnt/user/share/download` | The local folders of download jobs, for example `/local-pull/Movies`. |

A job's local folder has to sit under one of these two roots, and the app refuses anything that would escape them through `..` or a symlink. To use other container paths, list them in `allowedLocalRoots` in `config.json` (see [Unraid and NFS storage](docs/UNRAID_NFS.md)).

For NFS-backed folders, read [Unraid and NFS storage](docs/UNRAID_NFS.md) before configuring mount order, bind propagation, or ownership.

### Environment variables

| Variable | Default | What it does |
| :--- | :--- | :--- |
| `PORT` | `9342` | Port the web UI listens on inside the container. |
| `CONFIG_DIR` | `/config` | Where settings, keys, history and logs are kept. |
| `PUID` / `PGID` | `99` / `100` | The numeric user and group the app, `lftp` and `ssh` run as, so new files get this owner. `99:100` is Unraid's `nobody:users`; on NFS, set the export's owner. |
| `UMASK` | `002` | Permissions for new files and folders: `002` gives `664` and `775`. |
| `TRUST_PROXY` | `loopback, linklocal, uniquelocal` | Which reverse proxies may set `X-Forwarded-For` and `X-Forwarded-Proto`. See [Reverse proxy](#reverse-proxy). |
| `ALLOWED_HOSTS` | *(empty)* | Without a password, the web UI only answers to IP addresses, `localhost`, single-label names (`tower`) and `.local`, `.lan`, `.home.arpa` or `.internal` names, which keeps a DNS rebinding page out. List any other names you open it by, comma-separated; `.example.com` allows every name under it. |
| `ALLOW_REMOTE_WITHOUT_AUTH` | `false` | `true` lets the web UI open from outside the local network without a password. Only for setups where something in front of it already handles sign-in. |
| `LOCAL_PULL_SENTINEL` / `LOCAL_PUSH_SENTINEL` | *(not set)* | A file that must exist under `/local-pull` (or `/local-push`) before a run, for example `.nfs-ready`, so a network share that isn't mounted blocks the run instead of filling the disk underneath. Written into `allowedLocalRoots` in `config.json` at every start. Not set leaves `config.json` alone; set but empty clears the sentinel. See [docs/UNRAID_NFS.md](docs/UNRAID_NFS.md). |
| `SYNC_MAX_RUNTIME_MINUTES` | `240` | A push or pull still running after this many minutes is stopped, and flagged as wedged if it can't be. Set it well above your longest normal sync. `0` turns the limit off. See [Stuck syncs](#stuck-syncs). |

## Setting it up

A **connection** is a server and how to sign in to it; a **job** is one folder pair on a connection. Connections are set under **Settings** and saved with **Save settings**. Jobs are added with **Add job** on the dashboard and saved in the job editor; saving a job restarts that job's schedule and nothing else.

### Connection

- **Protocol**: **SFTP** (over SSH, port `22`) or **FTPS (explicit TLS)**, which is FTP upgraded to TLS with `AUTH TLS`, usually on port `21`. Implicit FTPS (port `990`) is not supported.
- **Host IP or domain**, **Port** and **Username** of the server.
- **Password**. For SFTP you only need it until the SSH key is installed (next step). FTPS always logs in with the password.
- **Verify the server's TLS certificate** (FTPS only, on by default). Turn it off only for a self-signed certificate you trust. An FTPS server that does not offer TLS is refused rather than used unencrypted, and both the login and the file data are encrypted. The SSH key and host key panel applies to SFTP only.
- **Parallel files**, **Segments per file** and **Min chunk**, shared by the connection's jobs; see [Transfer tuning](#transfer-tuning-filters-and-limits).
- **Test connection** checks the details without saving them, and says so when the connection's host key has not been confirmed yet.

### SSH key (recommended)

An SSH key means no password is stored at all. Every connection has its own key and its own record of the host key it trusts, in `ssh/<connection>/` under `/config`.

1. Select the connection and press **Generate key pair**. This creates an Ed25519 key pair for that connection alone, saved as `/config/ssh/<connection>/id_rsa` and `id_rsa.pub`.
2. With host, username and password filled in, press **Authorize on remote host**. The app signs in with the password, adds the public key to the remote `~/.ssh/authorized_keys` (keeping what's there), and sets it to `600`.
3. Once that succeeds the password is deleted from the config, and every connection after that uses the key.

The same SSH panel shows the server's host key and its fingerprint: press **Check host key** to ask the server what it presents now, compare the fingerprint with the server's own (`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on it) or with one your provider publishes, then press **Confirm this host key**. Until a key is confirmed, runs and explorer transfers on that connection are refused, and a key that changes afterwards is refused and reported - for a password login exactly as for a key login. See [Troubleshooting](#troubleshooting) if your provider moves you to a new server.

### Jobs

- **Job name** (optional): what the job is called in the Jobs list, the explorer, the log picker and notifications. Rename it any time; its ID never changes, and a job without a name is shown by its ID.
- **Direction**: **Download** (remote to local) or **Upload** (local to remote). It is fixed once the job exists.
- **Folders**: the remote folder on the server and the local folder in the container, under `/local-pull` or `/local-push`.
- **Triggers**: **Job enabled** is the master switch. **Run on a schedule** takes a cron expression (for example `*/30 * * * *`, every 30 minutes, or `0 2 * * *`, daily at 2:00). An upload job can also **Run when files appear** in its local folder.
- **Run now**, **Pause**, **Abort**, **Edit** and **Delete** are on each job's row in the Jobs list, with its status, next run and last result.

Jobs **copy** files: the source is left exactly as it was. Turn on **Move files** in a job's Behaviour section to delete each source file once it has transferred instead. A moving download renames the remote folder to `<folder>_lftp` while it runs, deletes each remote file once it is safely downloaded, and puts back anything left over when it ends; a moving upload deletes each local file once it is uploaded. If the container stops mid-run, the next start puts the stranded files back and records the run as interrupted. In `config.json` the setting is the job's `"transferMode"`, `"copy"` or `"move"`. Jobs saved before this option existed keep `"move"` (shown ticked in the editor) until you change them.

Before every run the app checks the local folder: it must exist, be writable and have free space, and when its root has a sentinel file configured, that file must be there. A missing network share therefore blocks the run instead of filling the disk underneath. A remote listing that fails, or that changes while it is read, never leads to a delete or a move.

### Several jobs at once

Each job runs one run at a time. By default, one run per connection runs at once and the rest wait in a queue, first in, first out. A run whose remote or local folder equals, contains or sits inside a running job's (the remote `_lftp` folder included) also waits. These limits are set in `config.json`, next to the connections and jobs:

| Setting | Default | What it limits |
| :--- | :--- | :--- |
| `perConnectionRunLimit` | `1` | Runs at once on one connection. |
| `globalRunLimit` | `0` (no limit) | Runs at once in the whole container. |
| `sshProcessCap` | `0` (no limit) | ssh processes of all running jobs together, each run counting **Segments per file** × **Parallel files**. |

Stop the container before editing `config.json`: the app keeps its settings in memory and writes them back on every change. A job's speed limit is divided by the number of runs transferring when it starts, its own included, so jobs running together stay near one limit instead of each taking all of it. Each job's speed is reported on its own.

### Transfer tuning, filters and limits

On the connection:

- **Parallel files** (`nfile`): how many files transfer at once.
- **Segments per file** (`nsegment`): connections per file. `8` or `16` helps on high-latency links. Only downloads are split; lftp uploads each file over one connection, so raise **Parallel files** to speed up uploads.
- **Min chunk (MB)** (`minchunk`): the smallest piece a file is split into.

On each job:

- **Speed limit**: download and upload caps in KB/s, always on or within a time window on chosen days.
- **Filters**: comma-separated globs to exclude (`*.tmp, Thumbs.db`) or to include only (`*.mkv, *.mp4`).
- **Behaviour**: **Delete target files** (true mirroring; off by default), **Dry run mode** (log what would happen and change nothing on either side: no rename, no ownership change, no deletes), **Ignore modification time** (compare by name and size), **Only sync missing files** (never overwrite) and **Fix ownership after sync** (a recursive `chown` to `PUID:PGID` after each run; rarely needed now that the app runs as that user, and skipped where it can't work, such as root-squashed NFS).

### Notifications

Notification channels belong to a connection. Under **Settings → Notification channels**, press **Add channel**:

| Type | What you need |
| :--- | :--- |
| Discord | A channel webhook URL (Channel Settings → Integrations → Webhooks) |
| Telegram | A bot token from [@BotFather](https://t.me/BotFather) and your chat ID |
| Gotify | Your server URL and an application token |
| ntfy | Your server URL (for example `https://ntfy.sh`) and a topic |
| Custom webhook | Any URL that accepts a JSON `POST` |

Each channel picks its events: **Sync Success**, **Sync Failure**, **Explorer Transfer**, **Explorer Failure**, **Cooldown Activated**, **Sync Stuck** and **Auth Alert** (a failed sign-in). Every message names the job it is about. A run that transferred nothing sends nothing, so routine sweeps stay quiet. Delivery results are written to that job's log as `[Notifications] ...`; one that belongs to no job (a sign-in alert) goes to the app log.

## Security

This app holds the credentials of a remote server and can delete files on both ends. Read this before opening it up beyond your home network. To report a security problem, see [SECURITY.md](SECURITY.md).

### Sign-in

Web authentication is set under **Settings → Web security and authentication**: a username, a password of at least 8 characters, and optionally two-factor codes from any authenticator app.

Until a password is set, the web UI only opens for browsers on your local network that connect to it directly (private and Tailscale addresses). A request through a reverse proxy, or from a public address, gets a page saying to set a password first. So does a request under a host name an outside site could control (anything but an IP address, `localhost`, a single-label name or a `.local`, `.lan`, `.home.arpa` or `.internal` name, unless `ALLOWED_HOSTS` lists it): that is how a malicious web page would reach the app through DNS rebinding. If something in front of the app already handles sign-in (Authelia, Cloudflare Access and the like) and you want to keep the app's own sign-in off, set `ALLOW_REMOTE_WITHOUT_AUTH=true`.

Sign-ins last 30 days. Changing the password signs every other browser out. Ten sign-in attempts from one address within 15 minutes lock that address out until the 15 minutes are up.

### Reverse proxy

To reach it from outside your network, put it behind a reverse proxy with HTTPS (Caddy, nginx, Traefik, Nginx Proxy Manager, Cloudflare Tunnel) and set a password.

1. The proxy must pass WebSocket connections through (live progress and logs use one) and keep the original `Host` header, or send `X-Forwarded-Host`.
2. `TRUST_PROXY` decides whose `X-Forwarded-For` and `X-Forwarded-Proto` headers are believed. The default trusts proxies on loopback and private networks, which covers a proxy container on the same Docker network, `cloudflared`, or a proxy elsewhere on your LAN. If your proxy connects from a public address, set `TRUST_PROXY` to that address. Without the right setting, sign-in rate limits apply to the proxy as a whole, and the sign-in cookie isn't marked HTTPS-only.
3. With only the proxy using it, publish the port on the host's loopback address alone (`"127.0.0.1:9342:9342"` in `compose.yaml`), or don't publish it and put the proxy on the same Docker network.

Caddy:

```
sync.example.com {
    reverse_proxy syncharbor:9342
}
```

### What's stored in `/config`

At startup the app copies each connection's `id_rsa` and `known_hosts` into `/tmp/lftp/conn/<connection>` inside the container (mode `0600`), and ssh reads those copies, so syncs don't read `/config` on every connection. Confirming a host key writes it to `/config/ssh/<connection>/known_hosts` and refreshes the copy at once, so nothing has to be restarted; generating a key in the app needs no restart either. If you replace a key file or edit a `known_hosts` by hand, restart the container so it picks up the change. Installing this version over one that kept a single `/config/id_rsa` hands that key and its `known_hosts` to each existing connection once, so nothing has to be authorized again.

`config.json` holds the key that signs sign-in cookies, the two-factor secret, notification tokens and, until you switch to an SSH key, the SFTP password in plain text. A password or a notification credential can also be written `file:/run/secrets/name`, which the app reads from that file each time it is used - a rotated Docker secret needs no restart. The app writes `config.json` readable only by its owner (`0600`) and tightens an existing file on start; the files under `ssh/` are `0600` too. Keep the folder off world-readable shares and out of backups stored somewhere less protected than the server.

### Good to know

- Saved secrets (SFTP password, two-factor secret, webhook URLs, bot and app tokens, ntfy topics) are never sent to the browser. A saved one shows as `••••••••`: leave it to keep it, type over it to change it, clear it to remove it. **Test connection**, **Authorize on remote host** and a channel's **Test** use the saved value, but a saved password is only ever sent to the host it was saved for.
- Requests that change something are refused when the browser says they come from another site, so a web page you visit can't act on the app through your browser.
- Every page carries a strict Content-Security-Policy and no-framing and no-sniffing headers. All scripts and fonts are served by the app itself, so the browser contacts nothing else.
- Passwords are masked in every log. Host and username aren't, since you need them to troubleshoot; use **Download Redacted Log** (the shield icon in Live Logs) before sharing a log.
- Keep it updated: `docker compose pull && docker compose up -d` brings the newest release with the newest Node and Alpine fixes.

## Troubleshooting

**"Web authentication is off, so SyncHarbor only opens from your local network."** Open it by its LAN address (for example `http://192.168.1.10:9342`), set a password under **Settings → Web security and authentication**, and then it opens through your reverse proxy too. See [Sign-in](#sign-in).

**"Cross-site request refused."** The browser said the request came from a different address than the app's. Behind a reverse proxy this means the proxy changes the `Host` header; make it keep the original one or send `X-Forwarded-Host`.

**"Host key verification failed" in the log.** The server's host key is not the one this connection has confirmed. Open the connection's SSH panel and press **Check host key**: it shows the fingerprint the server presents now, and the one that is saved. If your provider really did move or re-key the server, check the new fingerprint with them and press **Confirm this host key**. If nothing changed on their side, find out why before confirming - that refusal is the check doing its job, and the log's `[HostKey]` line says which connection it is about.

**"Too many login attempts."** Ten sign-in attempts from one address within 15 minutes lock it out for the rest of that window. Wait it out or restart the container.

**Locked out (lost password or authenticator).** Stop the container, set `"authEnabled": false` in `/config/config.json`, start it again, and open it from your local network to set a new password.

**A job reports a 30-minute cooldown.** A run on that connection could not connect, sign in or read the remote folder, so its scheduled runs are paused to avoid hammering the host. The job's log says why; jobs on other connections are unaffected, and starting a job by hand still works. After repeated failures without a success, scheduled runs stop until a job on that connection is started by hand.

### Stuck syncs

Each job runs one run at a time. A run counts as running until every lftp and ssh process it started has exited, including its after-run cleanup, so a trigger for a job that is still busy is skipped and logged as **"Sync already in progress. Skipping..."**, and a run asked for while the last one is still cleaning up waits in the queue. Nothing is killed to make room for it.

A run still going after `SYNC_MAX_RUNTIME_MINUTES` (4 hours by default) is stopped. If a process survives even `SIGKILL` because it is stuck waiting on storage (state `D` in `ps`, usually a hung disk, ZFS pool or hard NFS mount whose server is gone), that run is marked **wedged**:

- A red banner shows on the dashboard, and channels subscribed to **Sync Stuck** get a notification (on by default for channels that get **Sync Failure**).
- Scheduled and watcher-triggered runs stop for the jobs that share the wedged run's connection or its local filesystem. Jobs on other connections and other storage keep running.
- The container's health check reports **unhealthy**. It also does when more than one lftp of one run is alive, or a run's ssh processes outlive its lftp.
- Everything resumes by itself once the stuck process is gone. **Reset** on the banner resumes it straight away, leaving the stuck process where it is; only do that once the storage is healthy again.

A process in state `D` can't be killed by the app or by restarting the container; it ends when the storage it's waiting on responds, or when the host reboots. Check the host (`dmesg`, `zpool status`, the NFS server) rather than the app.

## Development

The server is `server.js` with its modules in `lib/` (Node 24, Express, `ws`); the web UI is plain HTML, CSS and JavaScript in `public/`, with Chart.js, Lucide, qrcode-generator and the fonts vendored in `public/vendor/`. Dependencies are managed with pnpm.

```bash
pnpm install
CONFIG_DIR=./config-local node server.js   # http://localhost:9342
```

`lftp`, `ssh` and `script` (util-linux) must be installed to run transfers outside Docker. `pnpm test` runs the unit tests in `test/unit`, then the integration suite in [test/integration](test/integration/README.md), which builds the image and drives it against a real SFTP server and a root-squashed NFS export, several suites at a time. It needs nothing but Docker. Pull requests run a syntax check, a dependency audit, a Docker build with a smoke test, and that suite. See [CONTRIBUTING.md](CONTRIBUTING.md).

## Changes and ideas

What changed in each release is in [CHANGELOG.md](CHANGELOG.md). Ideas and requests are welcome in [Issues](https://github.com/MiddlePathLabs/SyncHarbor/issues).

## Disclaimer

**This software is provided "as is", without warranty of any kind, express or implied.** See the [LICENSE](LICENSE) file for the full legal text.

In plain terms:

- **You use this software entirely at your own risk.** The author and contributors accept no responsibility or liability for any data loss, corrupted or deleted files, service interruption, exposed credentials, security incidents, bandwidth or storage costs, remote-host account suspensions or bans, or any other damages arising from the use or misuse of this software.
- **This tool can delete files.** A job with *Move files* on deletes each source file once it has transferred, in both directions. Options like *Delete target files* (`--delete`) and the file explorer's delete actions permanently remove data on your local machine and/or remote host. **Test with Dry run mode enabled first**, and keep independent backups of anything you cannot afford to lose.
- **Verify your configuration before running it against real data.** Misconfigured source/destination directories, filters, or mirror flags can delete or overwrite far more than intended. The author cannot recover data lost this way.
- **You are responsible for your own deployment security**: network exposure, authentication, TLS, reverse-proxy configuration, credential hygiene, and access to the `/config` volume. See [Security](#security) above.
- **You are responsible for complying with the terms of service** of any remote host, seedbox, or provider you connect to, and with all applicable laws regarding the content you transfer.
- **This project is developed with substantial AI assistance** (Claude). Code, dependency updates, and documentation may be AI-generated or AI-modified; everything is reviewed by the maintainer before release, but no AI-assisted review is a substitute for your own judgment. Read the source yourself before trusting it with sensitive credentials or irreplaceable data.

This is a hobbyist project maintained on a best-effort basis. It is not a commercially supported product, carries no uptime or support guarantee, and should not be relied upon as the sole safeguard for irreplaceable data.

## Contributing and license

Bug reports and pull requests are welcome; see [CONTRIBUTING.md](CONTRIBUTING.md), and [SECURITY.md](SECURITY.md) for reporting a security problem privately.

SyncHarbor is free software under the [GNU General Public License v3.0](LICENSE). (lftp-sync-manager releases before 2.6.0 were published under the PolyForm Noncommercial License 1.0.0; SyncHarbor starts from the GPL-3.0 line.) The libraries it bundles are under their own licenses, listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Credits

SyncHarbor is based on [lftp-sync-manager](https://github.com/cj0r/lftp-sync-manager) by cj0r, as of its 2.6.3 release (upstream commit `7479d52`), and has been substantially modified since: jobs and connections replace profiles, runs are scheduled and queued per job, and the storage, ownership and host-key handling are new. cj0r keeps the copyright in the code SyncHarbor inherited; see [NOTICE](NOTICE). Both are free software under the [GNU General Public License v3.0](LICENSE), which asks anyone distributing it to keep this attribution and to pass on the same freedoms, source included.
