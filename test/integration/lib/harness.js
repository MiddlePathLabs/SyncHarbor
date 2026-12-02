'use strict';
// Fixtures shared by every integration test: a private docker network with an
// SFTP server, an optional root-squashed NFS export, and app containers
// started from the real image (built from the repo's Dockerfile).
//
// Nothing is bind-mounted from the developer's checkout. Files move through
// `docker exec -i`, so ownership and modes inside the containers are the real
// ones, and the suite behaves the same on Windows, macOS and Linux.
const crypto = require('crypto');
const http = require('http');
const path = require('path');
const { docker, dockerOk, sleep } = require('./docker');

const ROOT = path.resolve(__dirname, '../../..');
const INTEGRATION = path.join(ROOT, 'test', 'integration');
const RUN_ID = `${process.pid.toString(36)}${(Date.now() % 3600000).toString(36)}`;
const LABEL = `lsm-test=${RUN_ID}`;
const named = (suffix) => `lsm-t-${RUN_ID}-${suffix}`;

const IMAGES = {
  app: 'lsm-test-app:local',
  sftp: 'lsm-test-sftp:local',
  nfs: 'lsm-test-nfs:local',
  alpine: 'alpine:3.22'
};

// The one account the SFTP image creates (see sftp/users.txt).
const SFTP = { host: 'sftp', login: 'tester', pass: 'testing-password' };

// The fields of a job, in the stored schema's own names: what configure()'s
// one override bag puts on the jobs. Everything else in the bag lands on the
// connection the jobs run on. The two switch groups belong to their own
// direction's job only.
const PULL_SWITCH_KEYS = ['pullEnabled', 'pullCronEnabled', 'pullCronSchedule'];
const PUSH_SWITCH_KEYS = ['pushEnabled', 'pushCronEnabled', 'pushCronSchedule', 'pushWatchEnabled'];
const JOB_KEYS = new Set([
  'source', 'target', 'delete', 'dryRun', 'fixOwnership', 'transferMode', 'enabled',
  'syncOnlyMissing', 'syncIgnoreTime', 'excludePatterns', 'includePatterns',
  'throttleEnabled', 'throttleDownloadLimit', 'throttleUploadLimit',
  'throttleScheduleStart', 'throttleScheduleEnd', 'throttleScheduleDays',
  ...PULL_SWITCH_KEYS, ...PUSH_SWITCH_KEYS
]);

// Deterministic test data: the same seed is the same bytes on every run, so
// hashes can be compared across containers and across runs.
function blob(seed, bytes) {
  const out = Buffer.alloc(bytes);
  let x = crypto.createHash('sha256').update(String(seed)).digest().readUInt32LE(0) || 1;
  for (let i = 0; i < bytes; i++) {
    // xorshift32: fast and dependency-free, unlike piping /dev/urandom around
    x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
    out[i] = x & 0xff;
  }
  return out;
}
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// Polls until fn() returns something truthy, or throws after timeoutMs. `label`
// names what was waited for, so a timeout reads as a sentence.
async function until(fn, { timeoutMs = 30000, intervalMs = 150, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out after ${timeoutMs} ms waiting for ${label}`);
    await sleep(intervalMs);
  }
}

// ---------------------------------------------------------------- docker objects

// Detaches mount points on the docker host, matched exactly against the
// mount table. Lazy, and nothing ever looks at the mounted filesystem: a hard
// NFS mount whose server is gone blocks even `test -d` on its mount point.
function unmountOnHost(pattern) {
  return docker(['run', '--rm', '--privileged', '--pid=host', IMAGES.alpine, 'nsenter', '-t', '1', '-m', 'sh', '-c',
    `cut -d' ' -f2 /proc/mounts | grep -E '^${pattern}$' | sort -u | ` +
    'while read -r p; do umount -l "$p" 2>/dev/null; done; true']);
}

// Removes the directories the suite made for its mounts on the host. The
// late-mount tests leave a file in one, on the host's own disk, on purpose.
// A path that is still a mount point is left alone, so this never descends
// into a mount, hung or not.
function removeMountDirsOnHost(prefix) {
  return docker(['run', '--rm', '--privileged', '--pid=host', IMAGES.alpine, 'nsenter', '-t', '1', '-m', 'sh', '-c',
    `for d in /mnt/${prefix}*; do [ -d "$d" ] || continue; grep -q " $d " /proc/mounts || rm -rf "$d"; done; true`]);
}

// A crashed or killed run leaves its containers, volumes, network and mount
// directories behind. Everything a run creates carries the label
// lsm-test=<run id> and the /mnt/lsm-t-<run id>- prefix, so a run's own sweep
// at start and at stop clears it without touching a run going on beside it
// (the parallel runner starts several at once). `all` clears every run's
// leftovers: only the top-level runner does that, before any worker starts.
async function sweep({ all = false } = {}) {
  const label = all ? 'lsm-test' : LABEL;
  const prefix = all ? 'lsm-t-' : `lsm-t-${RUN_ID}-`;
  await unmountOnHost(`/mnt/${prefix}.*`);
  const ids = async (listArgs) => (await dockerOk(listArgs)).split('\n').map((s) => s.trim()).filter(Boolean);
  for (const id of await ids(['ps', '-aq', '--filter', `label=${label}`])) await docker(['rm', '-f', id]);
  for (const id of await ids(['volume', 'ls', '-q', '--filter', `label=${label}`])) await docker(['volume', 'rm', '-f', id]);
  for (const id of await ids(['network', 'ls', '-q', '--filter', `label=${label}`])) await docker(['network', 'rm', id]);
  // After the containers: they are what kept the detached mounts referenced.
  await removeMountDirsOnHost(prefix);
}

async function build(tag, context) {
  const r = await docker(['build', '-q', '-t', tag, context]);
  if (r.code !== 0) throw new Error(`building ${tag} failed:\n${r.stdout}\n${r.stderr}`);
}

// "mode owner path" for every regular file under dir, sorted by path.
const FILE_LIST = (dir) =>
  `find ${dir} -type f -exec stat -c '%a %u:%g %n' {} + 2>/dev/null | sort`;
const toLines = (out) => (out.trim() ? out.trim().split('\n') : []);

// ---------------------------------------------------------- SFTP server (remote side)

const sftp = {
  name: named('sftp'),

  exec: (cmd, opts) => dockerOk(['exec', sftp.name, 'sh', '-c', cmd], opts),

  // Writes a file as the tester account (root only when asked), creating
  // parent directories. The path is a positional parameter, never shell text.
  write: (file, content, owner = 'tester') => dockerOk(
    ['exec', '-i', '-u', owner, sftp.name, 'sh', '-c', 'mkdir -p "$(dirname "$1")" && cat > "$1"', 'sh', file],
    { input: content }),

  mkdir: (dir) => dockerOk(['exec', '-u', 'tester', sftp.name, 'mkdir', '-p', dir]),
  // Deletes paths under the tester account's /downloads, never that folder
  // itself (root creates it at startup).
  remove: (...targets) => dockerOk(['exec', sftp.name, 'rm', '-rf', ...targets]),

  exists: async (p) => (await docker(['exec', sftp.name, 'test', '-e', p])).code === 0,
  entries: async (dir) => toLines(await sftp.exec(`ls -A ${dir} 2>/dev/null | sort`)),
  files: async (dir) => toLines(await sftp.exec(FILE_LIST(dir))),
  hashes: async (dir) => toLines(await sftp.exec(`find ${dir} -type f -exec sha256sum {} + 2>/dev/null | sort -k2`))
};

// ------------------------------------------------------ NFS export (local-disk side)

// The server runs in a container, but the client mount is made in the docker
// host's root mount namespace, which is where a real NAS share is mounted
// before it is bind-mounted into the app container.
const nfs = {
  name: named('nfs'),
  ip: null,
  skipReason: null,

  async ensure() {
    if (this.ip || this.skipReason) return !this.skipReason;
    const modules = await this.hostExec('test -d /lib/modules && echo yes').catch(() => '');
    if (modules.trim() !== 'yes') {
      this.skipReason = 'no /lib/modules on the docker host, so the nfsd kernel module cannot be loaded';
      return false;
    }
    await dockerOk(['run', '-d', '--name', this.name, '--network', harness.network, '--label', LABEL,
      '--privileged', '--tmpfs', '/export:mode=0777', '-v', '/lib/modules:/lib/modules:ro', IMAGES.nfs]);
    this.ip = (await dockerOk(['inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', this.name])).trim();
    try {
      // rpc.nfsd needs a moment before the first mount succeeds.
      await until(async () => (await docker(['exec', sftp.name, 'nc', '-z', '-w', '2', this.ip, '2049'])).code === 0,
        { timeoutMs: 30000, label: 'the NFS server to listen' });
    } catch (err) {
      // What the container itself says: the entrypoint runs under set -e, so
      // a failed mount or rpc.nfsd ends it, and only its log says which.
      const state = await docker(['inspect', '-f', '{{.State.Status}} exit={{.State.ExitCode}}', this.name]);
      const logs = await docker(['logs', '--tail', '15', this.name]);
      const said = `${logs.stdout}${logs.stderr}`.trim().split('\n').join(' | ');
      this.skipReason = `the NFS server did not come up: ${err.message} ` +
        `(container ${state.stdout.trim() || 'gone'}${said ? `; log: ${said}` : ''})`;
      await docker(['rm', '-f', this.name]);
    }
    if (!this.skipReason) await this.probeMount();
    return !this.skipReason;
  },

  // One mount and unmount before any test relies on it. A host whose mount
  // needs a helper it does not have (util-linux mount without nfs-common, as
  // on a bare CI runner) gets the NFS tests skipped with that reason; any
  // other mount failure still fails the tests that need the mount. Docker
  // Desktop's VM mounts NFS through busybox, without a helper, so the probe
  // is a real mount rather than a look for mount.nfs.
  async probeMount() {
    const probe = `/mnt/${named('nfs-probe')}`;
    try {
      await this.hostExec(`modprobe nfs 2>/dev/null; mkdir -p ${probe} && ` +
        `mount -t nfs -o vers=3,proto=tcp,nolock ${this.ip}:/export ${probe} && umount ${probe}; ` +
        `r=$?; rmdir ${probe} 2>/dev/null; exit $r`);
    } catch (err) {
      if (/helper program|unknown filesystem type/i.test(err.message)) {
        this.skipReason = 'the docker host cannot mount NFS (no mount.nfs; install nfs-common on it)';
        await docker(['rm', '-f', this.name]);
      }
    }
  },

  // Runs a command in the docker host's own namespaces (mount, UTS, IPC, net)
  // through nsenter on the host's init. Needs a privileged docker.
  async hostExec(cmd) {
    const r = await docker(['run', '--rm', '--privileged', '--pid=host', '-v', '/lib/modules:/lib/modules:ro',
      IMAGES.alpine, 'nsenter', '-t', '1', '-m', '-u', '-i', '-n', 'sh', '-c', cmd]);
    if (r.code !== 0) throw new Error(`on the docker host: ${cmd}\n${r.stderr.trim()}`);
    return r.stdout;
  },

  // Mounts the export at /mnt/<name> on the host and returns that path, ready
  // to be bind-mounted into an app container.
  //
  // NFSv3 on purpose: it carries numeric ids, which is all root squash needs.
  // An NFSv4 mount here stalls for ~100 s on its first write, because the
  // kernel's id-mapping upcall has no nfsidmap to answer it inside a docker
  // desktop VM. So the suite does not exercise NFSv4 ID mapping; that has to
  // be checked on a real host (see docs/AUDIT.md).
  //
  // nolock, because lftp takes no NFS locks and a v3 mount with locking
  // refuses to mount on a freshly started docker VM: there is no rpc.statd
  // there to register the lock service with.
  async mount(name) {
    if (!(await this.ensure())) throw new Error(`NFS is unavailable: ${this.skipReason}`);
    const hostPath = `/mnt/${name}`;
    await this.hostExec(`modprobe nfs 2>/dev/null; mkdir -p ${hostPath} && ` +
      `mount -t nfs -o vers=3,proto=tcp,nolock,timeo=600,retrans=2 ${this.ip}:/export ${hostPath}`);
    return hostPath;
  },

  // Empties the export, so a test never sees the one before it.
  reset: () => nfs.exec('rm -rf /export/* /export/.[!.]* 2>/dev/null; true'),

  // Detaches the mount at /mnt/<name> on the host. Always lazy, and the mount
  // point is never stat()ed: with the server gone, even `test -d` on it blocks.
  umount: (name) => unmountOnHost(`/mnt/${name}`),
  // Makes the server vanish the way a NAS does when it goes away: its address
  // stops answering, so every RPC from a hard mount waits for it. Pausing the
  // container would not do: nfsd runs in the kernel, outside the cgroup.
  isolate: () => dockerOk(['network', 'disconnect', harness.network, nfs.name]),
  restore: () => dockerOk(['network', 'connect', '--ip', nfs.ip, harness.network, nfs.name]),

  exec: (cmd) => dockerOk(['exec', nfs.name, 'sh', '-c', cmd]),
  files: async (dir = '/export') => toLines(await nfs.exec(FILE_LIST(dir)))
};

// ------------------------------------------------------------------ app container

let appSeq = 0;

// Every app this run started, newest last. The runner removes each test's
// apps when the test ends, instead of holding every one of them (one to
// three running Node processes per test) until the suite's final sweep: a
// full run's worth of them fills the docker VM's memory, and container
// starts and execs crawl as the run progresses. The start and stop sweeps
// still catch whatever a teardown misses.
const liveApps = [];

async function prepareVolume(volume, owner, mode) {
  const [uid, gid] = String(owner).split(':');
  if (!/^\d+$/.test(uid || '') || !/^\d+$/.test(gid || '')) {
    throw new Error(`invalid disposable-volume owner: ${owner}`);
  }
  const script = 'chown "$1:$2" /volume && chmod "$3" /volume';
  await dockerOk(['run', '--rm', '--label', LABEL, '--user', '0:0', '--entrypoint', '/bin/sh',
    '-v', `${volume}:/volume`, IMAGES.app, '-c', script, 'sh', uid, gid, mode]);
}

async function startApp(opts = {}) {
  const n = ++appSeq;
  const name = named(`app${n}`);
  const cfgVolume = named(`app${n}-cfg`);
  const volumes = [cfgVolume];
  const defaultLocalJobDirs = [];
  const env = opts.env || {};
  const owner = opts.user || `${env.PUID ?? '99'}:${env.PGID ?? '100'}`;
  const [runtimeUid, runtimeGid] = String(owner).split(':');
  if (!/^\d+$/.test(runtimeUid || '') || !/^\d+$/.test(runtimeGid || '')) {
    throw new Error(`startApp expects numeric uid:gid values, got ${owner}`);
  }
  const runtimeUser = `${runtimeUid}:${runtimeGid}`;
  await dockerOk(['volume', 'create', '--label', LABEL, cfgVolume]);
  if (opts.user || opts.configOwner || opts.configMode) {
    await prepareVolume(cfgVolume, opts.configOwner || runtimeUser, opts.configMode || '0775');
  }

  const args = ['run', '-d', '--name', name, '--network', harness.network, '--label', LABEL,
    '-p', '127.0.0.1::9342', '-v', `${cfgVolume}:/config`];
  if (opts.user) args.push('--user', opts.user);

  // /local-pull and /local-push: a docker volume by default, a host path when
  // the test gives one (an NFS mount), or left alone when false, which leaves
  // the app with a path that is not a mount point at all. `propagation` sets
  // the bind propagation of a host-path mount (docker's default is rprivate).
  for (const [key, mount] of [['pull', '/local-pull'], ['push', '/local-push']]) {
    const spec = opts[key] === undefined ? true : opts[key];
    if (spec === false) continue;
    if (typeof spec === 'string') {
      if (opts.propagation) {
        args.push('--mount', `type=bind,source=${spec},target=${mount},bind-propagation=${opts.propagation}`);
      } else {
        args.push('-v', `${spec}:${mount}`);
      }
    } else {
      const vol = named(`app${n}-${key}`);
      volumes.push(vol);
      await dockerOk(['volume', 'create', '--label', LABEL, vol]);
      await prepareVolume(vol, runtimeUser, '0775');
      args.push('-v', `${vol}:${mount}`);
      if (opts.createLocalJobDirs !== false) {
        defaultLocalJobDirs.push(`${mount}/${key === 'pull' ? 'A' : 'up'}`);
      }
    }
  }

  for (const [k, v] of Object.entries(env)) {
    if (v !== null && v !== undefined) args.push('-e', `${k}=${v}`);
  }
  args.push(IMAGES.app);

  const run = await docker(args);
  if (run.code !== 0) throw new Error(`starting the app failed:\n${run.stderr.trim()}`);
  const app = {
    name,
    // The volumes this app's containers mounted (the config volume, plus the
    // pull/push volumes when the test did not give host paths), so the
    // runner's per-test teardown can remove them with the container.
    volumes,
    // The host port docker published 9342 on. It is re-read after every start,
    // because docker picks a new one each time a stopped container starts.
    port: null,

    // Runs a shell command in the container. `input` is piped to stdin, `user`
    // is a uid:gid or name to run as. Bounded, because a command that touches
    // a hung mount never returns.
    exec: (cmd, { input, user, timeoutMs = 60000 } = {}) => dockerOk(['exec', ...(input !== undefined ? ['-i'] : []),
      ...(user ? ['-u', user] : []), name, 'sh', '-c', cmd], { input, timeoutMs }),

    // Writes a fixture as the app identity by default; pass `root` when a test
    // needs to model a file owned by another container.
    write: (file, content, user = runtimeUser) => dockerOk(['exec', '-i', ...(user ? ['-u', user] : []), name, 'sh', '-c',
      'mkdir -p "$(dirname "$1")" && cat > "$1"', 'sh', file], { input: content, timeoutMs: 120000 }),
    mkdir: (dir) => app.exec(`mkdir -p "${dir}"`, { user: runtimeUser }),

    async runtimeIdentity() {
      const main = (await app.procs()).find((proc) => proc.comm === 'MainThread');
      if (!main) throw new Error('could not find the app MainThread in /proc');
      const lines = (await app.exec(`grep -E '^(Uid|Gid|Umask):' /proc/${main.pid}/status`))
        .trim().split('\n');
      const fields = Object.fromEntries(lines.map((line) => {
        const [name, ...values] = line.split(/\s+/);
        return [name.replace(':', ''), values];
      }));
      return { uid: Number(fields.Uid[1]), gid: Number(fields.Gid[1]), umask: fields.Umask[0] };
    },

    async containerLogs() {
      const r = await docker(['logs', name]);
      return r.stdout + r.stderr;
    },

    // pid, state and name of every process in the container, in one read of
    // each /proc/<pid>/stat. A process that exits during the read is simply
    // absent: with thirty ssh processes churning, two reads would race.
    async procs() {
      const out = await app.exec('for d in /proc/[0-9]*; do s=$(cat "$d/stat" 2>/dev/null) || continue; ' +
        `echo "$s" | sed 's/^\\([0-9]*\\) (\\(.*\\)) \\([A-Za-z]\\) .*/\\1 \\3 \\2/'; done`);
      return out.split('\n').map((l) => /^(\d+) (\S) (.+)$/.exec(l)).filter(Boolean)
        .map((m) => ({ pid: Number(m[1]), state: m[2], comm: m[3] }));
    },

    // `timeoutMs` bounds the request, for calls that may never be answered
    // (the app blocked on a hung filesystem).
    async request(method, p, body, headers = {}, { timeoutMs } = {}) {
      const init = { method, headers: { ...headers } };
      if (timeoutMs) init.signal = AbortSignal.timeout(timeoutMs);
      if (body !== undefined) {
        init.headers['content-type'] = 'application/json';
        init.body = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
      }
      const res = await fetch(`http://127.0.0.1:${app.port}${p}`, init);
      const text = await res.text();
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch (e) { /* not JSON */ }
      return { status: res.status, headers: res.headers, text, json };
    },

    async waitHealthy(timeoutMs = 40000) {
      await until(async () => {
        try { return (await app.request('GET', '/api/health', undefined, {}, { timeoutMs: 3000 })).status === 200; } catch (e) { return false; }
      }, { timeoutMs, label: 'the app to answer /api/health' });
    },

    // Replaces the stored connections and jobs through the jobs API (2.11).
    // The bag holds one connection's worth of overrides: job fields go to
    // the jobs (each direction's switches to that direction's job, the
    // shared behaviour to both), everything else to the connection.
    // Anything in `top` is saved at the top level (auth settings,
    // averageSpeedDays, ...).
    async configure(bag = {}, top = {}, { confirmHostKeys = true } = {}) {
      const pullPart = {};
      const pushPart = {};
      const connectionPart = {};
      for (const [key, value] of Object.entries(bag)) {
        if (!JOB_KEYS.has(key)) {
          connectionPart[key] = value;
        } else if (PULL_SWITCH_KEYS.includes(key)) {
          pullPart[key] = value;
        } else if (PUSH_SWITCH_KEYS.includes(key)) {
          pushPart[key] = value;
        } else {
          pullPart[key] = value;
          pushPart[key] = value;
        }
      }
      return app.configureJobs(
        [app.connection(connectionPart)],
        [app.job(pullPart), app.pushJob(pushPart)],
        top,
        { confirmHostKeys }
      );
    },

    // A connection in the shape the jobs API stores and serves: the server
    // fields, the transfer tuning, the notification channels.
    connection(overrides = {}) {
      return {
        id: 'p1',
        name: 'Profile 1',
        host: SFTP.host,
        port: '22',
        login: SFTP.login,
        pass: SFTP.pass,
        nfile: '2',
        nsegment: '16',
        minchunk: '1',
        logLevel: 2,
        ...overrides
      };
    },

    // A pull job on a connection: the folders under their job names, the
    // direction's switches verbatim, the shared behaviour on the job itself.
    // The server derives `enabled` from the switches on every save.
    job(overrides = {}) {
      return {
        id: 'p1-pull',
        connectionId: 'p1',
        direction: 'pull',
        transferMode: 'move',
        enabled: false,
        source: '/downloads/A',
        target: '/local-pull/A',
        delete: false,
        dryRun: false,
        fixOwnership: true,
        syncOnlyMissing: false,
        excludePatterns: '',
        includePatterns: '',
        throttleEnabled: false,
        throttleDownloadLimit: 1024,
        throttleUploadLimit: 512,
        throttleScheduleStart: '09:00',
        throttleScheduleEnd: '17:00',
        throttleScheduleDays: [1, 2, 3, 4, 5],
        pullEnabled: true,
        pullCronEnabled: false,
        pullCronSchedule: '0 * * * *',
        ...overrides
      };
    },

    // The matching push job on the same connection.
    pushJob(overrides = {}) {
      return {
        id: 'p1-push',
        connectionId: 'p1',
        direction: 'push',
        transferMode: 'move',
        enabled: false,
        source: '/local-push/up',
        target: '/downloads/inbox',
        delete: false,
        dryRun: false,
        fixOwnership: true,
        syncOnlyMissing: false,
        excludePatterns: '',
        includePatterns: '',
        throttleEnabled: false,
        throttleDownloadLimit: 1024,
        throttleUploadLimit: 512,
        throttleScheduleStart: '09:00',
        throttleScheduleEnd: '17:00',
        throttleScheduleDays: [1, 2, 3, 4, 5],
        pushEnabled: true,
        pushCronEnabled: false,
        pushCronSchedule: '0 * * * *',
        pushWatchEnabled: false,
        ...overrides
      };
    },

    // Replaces the stored connections and jobs through the jobs API - one
    // POST, no restart. The server derives every job's `enabled` from its
    // switches and rebuilds exactly the triggers of the jobs that changed.
    async configureJobs(connections, jobs, top = {}, { confirmHostKeys = true } = {}) {
      const list = Array.isArray(connections) ? connections : [connections];
      const jobList = jobs === undefined ? [app.job(), app.pushJob()] : jobs;
      if (opts.createLocalJobDirs !== false) {
        const localDirs = new Set();
        for (const job of jobList) {
          const direction = job && job.direction;
          const root = direction === 'pull' ? '/local-pull' : direction === 'push' ? '/local-push' : null;
          const mount = direction === 'pull' ? opts.pull : direction === 'push' ? opts.push : false;
          if (!root || (mount !== undefined && mount !== true)) continue;
          const folder = direction === 'pull' ? job.target : job.source;
          if (typeof folder !== 'string') continue;
          const normalized = path.posix.resolve(folder);
          if (normalized.startsWith(`${root}/`)) localDirs.add(normalized);
        }
        if (localDirs.size) {
          await dockerOk(['exec', '-u', runtimeUser, name, 'mkdir', '-p', ...localDirs]);
        }
      }
      const body = {
        connections: list,
        jobs: jobList,
        averageSpeedDays: 7,
        maxLogLines: 5000,
        logLevel: 2,
        authEnabled: false,
        authUser: '',
        mfaEnabled: false,
        ...top
      };
      // The SFTP server regenerates its host keys every run, so this is the
      // first contact for every connection the app has ever seen: the fixture
      // confirms the fingerprint the way a user does, through the same two
      // API calls the connection editor uses (4.1). It happens before the save
      // that installs this config, because a save may turn the web password on
      // and the confirmation would then have no session to answer with; the
      // host and port are the ones the posted connection names. A server that
      // cannot be reached is not a verdict - the fixture leaves it alone and
      // the test sees what the app says about the connection. Pass
      // `{ confirmHostKeys: false }` to leave it unconfirmed on purpose.
      if (confirmHostKeys) {
        for (const connection of list) {
          if (connection && connection.id && connection.host) {
            await app.confirmHostKey(connection.id, { host: connection.host, port: connection.port });
          }
        }
      }
      const res = await app.request('POST', '/api/config', body);
      if (res.status !== 200 || !res.json || !res.json.success) {
        throw new Error(`saving the config failed: ${res.status} ${res.text}`);
      }
      return res.json;
    },

    // Confirms a connection's host key the way the settings drawer does: ask
    // what the server presents, then confirm exactly those fingerprints. `host`
    // and `port` let it answer for a connection that is not saved yet.
    async confirmHostKey(connectionId = 'p1', { host, port } = {}) {
      const body = { connectionId };
      if (host) body.host = host;
      if (port) body.port = port;
      const probe = await app.request('POST', '/api/ssh/hostkey/probe', body);
      if (!probe.json) throw new Error(`probing the host key of ${connectionId} failed: ${probe.status} ${probe.text}`);
      if (probe.json.hostKey && probe.json.hostKey.state === 'confirmed') return probe.json.hostKey;
      if (probe.status === 502) return null;   // nothing to ask: an unreachable host
      const hostKey = probe.json.hostKey;
      if (!hostKey) throw new Error(`probing the host key of ${connectionId} failed: ${probe.text}`);
      const fingerprints = (hostKey.presented || []).map((entry) => entry.fingerprint);
      const confirmed = await app.request('POST', '/api/ssh/hostkey/confirm', { ...body, fingerprints });
      if (confirmed.status !== 200) {
        throw new Error(`confirming the host key of ${connectionId} failed: ${confirmed.status} ${confirmed.text}`);
      }
      return confirmed.json.hostKey;
    },

    status: async () => (await app.request('GET', '/api/status')).json,

    // One job's entry of /api/status's jobs array.
    jobStatus: async (jobId) => ((await app.status()).jobs || []).find((j) => j.id === jobId) || null,

    // One log: a job id, 'app' for the lines that belong to no job, or a
    // direction, which reads as "the lines the jobs of that direction wrote" -
    // every job of it, in id order, each job's file as it stands (4.3). The
    // direction form is what the tests written against the old direction logs
    // mean; a test that asserts each job's own lines uses the job ids.
    log: async (target) => {
      const read = async (t) => (await app.request('GET', `/api/logs/${encodeURIComponent(t)}?lines=5000`)).text;
      if (target !== 'push' && target !== 'pull') return read(target);
      const ids = ((await app.status()).jobs || [])
        .filter((j) => j.direction === target)
        .map((j) => j.id)
        .sort();
      const parts = await Promise.all(ids.map(read));
      return parts.join('');
    },
    history: async () => (await app.request('GET', '/api/history')).json,

    // Waits for a run of `jobId` to end. `before` is the lastCompleted
    // timestamp from before it was started; without one (a fresh container)
    // the first recorded completion counts. `onTick` runs on every poll
    // while it runs.
    async waitSync(jobId, { before, onTick, timeoutMs = 120000 } = {}) {
      let last;
      await until(async () => {
        const s = await app.jobStatus(jobId);
        if (s && s.isSyncing) {
          if (onTick) await onTick(s);
          return false;
        }
        last = s ? s.lastCompleted : null;
        return before === undefined ? !!last : !!(last && last.timestamp !== before);
      }, { timeoutMs, label: `the ${jobId} run to finish` });
      return last;
    },

    // No tagged lftp/ssh is left in the container. The app reports idle
    // before its after-run cleanup has exited, and a run started in that
    // window waits in the queue instead. The tag names the run, not the
    // direction (lftp-r12, ssh-r12), so this watches the tagged processes
    // of either direction; the tests call it with only one run live.
    waitSettled: (jobId, timeoutMs = 45000) => until(async () =>
      !(await app.procs()).some((p) => /^(lftp|ssh)-r\d+$/.test(p.comm)),
    { timeoutMs, label: `the ${jobId} processes to exit` }),

    // No job of the app is queued, running, cleaning up or wedged - the
    // state a test's teardown wants before it leaves its container behind.
    // The suite's containers stay up until its sweep, and a run that is
    // still queued admits on a later guard tick, after the next test has
    // reseeded the shared remote.
    waitJobsIdle: (timeoutMs = 90000) => until(async () => {
      const jobs = (await app.status()).jobs || [];
      return jobs.length > 0 && jobs.every((j) => !j.isSyncing && j.status === 'idle' && !j.wedged);
    }, { timeoutMs, label: 'every job of the app to be idle' }),

    // Starts a run, waits for it to end and, unless `settle` is false, for
    // its processes to be gone. `refused` holds the API's answer when it
    // would not start one.
    async run(jobId, { settle = true, ...runOpts } = {}) {
      const before = (await app.jobStatus(jobId) || {}).lastCompleted;
      const started = await app.request('POST', `/api/sync/start/${encodeURIComponent(jobId)}`);
      if (!started.json || !started.json.success) {
        return { refused: started.json || started.text, lastCompleted: null, log: await app.log(jobId) };
      }
      const lastCompleted = await app.waitSync(jobId, { before: before && before.timestamp, ...runOpts });
      if (settle) await app.waitSettled(jobId);
      return { refused: null, lastCompleted, log: await app.log(jobId) };
    },

    waitForLog: (target, pattern, timeoutMs = 30000) => until(async () => {
      const text = await app.log(target);
      return pattern instanceof RegExp ? (pattern.exec(text) || null) : (text.includes(pattern) ? pattern : null);
    }, { timeoutMs, label: `a ${target} log line matching ${pattern}` }),

    files: async (dir) => toLines(await app.exec(FILE_LIST(dir))),
    hashes: async (dir) => toLines(await app.exec(`find ${dir} -type f -exec sha256sum {} + 2>/dev/null | sort -k2`)),

    stop: () => dockerOk(['stop', '-t', '1', name]),
    kill: () => dockerOk(['kill', name]),
    // docker's own view: "running", "exited", ...
    state: async () => (await dockerOk(['inspect', '-f', '{{.State.Status}}', name])).trim(),
    readPort: async () => {
      app.port = (await dockerOk(['port', name, '9342/tcp'])).trim().split('\n')[0].replace(/^.*:/, '');
    },
    async restart() {
      await dockerOk(['start', name]);
      await app.readPort();
      await app.waitHealthy();
    },
    remove: () => docker(['rm', '-f', name])
  };

  try {
    if (opts.waitHealthy === false) {
      liveApps.push(app);
      return app;
    }
    await app.readPort();
    await app.waitHealthy();
    if (defaultLocalJobDirs.length) {
      await dockerOk(['exec', '-u', runtimeUser, name, 'mkdir', '-p', ...defaultLocalJobDirs]);
    }
  } catch (err) {
    const logs = await app.containerLogs();
    await app.remove();
    for (const volume of volumes) await docker(['volume', 'rm', '-f', volume]);
    throw new Error(`${err.message}\n--- container logs ---\n${logs}`);
  }
  liveApps.push(app);
  return app;
}

// The [DEBUG] "Executing LFTP script" block of a sync log. The app only writes
// it at log level 3, and with the password already masked.
function scriptFromLog(log) {
  const open = '[DEBUG] Executing LFTP script:\n-------------------------------------\n';
  const start = log.lastIndexOf(open);
  if (start < 0) throw new Error('no "[DEBUG] Executing LFTP script" block in the log (needs logLevel 3)');
  const end = log.indexOf('\n-------------------------------------\n', start + open.length);
  if (end < 0) throw new Error('unterminated [DEBUG] script block in the log');
  return log.slice(start + open.length, end + 1);
}

// A WebSocket upgrade request with arbitrary headers, exactly as a non-browser
// client would send it. Resolves with what came back: 'upgraded' for a 101,
// otherwise the response status, or 'error' if the connection was dropped
// without a response at all.
function rawUpgrade(app, headers) {
  return new Promise((resolve) => {
    const req = http.request({
      host: '127.0.0.1', port: app.port, path: '/', method: 'GET',
      headers: {
        Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'), ...headers
      }
    });
    req.on('upgrade', (res, socket) => { socket.destroy(); resolve({ upgraded: true, status: res.statusCode }); });
    req.on('response', (res) => { res.resume(); res.on('end', () => resolve({ upgraded: false, status: res.statusCode })); });
    req.on('error', (err) => resolve({ error: err.code || err.message }));
    req.end();
  });
}

// A real WebSocket that collects parsed messages. Node's built-in client takes
// extra headers, which is how a session cookie is attached without a browser.
function openSocket(app, headers = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${app.port}`, { headers });
  const messages = [];
  const opened = new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve(messages), { once: true });
    ws.addEventListener('error', () => reject(new Error('WebSocket connection refused')), { once: true });
  });
  ws.addEventListener('message', (ev) => {
    try { messages.push(JSON.parse(ev.data)); } catch (e) { /* not ours */ }
  });
  return { messages, opened, close: () => ws.close() };
}

const harness = {
  ROOT, RUN_ID, named, IMAGES, SFTP,
  network: named('net'),
  blob, sha256, until, sleep, sftp, nfs, startApp, scriptFromLog, rawUpgrade, openSocket,
  apps: liveApps,
  started: false,

  // Builds the three images. A parallel worker skips this (`build: false`):
  // the top-level runner has built them once before starting any worker.
  async buildImages() {
    await build(IMAGES.app, ROOT);
    await build(IMAGES.sftp, path.join(INTEGRATION, 'sftp'));
    await build(IMAGES.nfs, path.join(INTEGRATION, 'nfs'));
  },

  // Clears what earlier runs left behind, or with `all` every run's.
  sweep,

  // `sweepAll` also clears other runs' leftovers, which only a runner that is
  // alone on the docker host may do.
  async start({ build: buildFirst = true, sweepAll = true } = {}) {
    if (harness.started) return;
    await dockerOk(['info', '--format', '{{.ServerVersion}}']);
    await sweep({ all: sweepAll });
    if (buildFirst) await harness.buildImages();
    await dockerOk(['network', 'create', '--label', LABEL, harness.network]);
    // --network-alias is what makes the host name "sftp" resolvable for the app.
    await dockerOk(['run', '-d', '--name', sftp.name, '--network', harness.network, '--network-alias', SFTP.host,
      '--label', LABEL, IMAGES.sftp]);
    await until(async () => (await docker(['exec', sftp.name, 'sh', '-c', 'nc -z 127.0.0.1 22'])).code === 0,
      { timeoutMs: 30000, label: 'the SFTP server to accept connections' });
    harness.started = true;
  },

  async stop() {
    harness.started = false;
    // Tests unmount what they mounted; sweep() catches the ones that failed,
    // and whatever a start that failed halfway had already created.
    await sweep();
  }
};

module.exports = harness;
