'use strict';
// The local-disk side: what the app does with a root-squashed NFS export, with
// a share that is not mounted, and with a share mounted after it started.
const assert = require('assert/strict');
const { test, describe } = require('../lib/runner');
const { seedPullRemote } = require('../lib/fixtures');

const LOCAL = '/local-pull/A';
const AS_ROOT_SQUASHED = [
  '644 65534:65534 /local-pull/A/.hidden',
  '644 65534:65534 /local-pull/A/one.bin',
  '644 65534:65534 /local-pull/A/sub/two.txt'
];

// Skips the test (through t) when the docker host cannot run an NFS server;
// otherwise empties the export so the test starts from nothing.
async function nfsOrSkip(h, t) {
  if (!(await h.nfs.ensure())) {
    t.skip(`NFS unavailable on this docker host: ${h.nfs.skipReason}`);
    return false;
  }
  await h.nfs.reset();
  return true;
}

// The first [Permissions] line the pull logged, once there is one.
const permsOutcome = (h, app) => h.until(async () =>
  (/\[Permissions\] (Successfully|Skipping|Error)[^\n]*/.exec(await app.log('pull')) || [])[0],
  { label: 'the permissions step to log its outcome' });

describe('local disk', () => {
  test('on root-squashed NFS, root skips ownership changes without logging an error', async (h, t) => {
    if (!(await nfsOrSkip(h, t))) return;
    await seedPullRemote(h);
    const mount = h.named('nfs1');
    const hostPath = await h.nfs.mount(mount);
    try {
      const app = await h.startApp({ pull: hostPath, env: { PUID: '0', PGID: '0' } });
      assert.equal((await app.exec('stat -f -c %T /local-pull')).trim(), 'nfs');
      await app.mkdir('/local-pull/A');
      await app.configure({ fixOwnership: true });

      const capability = await app.request('GET', `/api/ownership-capability?path=${encodeURIComponent('/local-pull/A')}`);
      assert.equal(capability.json.available, false);
      assert.match(capability.json.reason, /all NFS mounts/);

      const result = await app.run('p1-pull');
      const outcome = await permsOutcome(h, app);

      // The transfer works because the export is world-writable. Root was
      // squashed on the way in, so nothing lftp wrote is owned by PUID:PGID,
      // and chown cannot change that either.
      assert.equal(result.lastCompleted.status, 'success');
      assert.deepEqual(await app.files(LOCAL), AS_ROOT_SQUASHED);
      assert.deepEqual(await h.nfs.files('/export'), AS_ROOT_SQUASHED.map((l) => l.replace('/local-pull', '/export')));
      assert.match(outcome, /Skipping ownership fix: Ownership changes are skipped on all NFS mounts/);
      assert.doesNotMatch(await app.log('pull'), /Error fixing permissions/);
    } finally {
      await h.nfs.umount(mount);
    }
  });

  test('as the NFS job-folder owner, files keep that owner and ownership fixing is skipped', async (h, t) => {
    if (!(await nfsOrSkip(h, t))) return;
    await seedPullRemote(h);
    const mount = h.named('nfs-owner');
    const hostPath = await h.nfs.mount(mount);
    try {
      // Provision an owner-only job directory for the export owner.
      await h.nfs.exec('mkdir -p /export/A && chown 1000:1000 /export/A && chmod 0755 /export/A');
      const app = await h.startApp({ pull: hostPath, env: { PUID: '1000', PGID: '1000' } });
      await app.configure({ fixOwnership: true });

      const result = await app.run('p1-pull');
      const outcome = await permsOutcome(h, app);

      assert.equal(result.lastCompleted.status, 'success');
      assert.deepEqual(await app.files(LOCAL), [
        '644 1000:1000 /local-pull/A/.hidden',
        '644 1000:1000 /local-pull/A/one.bin',
        '644 1000:1000 /local-pull/A/sub/two.txt'
      ]);
      assert.match(outcome, /Skipping ownership fix: The app is running as a non-root user/);
      assert.doesNotMatch(await app.log('pull'), /Error fixing permissions/);
    } finally {
      await h.nfs.umount(mount);
    }
  });

  test('when the share is not mounted, a missing target blocks the pull before it writes to the host disk', async (h, t) => {
    if (!(await nfsOrSkip(h, t))) return;
    await seedPullRemote(h);
    const remoteBefore = await h.sftp.hashes('/downloads/A');
    // The host directory the share is normally mounted on, with the share
    // absent: an empty directory on the host's own disk. That is what the app
    // gets when docker starts before the mount does.
    const mount = h.named('nfs3');
    const hostPath = `/mnt/${mount}`;
    await h.nfs.hostExec(`mkdir -p ${hostPath} && chown 99:100 ${hostPath}`);
    try {
      const app = await h.startApp({ pull: hostPath });
      await app.configure();
      const result = await app.run('p1-pull');

      assert.equal(result.lastCompleted.status, 'failed (storage check)');
      assert.match(result.log, /local folder \/local-pull\/A does not exist/);
      const onHost = (await h.nfs.hostExec(`stat -f -c %T ${hostPath}; find ${hostPath} -mindepth 1 -print`)).trim();
      const [fstype, ...entries] = onHost.split('\n');
      assert.notEqual(fstype, 'nfs');
      assert.deepEqual(entries, [], 'the host directory was written before mount readiness was checked');
      assert.deepEqual(await h.sftp.hashes('/downloads/A'), remoteBefore, 'the remote folder changed');
    } finally {
      await h.nfs.hostExec(`rm -rf ${hostPath}`);
    }
  });

  test('a share mounted after the container started is invisible to it', async (h, t) => {
    if (!(await nfsOrSkip(h, t))) return;
    const mount = h.named('nfs4');
    const hostPath = `/mnt/${mount}`;
    await h.nfs.hostExec(`mkdir -p ${hostPath} && chown 99:100 ${hostPath}`);
    try {
      const app = await h.startApp({ pull: hostPath });
      const before = (await app.exec('stat -f -c %T /local-pull')).trim();

      await h.nfs.mount(mount);   // the NAS comes up late

      // From the host the share is there; inside the container it is not.
      assert.equal((await h.nfs.hostExec(`stat -f -c %T ${hostPath}`)).trim(), 'nfs');
      assert.equal((await app.exec('stat -f -c %T /local-pull')).trim(), before);
      await app.write('/local-pull/A/written-inside.txt', 'x');
      assert.deepEqual(await h.nfs.files('/export'), []);
    } finally {
      await h.nfs.umount(mount);
    }
  });

  test('the same late mount is visible with rslave propagation', async (h, t) => {
    if (!(await nfsOrSkip(h, t))) return;
    const mount = h.named('nfs5');
    const hostPath = `/mnt/${mount}`;
    await h.nfs.hostExec(`mkdir -p ${hostPath}`);
    try {
      const app = await h.startApp({ pull: hostPath, propagation: 'rslave' });
      await h.nfs.mount(mount);

      assert.equal((await app.exec('stat -f -c %T /local-pull')).trim(), 'nfs');
      await app.write('/local-pull/A/visible.txt', 'x');
      assert.deepEqual(await h.nfs.files('/export'), ['644 99:100 /export/A/visible.txt']);
    } finally {
      await h.nfs.umount(mount);
    }
  });

  test('with no mount at all, the pull is blocked before it writes into the container', async (h) => {
    await seedPullRemote(h);
    const app = await h.startApp({ pull: false });
    await app.configure();
    const result = await app.run('p1-pull');

    assert.equal(result.lastCompleted.status, 'failed (storage check)');
    assert.match(result.log, /local root \/local-pull does not exist/);
    assert.equal((await app.exec('test -e /local-pull && echo exists || echo absent')).trim(), 'absent');
    assert.equal((await app.exec('awk \'$2 == "/local-pull" {print "mounted"}\' /proc/mounts')).trim(), '');
  });

  test('a missing root sentinel blocks a pull until the sentinel appears', async (h) => {
    await seedPullRemote(h);
    const remoteBefore = await h.sftp.hashes('/downloads/A');
    const app = await h.startApp();
    await app.configure({}, { allowedLocalRoots: [
      { path: '/local-pull', sentinel: '.mount-ready' },
      { path: '/local-push' }
    ] });

    const blocked = await app.run('p1-pull');
    assert.equal(blocked.lastCompleted.status, 'failed (storage check)');
    assert.match(blocked.log, /mount sentinel \.mount-ready is missing/);
    assert.deepEqual(await h.sftp.hashes('/downloads/A'), remoteBefore);
    assert.deepEqual(await app.files(LOCAL), []);

    await app.write('/local-pull/.mount-ready', 'ready\n');
    const ready = await app.run('p1-pull');
    assert.equal(ready.lastCompleted.status, 'success');
    assert.deepEqual(await h.sftp.entries('/downloads/A'), []);
    assert.deepEqual((await app.files(LOCAL)).map((line) => line.split(' ').at(-1)).sort(), [
      `${LOCAL}/.hidden`, `${LOCAL}/one.bin`, `${LOCAL}/sub/two.txt`
    ]);
  });

  test('on a hung mount, a request for an uncached path waits alone and health keeps answering', async (h, t) => {
    if (!(await nfsOrSkip(h, t))) return;
    await seedPullRemote(h);
    const mount = h.named('nfs7');
    const hostPath = await h.nfs.mount(mount);
    const quick = { timeoutMs: 4000 };   // no answer within this counts as none
    const outcome = (p) => p.then((r) => r.status, (e) => `no answer (${e.name})`);
    const listing = (app, p) => outcome(app.request('GET',
      '/api/explorer/local?jobId=p1-pull&path=' + encodeURIComponent(p), undefined, {}, quick));
    const health = (app) => outcome(app.request('GET', '/api/health', undefined, {}, quick));
    try {
      const app = await h.startApp({ pull: hostPath });
      await app.configure();
      await app.mkdir('/local-pull/A');
      await app.run('p1-pull');   // the job folder and its files are in the kernel's cache now
      assert.equal(await health(app), 200);

      await h.nfs.isolate();

      // This request waits for the server, and nothing else does: every
      // filesystem call the request path makes is asynchronous (A38), so a
      // path the kernel has never looked up waits in the thread pool
      // instead of putting the main thread into state D.
      const cached = await listing(app, '');
      const healthAfterAsync = await health(app);
      const uncached = await listing(app, 'never/looked/up');
      const healthAfterUncached = await health(app);
      const main = (await app.procs()).find((p) => p.comm === 'MainThread');

      await h.nfs.restore();
      const recovered = await h.until(async () => (await health(app)) === 200,
        { timeoutMs: 60000, label: 'health to recover once the server is back' });

      assert.equal(cached, 'no answer (TimeoutError)');
      assert.equal(healthAfterAsync, 200);
      assert.equal(uncached, 'no answer (TimeoutError)');
      assert.equal(healthAfterUncached, 200, 'the uncached request froze the app');
      assert.notEqual(main.state, 'D');
      assert.equal(recovered, true);
      t.note(`mount hung: a request for an uncached path got no answer, health kept answering ` +
        `${healthAfterUncached}, main thread state ${main.state}`);
    } finally {
      await h.nfs.restore().catch(() => {});
      await h.nfs.umount(mount);
    }
  });
});
