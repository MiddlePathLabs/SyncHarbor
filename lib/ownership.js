'use strict';
// The optional post-sync ownership step preserves the former PUID:PGID
// chown/chmod behavior for migrated jobs when the runtime can perform it.
// test/fix-permissions.js checks these two functions against the find/chown/
// chmod the image actually ships, by slicing them out of this file and
// running them inside the container.

const { spawn } = require('child_process');
const fs = require('fs');
const { checkLocalPathFilesystemType } = require('./local-paths');

const OWNERSHIP_CHECK_TIMEOUT_MS = 1500;
const NON_ROOT_OWNERSHIP_REASON = 'The app is running as a non-root user, so ownership changes are skipped.';
const NFS_OWNERSHIP_REASON = 'Ownership changes are skipped on all NFS mounts because root-squash may reject chown.';

function ownershipRuntimeCapability(uid = (typeof process.getuid === 'function' ? process.getuid() : null)) {
  if (uid !== 0) return { available: false, reason: NON_ROOT_OWNERSHIP_REASON };
  return { available: true };
}

// Root squashing is a server-side policy that cannot be inferred safely from
// client permissions. Skip ownership changes on every NFS filesystem instead
// of probing with a write or logging the same expected chown failure each run.
// This read-only check is bounded because statfs on a hard mount can wait for
// the server to return.
async function checkOwnershipCapability(targetDir, options = {}) {
  const uid = options.uid === undefined
    ? (typeof process.getuid === 'function' ? process.getuid() : null)
    : options.uid;
  const runtime = ownershipRuntimeCapability(uid);
  if (!runtime.available) return Promise.resolve(runtime);
  if (typeof targetDir !== 'string' || targetDir === '') {
    return Promise.resolve({ available: false, reason: 'The local folder could not be checked, so ownership changes are skipped.' });
  }

  const fsPromises = options.fsPromises || fs.promises;
  if (!fsPromises || typeof fsPromises.statfs !== 'function') {
    return Promise.resolve({ available: false, reason: 'The filesystem type could not be checked, so ownership changes are skipped.' });
  }

  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : OWNERSHIP_CHECK_TIMEOUT_MS;
  const filesystem = await checkLocalPathFilesystemType(targetDir, { fsPromises, timeoutMs });
  if (filesystem.available && filesystem.isNfs) {
    return { available: false, reason: NFS_OWNERSHIP_REASON };
  }
  if (!filesystem.available) {
    const reason = filesystem.code === 'ETIMEDOUT'
      ? 'The filesystem check timed out, so ownership changes are skipped.'
      : 'The filesystem could not be checked, so ownership changes are skipped.';
    return { available: false, reason };
  }
  return { available: true };
}

// Runs find + chown/chmod on targetDir via spawn() with argument arrays (no shell
// involved), so a user-controlled directory path can never be interpreted as shell
// syntax - unlike exec(), which passes the whole string through /bin/sh -c.
//
// Only entries whose owner/group or mode is actually wrong are touched: chown and
// chmod update ctime (a disk write) even when nothing changes, and on Unraid that
// wakes the sleeping array disk holding the folder, plus parity, after every sync.
// find's -user/-perm tests only read the inode, so a run where everything is
// already correct writes nothing.
function runFixStep(name, args, callback) {
  const proc = spawn('find', args);
  let stderr = '';
  proc.stderr.on('data', (d) => { stderr += d.toString(); });
  proc.on('error', (err) => callback(err));
  proc.on('close', (code) => {
    if (code !== 0) {
      // The tool's stderr (e.g. "Operation not permitted") is useful when an
      // unexpected filesystem refuses a change, so surface its first line.
      const detail = stderr.trim().split('\n')[0];
      return callback(new Error(`${name} exited with code ${code}${detail ? `: ${detail}` : ''}`));
    }
    callback(null);
  });
}

function fixOwnershipAndPermissions(targetDir, puid, pgid, callback) {
  const owner = `${puid}:${pgid}`;
  // -h changes a symlink itself rather than whatever it points at, which may be
  // outside targetDir.
  const chownArgs = [targetDir,
    '(', '!', '-user', String(puid), '-o', '!', '-group', String(pgid), ')',
    '-exec', 'chown', '-h', owner, '{}', '+'];
  // ug+rwX,o+rX leaves a directory at least 775 and a file at least 664, plus
  // ug+x,o+x on a file that already has any execute bit (that's what X means).
  // Symlinks are skipped: chmod would follow them. The outer ( ) matters,
  // without it -exec would bind only to the last branch.
  const chmodArgs = [targetDir, '(',
    '(', '-type', 'd', '!', '-perm', '-775', ')', '-o',
    '(', '!', '-type', 'd', '!', '-type', 'l', '(',
      '!', '-perm', '-664', '-o', '-perm', '/111', '!', '-perm', '-111',
    ')', ')',
    ')', '-exec', 'chmod', 'ug+rwX,o+rX', '{}', '+'];
  runFixStep('chown', chownArgs, (err) => {
    if (err) return callback(err);
    runFixStep('chmod', chmodArgs, callback);
  });
}

module.exports = {
  runFixStep,
  fixOwnershipAndPermissions,
  ownershipRuntimeCapability,
  checkOwnershipCapability,
  NON_ROOT_OWNERSHIP_REASON,
  NFS_OWNERSHIP_REASON
};
