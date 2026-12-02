'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  checkOwnershipCapability,
  NON_ROOT_OWNERSHIP_REASON,
  NFS_OWNERSHIP_REASON
} = require('../../lib/ownership');

test('ownership capability skips non-root users before filesystem access', async () => {
  let checked = false;
  const result = await checkOwnershipCapability('/local-pull/A', {
    uid: 1000,
    fsPromises: { statfs: async () => { checked = true; throw new Error('must not be called'); } }
  });

  assert.deepEqual(result, { available: false, reason: NON_ROOT_OWNERSHIP_REASON });
  assert.equal(checked, false);
});

test('ownership capability skips every NFS filesystem', async () => {
  const result = await checkOwnershipCapability('/local-pull/A', {
    uid: 0,
    fsPromises: { statfs: async () => ({ type: 0x6969 }) }
  });

  assert.deepEqual(result, { available: false, reason: NFS_OWNERSHIP_REASON });
});

test('ownership capability allows root on a local filesystem', async () => {
  const result = await checkOwnershipCapability('/local-pull/A', {
    uid: 0,
    fsPromises: { statfs: async () => ({ type: 0x794c7630 }) }
  });

  assert.deepEqual(result, { available: true });
});

test('ownership capability shares an in-flight filesystem lookup for a target', async () => {
  let calls = 0;
  let release;
  const fsPromises = {
    statfs: () => {
      calls++;
      return new Promise((resolve) => { release = () => resolve({ type: 0x794c7630 }); });
    }
  };
  const first = checkOwnershipCapability('/local-pull/shared', { uid: 0, fsPromises });
  const second = checkOwnershipCapability('/local-pull/shared', { uid: 0, fsPromises });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(calls, 1);
  release();
  assert.deepEqual(await Promise.all([first, second]), [{ available: true }, { available: true }]);
});

test('a timed-out caller does not cause another native lookup for the same target', async () => {
  let calls = 0;
  let release;
  const fsPromises = {
    statfs: () => {
      calls++;
      if (calls > 1) return Promise.resolve({ type: 0x794c7630 });
      return new Promise((resolve) => { release = () => resolve({ type: 0x794c7630 }); });
    }
  };
  const options = { uid: 0, timeoutMs: 10, fsPromises };
  const first = await checkOwnershipCapability('/local-pull/hung', options);
  const second = await checkOwnershipCapability('/local-pull/hung', options);

  assert.equal(first.available, false);
  assert.equal(second.available, false);
  assert.match(first.reason, /timed out/);
  assert.equal(calls, 1);
  release();
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(await checkOwnershipCapability('/local-pull/hung', options), { available: true });
  assert.equal(calls, 2);
});

test('ownership capability bounds a filesystem lookup that does not return', async () => {
  const started = Date.now();
  const result = await checkOwnershipCapability('/local-pull/A', {
    uid: 0,
    timeoutMs: 10,
    fsPromises: { statfs: () => new Promise(() => {}) }
  });

  assert.equal(result.available, false);
  assert.match(result.reason, /timed out/);
  assert.ok(Date.now() - started < 500);
});
