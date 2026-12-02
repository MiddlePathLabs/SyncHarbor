'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  DEFAULT_ALLOWED_LOCAL_ROOTS,
  normalizeAllowedLocalRoots,
  validateLocalPathLexically,
  resolveAllowedLocalPath,
  resolveExplorerPath,
  checkLocalPathReadiness,
  checkLocalPathFilesystemType,
  applyLocalPathPolicy,
  applySentinelEnv
} = require('../../lib/local-paths.js');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-local-paths-'));
}

function makeLink(target, link) {
  fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
}

test('allowed local roots reject relative paths, /, and sentinels that escape their root', () => {
  assert.throws(() => normalizeAllowedLocalRoots(['relative']), /absolute path/);
  assert.throws(() => normalizeAllowedLocalRoots(['/']), /other than \//);
  assert.throws(() => normalizeAllowedLocalRoots([{ path: '/safe', sentinel: '../outside' }]), /stay inside/);
  assert.deepEqual(normalizeAllowedLocalRoots(DEFAULT_ALLOWED_LOCAL_ROOTS), [
    { path: path.resolve('/local-pull'), sentinel: null },
    { path: path.resolve('/local-push'), sentinel: null }
  ]);
});

test('local folders must be absolute, non-root, and lexically under an allowed root', () => {
  const root = path.join(tempDir(), 'share');
  assert.equal(validateLocalPathLexically(path.join(root, 'A'), [root]).allowed, true);
  assert.equal(validateLocalPathLexically(root, [root]).allowed, true);
  assert.equal(validateLocalPathLexically(path.join(root, '..', 'outside'), [root]).allowed, false);
  assert.equal(validateLocalPathLexically('relative/path', [root]).allowed, false);
  assert.equal(validateLocalPathLexically(path.parse(root).root, [root]).allowed, false);
});

test('the lexical boot pass preserves a canonical storage block for async revalidation', () => {
  const job = {
    id: 'p1-pull',
    direction: 'pull',
    target: '/local-pull/A',
    enabled: false,
    storageBlocked: true,
    storageBlockedReason: 'The folder previously resolved outside the allowed root.'
  };
  const config = { allowedLocalRoots: DEFAULT_ALLOWED_LOCAL_ROOTS, jobs: [job] };

  const result = applyLocalPathPolicy(config);

  assert.equal(result.changed, false);
  assert.equal(job.storageBlocked, true);
  assert.match(job.storageBlockedReason, /previously resolved outside/);
});

test('real path resolution refuses an in-root symlink that points outside the allowed root', async () => {
  const parent = tempDir();
  const root = path.join(parent, 'allowed');
  const outside = path.join(parent, 'outside');
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'victim.txt'), 'keep');
  makeLink(outside, path.join(root, 'escape'));

  const result = await resolveAllowedLocalPath(path.join(root, 'escape', 'victim.txt'), [root]);
  assert.equal(result.allowed, false);
  assert.match(result.error, /resolves outside/);
  assert.equal(fs.readFileSync(path.join(outside, 'victim.txt'), 'utf8'), 'keep');
});

test('missing descendants resolve through their real existing ancestor', async () => {
  const parent = tempDir();
  const root = path.join(parent, 'allowed');
  fs.mkdirSync(root);

  const result = await resolveAllowedLocalPath(path.join(root, 'not-yet', 'created'), [root]);
  assert.equal(result.allowed, true);
  assert.equal(result.realPath, path.join(root, 'not-yet', 'created'));
});

test('explorer paths stay inside both the job folder and the canonical allowed root', async () => {
  const parent = tempDir();
  const root = path.join(parent, 'allowed');
  const job = path.join(root, 'job');
  const outside = path.join(parent, 'outside');
  fs.mkdirSync(job, { recursive: true });
  fs.mkdirSync(path.join(job, 'real'));
  fs.mkdirSync(outside);
  makeLink(outside, path.join(job, 'escape'));
  makeLink(path.join(job, 'real'), path.join(job, 'alias'));

  const nested = await resolveExplorerPath(job, path.join(job, 'new', 'folder'), [root]);
  assert.equal(nested.allowed, true);
  assert.equal(nested.isBase, false);

  const throughAlias = await resolveExplorerPath(job, path.join(job, 'alias', 'new'), [root]);
  assert.equal(throughAlias.allowed, true);
  assert.equal(throughAlias.path, path.join(job, 'real', 'new'));
  assert.equal(throughAlias.realPath, path.join(job, 'real', 'new'));

  const throughLink = await resolveExplorerPath(job, path.join(job, 'escape', 'victim.txt'), [root]);
  assert.equal(throughLink.allowed, false);
  assert.match(throughLink.error, /outside the configured allowed local roots|outside the job local folder/);

  const traversal = await resolveExplorerPath(job, path.join(job, '..', 'outside'), [root]);
  assert.equal(traversal.allowed, false);
  assert.match(traversal.error, /leaves the job local folder/);
});

test('path resolution returns not-ready when a filesystem operation exceeds its timeout', async () => {
  const parent = tempDir();
  const root = path.join(parent, 'allowed');
  fs.mkdirSync(root);
  const fsPromises = {
    realpath: () => new Promise(() => {}),
    stat: fs.promises.stat.bind(fs.promises)
  };
  const result = await resolveAllowedLocalPath(path.join(root, 'job'), [root], { fsPromises, timeoutMs: 15 });
  assert.equal(result.allowed, false);
  assert.equal(result.code, 'ETIMEDOUT');
  assert.match(result.error, /timed out/);
});

test('concurrent checks share a stalled root lookup until that lookup recovers', async () => {
  const parent = tempDir();
  const root = path.join(parent, 'allowed');
  const jobPath = path.join(root, 'job');
  fs.mkdirSync(jobPath, { recursive: true });
  let rootCalls = 0;
  let recoverRoot;
  const fsPromises = {
    realpath(value) {
      if (value === root) {
        rootCalls++;
        if (rootCalls === 1) {
          return new Promise((resolve) => { recoverRoot = () => resolve(root); });
        }
      }
      return fs.promises.realpath(value);
    },
    stat: fs.promises.stat.bind(fs.promises)
  };

  const [first, second] = await Promise.all([
    resolveAllowedLocalPath(jobPath, [root], { fsPromises, timeoutMs: 20 }),
    resolveAllowedLocalPath(jobPath, [root], { fsPromises, timeoutMs: 20 })
  ]);
  assert.equal(first.code, 'ETIMEDOUT');
  assert.equal(second.code, 'ETIMEDOUT');
  assert.equal(rootCalls, 1);

  recoverRoot();
  await new Promise((resolve) => setImmediate(resolve));
  const recovered = await resolveAllowedLocalPath(jobPath, [root], { fsPromises, timeoutMs: 100 });
  assert.equal(recovered.allowed, true);
  await new Promise((resolve) => setImmediate(resolve));
  const rechecked = await resolveAllowedLocalPath(jobPath, [root], { fsPromises, timeoutMs: 100 });
  assert.equal(rechecked.allowed, true);
  assert.equal(rootCalls, 2);
});

test('a healthy path checks its own root before an unrelated stalled root', async () => {
  const parent = tempDir();
  const stalledRoot = path.join(parent, 'pull');
  const healthyRoot = path.join(parent, 'push');
  const jobPath = path.join(healthyRoot, 'job');
  fs.mkdirSync(jobPath, { recursive: true });
  let stalledRootProbed = false;
  const fsPromises = {
    realpath(value) {
      if (value === stalledRoot) {
        stalledRootProbed = true;
        return new Promise(() => {});
      }
      return fs.promises.realpath(value);
    },
    stat: fs.promises.stat.bind(fs.promises)
  };

  const result = await resolveAllowedLocalPath(jobPath, [stalledRoot, healthyRoot], {
    fsPromises,
    timeoutMs: 40
  });

  assert.equal(result.allowed, true);
  assert.equal(result.root.path, healthyRoot);
  assert.equal(stalledRootProbed, false);
});

test('local path readiness accepts an existing writable folder with free space', async () => {
  const root = tempDir();
  const target = path.join(root, 'job');
  fs.mkdirSync(target);
  const resolved = await resolveAllowedLocalPath(target, [root]);

  const result = await checkLocalPathReadiness(resolved);

  assert.equal(result.ready, true);
  assert.ok(result.freeBytes > 0n);
});

test('local path readiness blocks a missing target folder', async () => {
  const root = tempDir();
  const resolved = await resolveAllowedLocalPath(path.join(root, 'missing'), [root]);

  const result = await checkLocalPathReadiness(resolved);

  assert.equal(result.ready, false);
  assert.match(result.error, /local folder .* does not exist/);
});

test('local path readiness requires the configured sentinel file', async () => {
  const root = tempDir();
  const target = path.join(root, 'job');
  fs.mkdirSync(target);
  const roots = [{ path: root, sentinel: '.mount-ready' }];
  const resolved = await resolveAllowedLocalPath(target, roots);

  const missing = await checkLocalPathReadiness(resolved);
  assert.equal(missing.ready, false);
  assert.match(missing.error, /mount sentinel \.mount-ready is missing/);

  fs.writeFileSync(path.join(root, '.mount-ready'), 'ready');
  const ready = await checkLocalPathReadiness(resolved);
  assert.equal(ready.ready, true);
});

test('local path readiness blocks a filesystem with no available bytes', async () => {
  const root = tempDir();
  const target = path.join(root, 'job');
  fs.mkdirSync(target);
  const resolved = await resolveAllowedLocalPath(target, [root]);
  const fsPromises = {
    realpath: fs.promises.realpath.bind(fs.promises),
    stat: fs.promises.stat.bind(fs.promises),
    access: fs.promises.access.bind(fs.promises),
    statfs: async () => ({ bavail: 0, bsize: 4096 })
  };

  const result = await checkLocalPathReadiness(resolved, { fsPromises });

  assert.equal(result.ready, false);
  assert.match(result.error, /has no free space/);
});

test('local path filesystem type check identifies NFS asynchronously', async () => {
  const result = await checkLocalPathFilesystemType('/local-push/up', {
    fsPromises: { statfs: async () => ({ type: 0x6969 }) }
  });

  assert.deepEqual(result, { available: true, type: 0x6969, isNfs: true });
});

test('local path filesystem type check rejects an absent type value', async () => {
  const result = await checkLocalPathFilesystemType('/local-push/up', {
    fsPromises: { statfs: async () => ({ type: null }) }
  });

  assert.equal(result.available, false);
  assert.match(result.error, /could not be determined/);
});

test('local path filesystem type and readiness checks share an in-flight statfs call', async () => {
  const root = tempDir();
  const target = path.join(root, 'job');
  fs.mkdirSync(target);
  const resolved = await resolveAllowedLocalPath(target, [root]);
  let calls = 0;
  let release;
  const fsPromises = {
    realpath: fs.promises.realpath.bind(fs.promises),
    stat: fs.promises.stat.bind(fs.promises),
    access: fs.promises.access.bind(fs.promises),
    statfs: () => {
      calls++;
      return new Promise((resolve) => { release = () => resolve({ type: 0x6969, bavail: 1, bsize: 4096 }); });
    }
  };
  const filesystem = checkLocalPathFilesystemType(target, { fsPromises, timeoutMs: 1000 });
  const readiness = checkLocalPathReadiness(resolved, { fsPromises, timeoutMs: 1000 });
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal(calls, 1);
  release();
  assert.deepEqual(await filesystem, { available: true, type: 0x6969, isNfs: true });
  assert.equal((await readiness).ready, true);
});

test('local path filesystem type check bounds a hung statfs request', async () => {
  const started = Date.now();
  const result = await checkLocalPathFilesystemType('/local-push/up', {
    timeoutMs: 10,
    fsPromises: { statfs: () => new Promise(() => {}) }
  });

  assert.equal(result.available, false);
  assert.equal(result.code, 'ETIMEDOUT');
  assert.match(result.error, /timed out after 10ms/);
  assert.ok(Date.now() - started < 500);
});

test('local path readiness blocks a folder that is not writable', async () => {
  const root = tempDir();
  const target = path.join(root, 'job');
  fs.mkdirSync(target);
  const resolved = await resolveAllowedLocalPath(target, [root]);
  const fsPromises = {
    realpath: fs.promises.realpath.bind(fs.promises),
    stat: fs.promises.stat.bind(fs.promises),
    access: async (value) => {
      if (value === target) {
        const error = new Error('permission denied');
        error.code = 'EACCES';
        throw error;
      }
      return fs.promises.access(value, fs.constants.W_OK);
    },
    statfs: async () => ({ bavail: 1, bsize: 4096 })
  };

  const result = await checkLocalPathReadiness(resolved, { fsPromises });

  assert.equal(result.ready, false);
  assert.match(result.error, /local folder .* is not writable/);
  // The reason comes with it, so the user can tell a permission problem
  // from a read-only mount.
  assert.match(result.error, /EACCES/);
});

test('local path readiness refuses a sentinel that resolves outside the configured root', async () => {
  const parent = tempDir();
  const root = path.join(parent, 'root');
  const outside = path.join(parent, 'outside');
  const target = path.join(root, 'job');
  fs.mkdirSync(target, { recursive: true });
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'ready'), 'ready');
  makeLink(outside, path.join(root, '.sentinels'));
  const resolved = await resolveAllowedLocalPath(target, [{ path: root, sentinel: '.sentinels/ready' }]);

  const result = await checkLocalPathReadiness(resolved);

  assert.equal(result.ready, false);
  assert.match(result.error, /mount sentinel \.sentinels\/ready resolves outside/);
});

test('local path readiness treats a hung filesystem check as not ready', async () => {
  const root = tempDir();
  const target = path.join(root, 'job');
  fs.mkdirSync(target);
  const resolved = await resolveAllowedLocalPath(target, [root]);
  const fsPromises = {
    realpath: fs.promises.realpath.bind(fs.promises),
    stat: fs.promises.stat.bind(fs.promises),
    access: fs.promises.access.bind(fs.promises),
    statfs: () => new Promise(() => {})
  };

  const result = await checkLocalPathReadiness(resolved, { fsPromises, timeoutMs: 20 });

  assert.equal(result.ready, false);
  assert.equal(result.code, 'ETIMEDOUT');
  assert.match(result.error, /storage check timed out/);
});

test('local path readiness allows a writable job folder under a root the app cannot write to', async () => {
  const root = tempDir();
  const target = path.join(root, 'Movies');
  fs.mkdirSync(target);
  const resolved = await resolveAllowedLocalPath(target, [root]);
  const fsPromises = {
    realpath: fs.promises.realpath.bind(fs.promises),
    stat: fs.promises.stat.bind(fs.promises),
    access: async (value) => {
      if (value === resolved.root.realPath) {
        const error = new Error('permission denied');
        error.code = 'EACCES';
        throw error;
      }
      return fs.promises.access(value, fs.constants.W_OK);
    },
    statfs: async () => ({ bavail: 1, bsize: 4096 })
  };

  const result = await checkLocalPathReadiness(resolved, { fsPromises });

  assert.equal(result.ready, true);
});

// Roots as normalizeAllowedLocalRoots stores them on this platform.
const r = (value) => path.resolve(value);
const DEFAULT_ROOTS = [
  { path: r('/local-pull'), sentinel: null },
  { path: r('/local-push'), sentinel: null }
];

test('the sentinel environment leaves the roots alone when it is not set', () => {
  const stored = [{ path: r('/local-pull'), sentinel: '.from-file' }, { path: r('/local-push'), sentinel: null }];
  const result = applySentinelEnv(stored, {});
  assert.equal(result.changed, false);
  assert.deepEqual(result.roots, stored);
});

test('LOCAL_PULL_SENTINEL sets the sentinel of /local-pull only', () => {
  const result = applySentinelEnv(DEFAULT_ROOTS, { LOCAL_PULL_SENTINEL: ' .nfs-ready ' });
  assert.equal(result.changed, true);
  assert.deepEqual(result.roots, [
    { path: r('/local-pull'), sentinel: '.nfs-ready' },
    { path: r('/local-push'), sentinel: null }
  ]);
});

test('an empty sentinel variable clears a sentinel set in the file', () => {
  const stored = [{ path: r('/local-pull'), sentinel: '.nfs-ready' }, { path: r('/local-push'), sentinel: '.push-ready' }];
  const result = applySentinelEnv(stored, { LOCAL_PUSH_SENTINEL: '' });
  assert.equal(result.changed, true);
  assert.deepEqual(result.roots, [
    { path: r('/local-pull'), sentinel: '.nfs-ready' },
    { path: r('/local-push'), sentinel: null }
  ]);
});

test('a sentinel variable that already matches the file changes nothing', () => {
  const stored = [{ path: r('/local-pull'), sentinel: '.nfs-ready' }, { path: r('/local-push'), sentinel: null }];
  assert.equal(applySentinelEnv(stored, { LOCAL_PULL_SENTINEL: '.nfs-ready' }).changed, false);
});

test('a sentinel variable for a root that is not configured is reported, not added', () => {
  const stored = [{ path: r('/local-push'), sentinel: null }];
  const result = applySentinelEnv(stored, { LOCAL_PULL_SENTINEL: '.nfs-ready' });
  assert.equal(result.changed, false);
  assert.deepEqual(result.roots, stored);
  assert.deepEqual(result.missing, [{ name: 'LOCAL_PULL_SENTINEL', root: '/local-pull' }]);
});

test('a sentinel variable that is absolute or leaves its root is refused', () => {
  assert.throws(() => applySentinelEnv(DEFAULT_ROOTS, { LOCAL_PULL_SENTINEL: '/etc/hostname' }), /LOCAL_PULL_SENTINEL: .*relative path/);
  assert.throws(() => applySentinelEnv(DEFAULT_ROOTS, { LOCAL_PULL_SENTINEL: '../outside' }), /LOCAL_PULL_SENTINEL: .*inside that root/);
});
