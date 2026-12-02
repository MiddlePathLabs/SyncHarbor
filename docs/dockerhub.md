# SyncHarbor

[![Docker Image Version](https://img.shields.io/docker/v/middlepathlabs/syncharbor/latest?style=flat-square&cacheSeconds=86400&v=3)](https://hub.docker.com/r/middlepathlabs/syncharbor)
[![Docker Pulls](https://img.shields.io/docker/pulls/middlepathlabs/syncharbor?style=flat-square&cacheSeconds=86400&v=2)](https://hub.docker.com/r/middlepathlabs/syncharbor)
[![License: GPL-3.0](https://img.shields.io/badge/license-GPL--3.0-blue?style=flat-square)](https://github.com/MiddlePathLabs/SyncHarbor/blob/main/LICENSE)

Scheduled SFTP move and copy jobs between a remote server and your NAS, with `lftp`'s segmented, parallel transfers. Each job is one folder pair on one connection, on its own schedule or the moment a file lands, and one container runs as many as you like.

[**Full documentation, screenshots and source on GitHub →**](https://github.com/MiddlePathLabs/SyncHarbor)

- Download and upload jobs over SFTP, on cron schedules or as soon as a job's local folder changes. Jobs move files by default: each source file is deleted once it has transferred.
- A run queue with per-connection and global limits, overlap protection, and storage checks that keep a missing NAS share from filling the disk underneath.
- Several connections, each with its own SSH key and confirmed host key, so no password needs to be stored.
- A two-pane file explorer with per-item and batch transfers, live progress, pause, resume and abort.
- Notifications to Discord, Telegram, Gotify, ntfy or any webhook.
- Bandwidth limits, include and exclude filters, dry runs and true mirroring.
- Password and two-factor sign-in; without a password it only opens from your local network.

## Quick start

```yaml
services:
  syncharbor:
    image: middlepathlabs/syncharbor:latest
    container_name: syncharbor
    restart: unless-stopped
    init: true
    security_opt:
      - no-new-privileges:true
    ports:
      - "9342:9342"
    volumes:
      - /path/to/config:/config              # settings, SSH keys, history, logs
      - /path/to/local/upload:/local-push    # files here are pushed to the remote host
      - /path/to/local/download:/local-pull  # pulled files land here
```

Run `docker compose up -d`, open `http://<host>:9342` from your local network and set a password under **Settings → Web Security & Authentication**. Images are built for `linux/amd64` and `linux/arm64`.

| Variable | Default | What it does |
| :--- | :--- | :--- |
| `PORT` | `9342` | Web UI port inside the container. |
| `CONFIG_DIR` | `/config` | Where settings, keys, history and logs are kept. |
| `PUID` / `PGID` | `99` / `100` | The numeric user and group transfers run as; on NFS, the export's owner. |
| `UMASK` | `002` | Permissions for new files and folders. |
| `TRUST_PROXY` | `loopback, linklocal, uniquelocal` | Which reverse proxies may set `X-Forwarded-*` headers. |
| `ALLOWED_HOSTS` | *(empty)* | Host names, beyond IP addresses and local names, the UI answers to without a password. |
| `ALLOW_REMOTE_WITHOUT_AUTH` | `false` | Let it open from outside the local network without a password (only when sign-in happens in front of it). |

## Security

It holds the credentials of a remote server and can permanently delete files on both ends. Put it behind a reverse proxy with HTTPS before reaching it from outside your network, and prefer the built-in SSH key over a stored password. Provided as is, with no warranty, and used entirely at your own risk: see [Security](https://github.com/MiddlePathLabs/SyncHarbor#security) and the [Disclaimer](https://github.com/MiddlePathLabs/SyncHarbor#disclaimer) before deploying.

## Credits

SyncHarbor is based on [lftp-sync-manager](https://github.com/cj0r/lftp-sync-manager) by cj0r and substantially modified since; cj0r keeps the copyright in the code it inherited. Both are under the GNU General Public License v3.0.
