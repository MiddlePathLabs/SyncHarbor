'use strict';
// Unit tests for lib/config.js's store: the cache getConfig() serves, the
// atomic save saveConfig() writes, and the startup error an unparseable
// config.json has become (finding A34). Each test works in its own temp
// directory; the store under test is created per test, the way server.js
// creates one per process.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createConfigStore } = require('../../lib/config.js');

const defaults = {
  host: '',
  port: '22',
  login: '',
  pass: '',
  maxLogLines: 5000,
  logLevel: 2,
  averageSpeedDays: 7,
  authEnabled: false,
  authUser: '',
  authPass: '',
  mfaEnabled: false,
  mfaSecret: ''
};

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-config-'));
}

// A config file holding valid JSON, in a fresh temp directory.
function configFile(initial) {
  const file = path.join(tempDir(), 'config.json');
  fs.writeFileSync(file, JSON.stringify(initial, null, 2));
  return file;
}

// A config shaped like one the app has already migrated: profiles present,
// so loading it does not run the legacy migration.
function currentConfig(extra) {
  return {
    sessionSecret: 'keep',
    maxLogLines: 5000,
    profiles: [{ id: 'p1', pass: 'secret' }],
    activeProfileId: 'p1',
    ...extra
  };
}

test('the saved file parses and equals what was saved', () => {
  const file = configFile(currentConfig());
  const store = createConfigStore({ configFile: file, defaults });
  const saved = structuredClone(store.getConfig());
  saved.maxLogLines = 2000;
  saved.profiles = [{ id: 'p1', pass: 'rotated' }];

  assert.equal(store.saveConfig(saved), true);

  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), saved);
  assert.deepEqual(store.getConfig(), saved);
});

test('a failure between the write and the rename leaves the previous file intact', () => {
  const file = configFile(currentConfig());
  const store = createConfigStore({ configFile: file, defaults });
  const before = store.getConfig();
  const previous = JSON.parse(fs.readFileSync(file, 'utf8'));

  // The temp file is written, then renamed over the old config; a failure at
  // the rename is exactly "between the write and the rename".
  const realRename = fs.renameSync;
  fs.renameSync = function injected() { throw new Error('injected rename failure'); };
  let failed = false;
  try {
    const edit = structuredClone(store.getConfig());
    edit.maxLogLines = 99;
    failed = store.saveConfig(edit) === false;
  } finally {
    fs.renameSync = realRename;
  }
  assert.equal(failed, true, 'saveConfig did not report the failure');

  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), previous);
  assert.equal(store.getConfig(), before, 'the cache changed although the save failed');
});

test('a fresh file is saved mode 0600', () => {
  if (process.platform === 'win32') {
    // stat() cannot see permission bits on Windows; the integration test
    // checks the mode inside the Linux container instead.
    return;
  }
  const file = path.join(tempDir(), 'config.json');
  const store = createConfigStore({ configFile: file, defaults });
  store.saveConfig({ ...defaults });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('getConfig() returns a deep-frozen object', () => {
  const file = configFile({
    sessionSecret: 's',
    profiles: [{ id: 'p1', pass: 'secret', notifications: { channels: [{ id: 'c1', botToken: 'token' }] } }]
  });
  const store = createConfigStore({ configFile: file, defaults });
  const cfg = store.getConfig();

  assert.equal(store.getConfig(), cfg, 'getConfig() should serve one cached object');
  assert.throws(() => { cfg.averageSpeedDays = 42; }, TypeError);
  assert.throws(() => { cfg.profiles[0].pass = 'changed'; }, TypeError);
  assert.throws(() => { cfg.profiles[0].notifications.channels[0].botToken = 'changed'; }, TypeError);
  assert.throws(() => { cfg.profiles.push({ id: 'p2' }); }, TypeError);
});

test('the cache is the truth: the file is not re-read, and saveConfig() is what changes it', () => {
  const file = configFile({ sessionSecret: 's', maxLogLines: 5000 });
  const store = createConfigStore({ configFile: file, defaults });

  // A hand edit behind the cache's back, like the integration test does
  // inside the container.
  const edited = JSON.parse(fs.readFileSync(file, 'utf8'));
  edited.maxLogLines = 99;
  fs.writeFileSync(file, JSON.stringify(edited, null, 2));
  assert.equal(store.getConfig().maxLogLines, 5000);

  const next = structuredClone(store.getConfig());
  next.maxLogLines = 2000;
  assert.equal(store.saveConfig(next), true);
  assert.equal(store.getConfig().maxLogLines, 2000);
});

test('a legacy flat config is migrated once, at start', () => {
  const file = configFile({ host: 'h', login: 'u', remoteDir: '/remote', localDir: '/local' });
  const store = createConfigStore({ configFile: file, defaults });
  const cfg = store.getConfig();

  assert.equal(typeof cfg.sessionSecret, 'string');
  assert.equal(cfg.sessionSecret.length, 64);
  assert.equal(cfg.activeProfileId, 'default');
  assert.equal(cfg.profiles.length, 1);
  assert.equal(cfg.profiles[0].host, 'h');
  assert.equal(cfg.profiles[0].login, 'u');
  // Today's migration copies a legacy remoteDir/localDir onto the top level,
  // which the profile-creation step then deletes, so the legacy value never
  // reaches the default profile and the profile keeps the built-in defaults.
  // That is the moved code's behavior, kept as is and recorded as a defect.
  assert.equal(cfg.profiles[0].remotePushDir, '/remote-push');
  assert.equal('remoteDir' in cfg, false);
  assert.equal('localDir' in cfg, false);

  // The migrated config was persisted, so a restart would load it as is.
  const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(onDisk.activeProfileId, 'default');
  assert.equal(onDisk.sessionSecret, cfg.sessionSecret);
});

test('a config.json that does not parse is a startup error naming the path and the parse message', () => {
  const file = configFile({});
  const garbage = '{ this is not json';
  fs.writeFileSync(file, garbage);
  // The parse message itself, from the same JSON implementation the store
  // uses - its wording differs between V8 versions, so it is captured, not
  // spelled out.
  let parseMessage = '';
  try { JSON.parse(garbage); } catch (err) { parseMessage = err.message; }
  assert.notEqual(parseMessage, '');
  assert.throws(
    () => createConfigStore({ configFile: file, defaults }),
    (err) => err instanceof Error
      && err.message.includes(file)
      && err.message.includes(parseMessage)
  );
});
