'use strict';
// Unit tests for lib/proc.js's mount-point lookup, the piece the wedge scope
// is computed from (2.9): which filesystem a job's configured local folder
// sits on is decided from /proc/mounts - never by touching the mount, which
// on a hung mount never answers (A38). coveringMountPoint is pure when the
// caller supplies the list, so these need no container.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { coveringMountPoint } = require('../../lib/proc.js');

// A container-ish mount table: two data volumes over the root filesystem.
const MOUNTS = ['/', '/local-pull', '/local-push', '/srv/nas'];

test('the longest mount-point prefix wins', () => {
  assert.equal(coveringMountPoint('/local-pull/A', MOUNTS), '/local-pull');
  assert.equal(coveringMountPoint('/local-pull/A/sub/file', MOUNTS), '/local-pull');
  assert.equal(coveringMountPoint('/local-push/up', MOUNTS), '/local-push');
  assert.equal(coveringMountPoint('/srv/nas/share', MOUNTS), '/srv/nas');
});

test('a path on nothing more specific is on the root filesystem', () => {
  assert.equal(coveringMountPoint('/etc/config.json', MOUNTS), '/');
  assert.equal(coveringMountPoint('/', MOUNTS), '/');
});

test('segment boundaries are respected: /local-pullx is not under /local-pull', () => {
  assert.equal(coveringMountPoint('/local-pullx', MOUNTS), '/');
  assert.equal(coveringMountPoint('/local-pull-A', MOUNTS), '/');
});

test('two folders under one mount point share it; that is the wedge scope', () => {
  // The acceptance case: /local-pull/A wedged, /local-pull/B held, a folder
  // on another mount not.
  const a = coveringMountPoint('/local-pull/A', MOUNTS);
  const b = coveringMountPoint('/local-pull/B', MOUNTS);
  const volume = coveringMountPoint('/local-push/up', MOUNTS);
  assert.equal(a, b);
  assert.notEqual(a, volume);
});

test('an empty mount table leaves everything on the root', () => {
  // What readMountPoints() returns where /proc/mounts cannot be read: the
  // comparison still works, it just groups by nothing.
  assert.equal(coveringMountPoint('/local-pull/A', []), '/');
});

test('a non-string path falls back to the root rather than throwing', () => {
  assert.equal(coveringMountPoint(undefined, MOUNTS), '/');
  assert.equal(coveringMountPoint(null, MOUNTS), '/');
});
