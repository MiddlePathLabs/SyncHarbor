# Unraid and NFS storage

Use this guide when `/local-pull` or `/local-push` maps to an NFS-backed host path. Keep `/config` on local storage, start the container only after its NFS paths are mounted, and use numeric IDs that match the export owner.

## Mount the share before the container

On Linux, mount the NFS share on the host before Docker creates the bind mount. If the share is absent, Docker can bind the underlying host directory, so writes may land on the wrong disk. The app blocks runs when the job folder is missing. Configure a mount sentinel to also catch an absent share when the job folder exists on the host disk.

On Ubuntu with an NFS entry in `/etc/fstab`, run `sudo systemctl edit docker.service` and add the following drop-in.

```ini
[Unit]
RequiresMountsFor=/mnt/nas/downloads
```

Replace the example with the exact host path used as the Docker bind source. `RequiresMountsFor=` adds `Requires=` and `After=` dependencies for the mount units needed to access that path. Reload systemd after saving the drop-in.

```bash
sudo systemctl daemon-reload
```

This makes the Docker daemon depend on the share. To limit the dependency to this app, put `RequiresMountsFor=` on a dedicated systemd unit that starts this Compose stack and set its Compose restart policy to `"no"`. The stock `restart: unless-stopped` policy lets Docker start the container before the dedicated unit runs. [systemd unit documentation](https://www.freedesktop.org/software/systemd/man/latest/systemd.unit.html#RequiresMountsFor=)

On Unraid, map the mounted host path to `/local-pull` or `/local-push` in the Docker template. For Unassigned Devices, configure the share to mount at array start and choose a `Slave` access mode for the mapping. Use read/write access if the sync writes there. If the share can appear after the container auto-starts, disable container auto-start and use an array-start script that waits for the expected NFS mount before starting the container. For example, check that `findmnt -rn -t nfs,nfs4 -T /mnt/remotes/nas/downloads` reports the expected source. [Unraid volume-mapping guide](https://github.com/unraid/docs/blob/main/docs/unraid-os/using-unraid-to/run-docker-containers/managing-and-customizing-containers.mdx)

## Late mounts and `rslave`

Docker bind mounts default to recursive private (`rprivate`) propagation. With that default, the container keeps seeing the underlying directory when the host mounts the share after startup. `rslave` propagates mount events in one direction, from the host into the container.

For Docker Engine, pass the following option to `docker run`.

```bash
--mount type=bind,source=/mnt/nas/downloads,target=/local-pull,bind-propagation=rslave
```

The host mount hierarchy must support propagation. Check that the source sits on a shared host mount with `findmnt -o TARGET,PROPAGATION -T /mnt/nas/downloads`. Docker Desktop's ordinary host-to-VM binds lack this support. The harness mounts NFS inside the Linux VM. [Docker bind propagation documentation](https://docs.docker.com/engine/storage/bind-mounts/#configure-bind-propagation)

## Keep `/config` local and guard each NFS root

Map `/config` to local storage such as Unraid's appdata share or a local directory on Ubuntu. The app reads and saves its configuration, history, logs, and SSH keys there.

The app checks the sentinel file before each run. Create it on the export after confirming the share is mounted. Keep the sentinel exclusive to that export so the check catches a fallback to the host disk.

The simplest way to set a sentinel is the container environment, so it lives in your compose file or template and comes back with a fresh `/config`:

```yaml
    environment:
      - LOCAL_PULL_SENTINEL=.nfs-ready
```

`LOCAL_PULL_SENTINEL` guards `/local-pull` and `LOCAL_PUSH_SENTINEL` guards `/local-push`. The app writes the value into `allowedLocalRoots` at every start, so the environment wins over a hand edit. A variable that is not set leaves `config.json` as it is; one set to an empty value clears that root's sentinel. A value that is absolute or leaves its root stops the app at startup with the reason in the container log.

Without the environment, stop the container and edit `allowedLocalRoots` in `/config/config.json`. The running app caches its config. Keep both default roots if you use both container paths.

```json
"allowedLocalRoots": [
  { "path": "/local-pull", "sentinel": ".nfs-ready" },
  { "path": "/local-push", "sentinel": null }
]
```

The example guards `/local-pull`. Give each NFS-backed root a sentinel. Use container paths for roots and names relative to those roots for sentinels. Merge the field into the existing config and restart the container. A missing sentinel blocks the run before it transfers files.

## Match the export's numeric owner

Set `PUID` and `PGID` to the numeric UID and GID that own the job directory on the NAS. For example, if the NAS reports UID 1000 and GID 1001, set `PUID=1000` and `PGID=1001` in the container environment. The image runs the app and transfer processes with those IDs. If you omit them, the image uses `99:100`. The app skips its optional ownership repair on NFS because root squash can reject `chown`.

Check the IDs on the NAS, then use a copy-mode test job to transfer a disposable file to `/local-pull/A/syncharbor-check.txt`. Use the corresponding path on the client and NAS to check the same file in both places.

```bash
# On the client
stat -c '%u:%g %n' /mnt/nas/downloads/A/syncharbor-check.txt

# On the NAS (example export path)
stat -c '%u:%g %n' /srv/nfs/downloads/A/syncharbor-check.txt
```

NFSv4 can represent owners and groups as `name@domain` strings. If either side reports `nobody` or an unexpected ID, check the NFSv4 mapping domain and name lookup on the client and NAS. The integration harness uses NFSv3. Verify NFSv4 identity mapping on your NAS with the copy test above. [`nfsidmap(5)`](https://man7.org/linux/man-pages/man5/nfsidmap.5.html)

## Several jobs on one NAS mount

One share feeds several jobs: job A pulls into `/local-pull/A`, job B into `/local-pull/B`, both under the same export and the same container. Two ready-made deployments are in [`docs/examples/`](examples): [`compose-nas.yaml`](examples/compose-nas.yaml) for Docker Compose, and [`unraid-syncharbor.xml`](examples/unraid-syncharbor.xml) as an Unraid Docker template. They are this guide applied, reduced to what a user needs:

- **One bind of the share at `/local-pull`**, with `bind.propagation: rslave` (Compose) or the template's path mapping. The jobs' folders are created on the export before the first run (`mkdir -p /mnt/nas/downloads/A /mnt/nas/downloads/B`); a job whose folder is missing is blocked, not created on the host disk.
- **`/config` on local storage**, never on the share: it holds the settings, the SSH keys, the history and each job's own log.
- **`PUID`/`PGID` set to the export's numeric owner** and **`UMASK=002`**, so files are written with the right owner and mode from the start and no `chown` travels over NFS. Unraid's defaults (`99:100`) write as `nobody:users`; use them only if that is what owns the folders.
- **An optional `tmpfs` at `/tmp/lftp`**, so ssh's runtime copies of the key and `known_hosts` stay in memory instead of the container's filesystem.
- **The mount sentinel**, set with `LOCAL_PULL_SENTINEL=.nfs-ready`: `/local-pull` is behind a `.nfs-ready` file that exists only on the export, so a run finds it missing when the share is not mounted. Give each export its own sentinel name, so a fallback to the host disk cannot satisfy it.

What backs each of those:

- The same late mount is visible with `rslave`: `the same late mount is visible with rslave propagation` in `test/integration/cases/40-disk.test.js`, which is also where `a share mounted after the container started is invisible to it` shows what the default propagation does instead.
- The owner and group the app writes as, and the ownership repair it skips on NFS: `as the NFS job-folder owner, files keep that owner and ownership fixing is skipped` and `on root-squashed NFS, root skips ownership changes without logging an error`.
- Nothing is written to the underlying disk when the share or the folder is missing: `when the share is not mounted, a missing target blocks the pull before it writes to the host disk`, `with no mount at all, the pull is blocked before it writes into the container`, and `a missing root sentinel blocks a pull until the sentinel appears`.
- Several jobs, their own folders and their own schedules, with no browser open: `two scheduled pull jobs on one connection each move their own files, with no browser connected` and `a pull job and a push job on one connection run on their own schedules with no browser connected` in `test/integration/cases/55-jobs.test.js`. A job whose folders are disjoint from a running job's starts beside it (`disjoint: a pull of its own folders runs beside the running job` in `test/integration/cases/57-overlap.test.js`); one that overlaps waits instead.
- What a hung mount does to the other jobs is the wedge test in `test/integration/cases/50-scheduler.test.js` described below.

## What the integration tests establish

Keep the NFS mount hard so the client retries I/O during an outage. For push jobs on NFS, use a schedule or Run Now. The app refuses real-time watchers on NFS because Linux file notifications miss writes from other clients.

Two propagation tests in `test/integration/cases/40-disk.test.js` exercise a late mount.

- In `a share mounted after the container started is invisible to it`, the host sees NFS and the container writes to the underlying directory.
- In `the same late mount is visible with rslave propagation`, the container sees NFS and its file appears on the export as `99:100`.

The test `a pull into a hard NFS mount whose server vanishes: the wedge halts only the jobs on its mount or connection, and all of it recovers when the server is back` in `test/integration/cases/50-scheduler.test.js` exercises the stuck-process guard. While the NFS server is isolated, the pull process remains in uninterruptible I/O through SIGTERM and SIGKILL. The health endpoint reports the wedge. The guard holds automatic work on the same connection or filesystem, including a push watcher that shares the connection. A job with its own connection and filesystem continues. When the server returns and the stuck process exits, health returns `200`, and the held schedule and watcher resume.

The `on a hung mount, a request for an uncached path waits alone and health keeps answering` test in `test/integration/cases/40-disk.test.js` verifies that health keeps responding during a blocked filesystem request.
