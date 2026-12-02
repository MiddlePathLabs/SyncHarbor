'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_ALLOWED_LOCAL_ROOTS = Object.freeze([
  Object.freeze({ path: '/local-pull', sentinel: null }),
  Object.freeze({ path: '/local-push', sentinel: null })
]);

const DEFAULT_PATH_CHECK_TIMEOUT_MS = 5000;
const NFS_SUPER_MAGIC = 0x6969;
const rootResolutionInflight = new WeakMap();
const pathResolutionInflight = new WeakMap();
const rootReadinessInflight = new WeakMap();
const targetReadinessInflight = new WeakMap();
const targetFilesystemInflight = new WeakMap();

function absoluteNonRoot(value) {
  if (typeof value !== 'string' || value.trim() === '' || value.includes('\0')) return null;
  if (!path.isAbsolute(value)) return null;
  const resolved = path.resolve(value);
  if (resolved === path.parse(resolved).root) return null;
  return resolved;
}

function isPathWithin(base, candidate) {
  const relative = path.relative(base, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function normalizeAllowedLocalRoots(value = DEFAULT_ALLOWED_LOCAL_ROOTS) {
  if (!Array.isArray(value)) throw new Error('allowedLocalRoots must be an array.');
  return value.map((entry, index) => {
    const rootPath = absoluteNonRoot(typeof entry === 'string' ? entry : entry && entry.path);
    if (!rootPath) {
      throw new Error(`Allowed local root ${index + 1} must be an absolute path other than /.`);
    }
    const sentinelValue = typeof entry === 'object' && entry !== null ? entry.sentinel : null;
    if (sentinelValue !== null && sentinelValue !== undefined &&
        (typeof sentinelValue !== 'string' || sentinelValue.trim() === '' ||
         path.isAbsolute(sentinelValue) || sentinelValue.includes('\0'))) {
      throw new Error(`The sentinel for allowed local root ${rootPath} must be a non-empty relative path.`);
    }
    const sentinel = sentinelValue == null ? null : String(sentinelValue);
    const sentinelPath = sentinel ? path.resolve(rootPath, sentinel) : null;
    if (sentinelPath && !isPathWithin(rootPath, sentinelPath)) {
      throw new Error(`The sentinel for allowed local root ${rootPath} must stay inside that root.`);
    }
    return { path: rootPath, sentinel };
  });
}

function validateLocalPathLexically(value, roots = DEFAULT_ALLOWED_LOCAL_ROOTS) {
  const candidate = absoluteNonRoot(value);
  if (!candidate) {
    return { allowed: false, error: 'Local folders must be absolute paths other than /.' };
  }
  let allowedRoots;
  try {
    allowedRoots = normalizeAllowedLocalRoots(roots);
  } catch (err) {
    return { allowed: false, error: err.message };
  }
  if (allowedRoots.some((root) => isPathWithin(root.path, candidate))) {
    return { allowed: true, path: candidate };
  }
  return { allowed: false, error: `${candidate} is outside the configured allowed local roots.` };
}

function withTimeout(promise, timeoutMs, label) {
  let timer;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        const err = new Error(`${label} did not respond within ${timeoutMs}ms.`);
        err.code = 'ETIMEDOUT';
        reject(err);
      }, timeoutMs);
    })
  ]).finally(() => clearTimeout(timer));
}

function timeoutBudget(timeoutMs) {
  const duration = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : DEFAULT_PATH_CHECK_TIMEOUT_MS;
  const deadline = Date.now() + duration;
  return (label) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      const err = new Error(`${label} did not respond within ${duration}ms.`);
      err.code = 'ETIMEDOUT';
      throw err;
    }
    return remaining;
  };
}

async function realpathOrNearest(value, { fsPromises = fs.promises, remaining } = {}) {
  let current = path.resolve(value);
  const suffix = [];
  for (;;) {
    try {
      const resolved = await withTimeout(fsPromises.realpath(current), remaining(`Resolving ${current}`), `Resolving ${current}`);
      return path.resolve(resolved, ...suffix);
    } catch (err) {
      if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw err;
      const parent = path.dirname(current);
      if (parent === current) throw err;
      suffix.unshift(path.basename(current));
      current = parent;
    }
  }
}

async function realpathOrNearestUnbounded(value, fsPromises) {
  let current = path.resolve(value);
  const suffix = [];
  for (;;) {
    try {
      const resolved = await fsPromises.realpath(current);
      return path.resolve(resolved, ...suffix);
    } catch (err) {
      if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw err;
      const parent = path.dirname(current);
      if (parent === current) throw err;
      suffix.unshift(path.basename(current));
      current = parent;
    }
  }
}

function resolvePathRealPath(value, fsPromises, remaining) {
  let byPath = pathResolutionInflight.get(fsPromises);
  if (!byPath) {
    byPath = new Map();
    pathResolutionInflight.set(fsPromises, byPath);
  }
  const absolutePath = path.resolve(value);
  let pending = byPath.get(absolutePath);
  if (!pending) {
    pending = realpathOrNearestUnbounded(absolutePath, fsPromises);
    byPath.set(absolutePath, pending);
    pending.finally(() => {
      if (byPath.get(absolutePath) === pending) byPath.delete(absolutePath);
    }).catch(() => {});
  }
  const label = `Resolving ${absolutePath}`;
  return withTimeout(pending, remaining(label), label);
}

async function inspectRoot(rootPath, fsPromises) {
  const realPath = await realpathOrNearestUnbounded(rootPath, fsPromises);
  try {
    const stats = await fsPromises.stat(realPath);
    return { realPath, exists: true, isDirectory: stats.isDirectory() };
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') {
      return { realPath, exists: false, isDirectory: false };
    }
    throw err;
  }
}

function resolveRootInfo(rootPath, fsPromises, remaining) {
  let byPath = rootResolutionInflight.get(fsPromises);
  if (!byPath) {
    byPath = new Map();
    rootResolutionInflight.set(fsPromises, byPath);
  }
  let pending = byPath.get(rootPath);
  if (!pending) {
    // Keep an underlying operation alive after an individual caller times
    // out. A hard NFS lookup cannot be cancelled; sharing it prevents each
    // scheduled job from filling another libuv worker while the server is
    // away. When the mount responds, the same promise completes and is
    // removed so later checks can observe the recovered root.
    pending = inspectRoot(rootPath, fsPromises);
    byPath.set(rootPath, pending);
    pending.finally(() => {
      if (byPath.get(rootPath) === pending) byPath.delete(rootPath);
    }).catch(() => {});
  }
  const label = `Checking allowed root ${rootPath}`;
  return withTimeout(pending, remaining(label), label);
}

async function resolveAllowedLocalPath(value, roots = DEFAULT_ALLOWED_LOCAL_ROOTS, options = {}) {
  const candidate = absoluteNonRoot(value);
  if (!candidate) return { allowed: false, error: 'Local folders must be absolute paths other than /.' };

  let allowedRoots;
  try {
    allowedRoots = normalizeAllowedLocalRoots(roots);
  } catch (err) {
    return { allowed: false, error: err.message };
  }

  const fsPromises = options.fsPromises || fs.promises;
  const remaining = timeoutBudget(options.timeoutMs);
  try {
    // A job normally lives under one configured root. Check that root before
    // roots which cannot contain its configured or canonical path: an
    // unrelated hard mount must not hold up a healthy job on another root.
    // Keep the remaining roots as a bounded canonical-alias fallback.
    let orderedRoots = allowedRoots
      .map((root, index) => ({
        root,
        index,
        containsCandidate: isPathWithin(root.path, candidate)
      }))
      .sort((a, b) => Number(b.containsCandidate) - Number(a.containsCandidate) ||
        (b.containsCandidate ? a.root.path.length - b.root.path.length : a.index - b.index));
    let candidateRealPath = null;
    if (!orderedRoots.some((entry) => entry.containsCandidate)) {
      // An input path may be a symlink alias of a configured root. Resolve it
      // first so the canonical root can be considered before unrelated roots.
      candidateRealPath = await resolvePathRealPath(candidate, fsPromises, remaining);
      orderedRoots.sort((a, b) =>
        Number(isPathWithin(b.root.path, candidateRealPath)) - Number(isPathWithin(a.root.path, candidateRealPath)) || a.index - b.index);
    }
    for (const entry of orderedRoots) {
      const root = entry.root;
      const rootInfo = await resolveRootInfo(root.path, fsPromises, remaining);
      if (rootInfo.exists && !rootInfo.isDirectory) continue;
      // A missing bind mount may leave the configured root absent inside the
      // container. Its lexical location can still be saved; the run's
      // readiness check will refuse to use it until the mount appears.
      if (candidateRealPath === null) {
        candidateRealPath = await resolvePathRealPath(candidate, fsPromises, remaining);
      }
      if (isPathWithin(rootInfo.realPath, candidateRealPath)) {
        return {
          allowed: true,
          path: candidate,
          realPath: candidateRealPath,
          root: { ...root, realPath: rootInfo.realPath, exists: rootInfo.exists }
        };
      }
    }
    return { allowed: false, error: `${candidate} resolves outside the configured allowed local roots.` };
  } catch (err) {
    const reason = err.code === 'ETIMEDOUT' ? 'timed out while resolving the local path' : err.message;
    return { allowed: false, error: `Could not safely resolve ${candidate}: ${reason}.`, code: err.code };
  }
}

async function resolveExplorerPath(baseValue, candidateValue, roots, options = {}) {
  const base = absoluteNonRoot(baseValue);
  if (!base) return { allowed: false, error: 'The job local folder must be an absolute path other than /.' };
  const candidate = path.isAbsolute(candidateValue)
    ? path.resolve(candidateValue)
    : path.resolve(base, candidateValue);
  if (!isPathWithin(base, candidate)) {
    return { allowed: false, error: 'Access denied: path leaves the job local folder.' };
  }

  const baseResult = await resolveAllowedLocalPath(base, roots, options);
  if (!baseResult.allowed) return baseResult;
  const candidateResult = await resolveAllowedLocalPath(candidate, roots, options);
  if (!candidateResult.allowed) return candidateResult;
  if (!isPathWithin(baseResult.realPath, candidateResult.realPath)) {
    return { allowed: false, error: 'Access denied: path resolves outside the job local folder.' };
  }
  return {
    allowed: true,
    // Filesystem operations should use the exact canonical path that passed
    // containment, rather than re-following a mutable symlink afterward.
    path: candidateResult.realPath,
    realPath: candidateResult.realPath,
    baseRealPath: baseResult.realPath,
    isBase: candidateResult.realPath === baseResult.realPath,
    root: candidateResult.root
  };
}

function sharedCheck(inflight, fsPromises, key, check) {
  let byKey = inflight.get(fsPromises);
  if (!byKey) {
    byKey = new Map();
    inflight.set(fsPromises, byKey);
  }
  let pending = byKey.get(key);
  if (!pending) {
    pending = Promise.resolve().then(check);
    byKey.set(key, pending);
    pending.finally(() => {
      if (byKey.get(key) === pending) byKey.delete(key);
    }).catch(() => {});
  }
  return pending;
}

function availableBytes(stats) {
  const available = stats && stats.bavail;
  const blockSize = stats && stats.bsize;
  if ((!Number.isInteger(available) && typeof available !== 'bigint') ||
      (!Number.isInteger(blockSize) && typeof blockSize !== 'bigint') ||
      available < 0 || blockSize <= 0) return null;
  try {
    return BigInt(available) * BigInt(blockSize);
  } catch (err) {
    return null;
  }
}

function targetFilesystemStats(targetPath, fsPromises) {
  return sharedCheck(targetFilesystemInflight, fsPromises, targetPath, () => fsPromises.statfs(targetPath));
}

async function checkLocalPathFilesystemType(targetPath, options = {}) {
  if (typeof targetPath !== 'string' || targetPath === '') {
    return { available: false, error: 'The local folder path is required to check its filesystem type.' };
  }
  const fsPromises = options.fsPromises || fs.promises;
  if (!fsPromises || typeof fsPromises.statfs !== 'function') {
    return { available: false, error: 'The filesystem type could not be checked.' };
  }
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : DEFAULT_PATH_CHECK_TIMEOUT_MS;
  try {
    const stats = await withTimeout(
      targetFilesystemStats(targetPath, fsPromises),
      timeoutMs,
      `Checking filesystem type of ${targetPath}`
    );
    const rawType = stats && stats.type;
    if ((typeof rawType !== 'number' && typeof rawType !== 'bigint') || !Number.isFinite(Number(rawType))) {
      return { available: false, error: `The filesystem type of ${targetPath} could not be determined.` };
    }
    const type = Number(rawType);
    return { available: true, type, isNfs: type === NFS_SUPER_MAGIC };
  } catch (err) {
    const reason = err.code === 'ETIMEDOUT'
      ? `The filesystem type check for ${targetPath} timed out after ${timeoutMs}ms.`
      : `The filesystem type of ${targetPath} could not be checked: ${err.message}`;
    return { available: false, error: reason, code: err.code };
  }
}

// Who the check ran as and what the kernel said, so "not writable" points at
// its cause: a folder owned by another user (EACCES), or a read-only mount -
// a :ro bind or a read-only export (EROFS).
function notWritableReason(err) {
  const parts = [];
  if (typeof process.getuid === 'function') {
    parts.push(`running as uid ${process.getuid()}, gid ${process.getgid()}`);
  }
  if (err && err.code === 'EROFS') parts.push('the filesystem is mounted read-only');
  else if (err && err.code) parts.push(err.code);
  return parts.length ? ` (${parts.join('; ')})` : '';
}

async function inspectRootReadiness(root, fsPromises) {
  if (!root || typeof root.realPath !== 'string') {
    return { ready: false, error: 'The configured local root could not be resolved.' };
  }
  let rootStats;
  try {
    rootStats = await fsPromises.stat(root.realPath);
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') {
      return { ready: false, error: `The local root ${root.path} does not exist.` };
    }
    throw err;
  }
  if (!rootStats.isDirectory()) {
    return { ready: false, error: `The local root ${root.path} is not a directory.` };
  }
  // No write check on the root: files land in the job's own folder, which
  // inspectTargetReadiness checks. A root owned by root with a job folder the
  // app's user can write to (an Unraid share mapped whole, say) is a working
  // setup, and refusing it here blocked every job under it.

  if (root.sentinel) {
    const sentinelPath = path.resolve(root.realPath, root.sentinel);
    let sentinelRealPath;
    try {
      sentinelRealPath = await fsPromises.realpath(sentinelPath);
    } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') {
        return { ready: false, error: `The mount sentinel ${root.sentinel} is missing from ${root.path}.` };
      }
      throw err;
    }
    if (!isPathWithin(root.realPath, path.resolve(sentinelRealPath))) {
      return { ready: false, error: `The mount sentinel ${root.sentinel} resolves outside ${root.path}.` };
    }
    const sentinelStats = await fsPromises.stat(sentinelRealPath);
    if (!sentinelStats.isFile()) {
      return { ready: false, error: `The mount sentinel ${root.sentinel} is not a file.` };
    }
  }
  return { ready: true };
}

async function inspectTargetReadiness(targetPath, fsPromises) {
  let targetStats;
  try {
    targetStats = await fsPromises.stat(targetPath);
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') {
      return { ready: false, error: `The local folder ${targetPath} does not exist.` };
    }
    throw err;
  }
  if (!targetStats.isDirectory()) {
    return { ready: false, error: `The local folder ${targetPath} is not a directory.` };
  }
  try {
    await fsPromises.access(targetPath, fs.constants.W_OK);
  } catch (err) {
    return { ready: false, error: `The local folder ${targetPath} is not writable${notWritableReason(err)}.` };
  }

  const targetFs = await targetFilesystemStats(targetPath, fsPromises);
  const freeBytes = availableBytes(targetFs);
  if (freeBytes === null) {
    return { ready: false, error: `Free space could not be checked on ${targetPath}.` };
  }
  if (freeBytes <= 0n) {
    return { ready: false, error: `The local folder ${targetPath} has no free space.` };
  }
  return { ready: true, freeBytes };
}

async function checkLocalPathReadiness(pathResult, options = {}) {
  if (!pathResult || !pathResult.allowed) {
    return { ready: false, error: 'The local path did not pass containment checks.' };
  }
  const fsPromises = options.fsPromises || fs.promises;
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : DEFAULT_PATH_CHECK_TIMEOUT_MS;
  const remaining = timeoutBudget(timeoutMs);
  const root = pathResult.root;
  const targetPath = pathResult.realPath;
  try {
    const rootKey = `${root && root.realPath || ''}\0${root && root.sentinel || ''}`;
    const rootCheck = await withTimeout(
      sharedCheck(rootReadinessInflight, fsPromises, rootKey, () => inspectRootReadiness(root, fsPromises)),
      remaining(`Checking local root ${root && root.path || '(unknown)'}`),
      `Checking local root ${root && root.path || '(unknown)'}`
    );
    if (!rootCheck.ready) return rootCheck;

    const targetCheck = await withTimeout(
      sharedCheck(targetReadinessInflight, fsPromises, targetPath, () => inspectTargetReadiness(targetPath, fsPromises)),
      remaining(`Checking local folder ${targetPath}`),
      `Checking local folder ${targetPath}`
    );
    return targetCheck;
  } catch (err) {
    const message = err.code === 'ETIMEDOUT'
      ? `The local storage check timed out after ${timeoutMs}ms.`
      : `The local storage could not be checked: ${err.message}`;
    return { ready: false, error: message, code: err.code };
  }
}

async function validateJobLocalPaths(job, roots, options = {}) {
  if (!job || typeof job !== 'object') return { allowed: false, error: 'Job is invalid.' };
  const localPath = job.direction === 'pull' ? job.target : job.direction === 'push' ? job.source : null;
  if (!localPath) return { allowed: false, error: 'Job direction must be push or pull.' };
  return resolveAllowedLocalPath(localPath, roots, options);
}

function localFolderForJob(job) {
  return job && job.direction === 'pull' ? job.target : job && job.direction === 'push' ? job.source : null;
}

function applyLocalPathPolicy(config) {
  const roots = config && config.allowedLocalRoots !== undefined
    ? config.allowedLocalRoots
    : DEFAULT_ALLOWED_LOCAL_ROOTS;
  const blocked = [];
  let changed = false;
  for (const job of (config && Array.isArray(config.jobs) ? config.jobs : [])) {
    if (!job || typeof job !== 'object') continue;
    const result = validateLocalPathLexically(localFolderForJob(job), roots);
    if (!result.allowed) {
      const reason = result.error || 'The local folder is outside the configured allowed roots.';
      if (job.enabled !== false || job.storageBlocked !== true || job.storageBlockedReason !== reason) changed = true;
      job.enabled = false;
      job.storageBlocked = true;
      job.storageBlockedReason = reason;
      blocked.push({ jobId: job.id || '(unknown)', path: localFolderForJob(job), reason });
    }
  }
  return { changed, blocked };
}

// The mount sentinels set from the environment, so a compose file can carry
// them and a fresh /config gets them back: LOCAL_PULL_SENTINEL guards
// /local-pull and LOCAL_PUSH_SENTINEL guards /local-push. A variable that is
// not set leaves config.json as it is; one set to an empty value clears the
// sentinel. Applied at boot, so the environment wins over a hand edit.
// Returns the new roots and whether anything changed; throws on a value
// normalizeAllowedLocalRoots refuses, because a guard that silently does not
// apply is worse than a container that will not start.
const SENTINEL_ENV = Object.freeze([
  Object.freeze({ name: 'LOCAL_PULL_SENTINEL', root: '/local-pull' }),
  Object.freeze({ name: 'LOCAL_PUSH_SENTINEL', root: '/local-push' })
]);

function applySentinelEnv(roots, env = process.env) {
  const current = normalizeAllowedLocalRoots(roots === undefined ? DEFAULT_ALLOWED_LOCAL_ROOTS : roots);
  const next = current.map((entry) => ({ ...entry }));
  const applied = [];
  const missing = [];
  for (const { name, root } of SENTINEL_ENV) {
    if (!Object.prototype.hasOwnProperty.call(env, name) || env[name] === undefined) continue;
    const value = String(env[name]).trim();
    const sentinel = value === '' ? null : value;
    const entry = next.find((candidate) => candidate.path === path.resolve(root));
    if (!entry) {
      missing.push({ name, root });
      continue;
    }
    entry.sentinel = sentinel;
    applied.push({ name, root, sentinel });
  }
  let normalized;
  try {
    normalized = normalizeAllowedLocalRoots(next);
  } catch (err) {
    const names = applied.map((item) => item.name).join(', ');
    throw new Error(`${names}: ${err.message}`);
  }
  const changed = JSON.stringify(normalized) !== JSON.stringify(current);
  return { roots: normalized, changed, applied, missing };
}

module.exports = {
  DEFAULT_ALLOWED_LOCAL_ROOTS,
  applySentinelEnv,
  DEFAULT_PATH_CHECK_TIMEOUT_MS,
  absoluteNonRoot,
  isPathWithin,
  normalizeAllowedLocalRoots,
  validateLocalPathLexically,
  resolveAllowedLocalPath,
  resolveExplorerPath,
  checkLocalPathReadiness,
  checkLocalPathFilesystemType,
  validateJobLocalPaths,
  localFolderForJob,
  applyLocalPathPolicy
};
