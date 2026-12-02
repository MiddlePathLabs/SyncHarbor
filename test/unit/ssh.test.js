'use strict';
// Unit tests for lib/ssh.js: the per-connection paths (4.1), the known_hosts
// parsing and matching the confirmation is built on, and the one-time copying
// of an install's single global key and known_hosts onto its connections.
// The parts that talk to a server (ssh-keyscan, ssh-keygen) are the
// integration suite's job; what is pinned here is the decision logic.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sshModule = require('../../lib/ssh.js');

const { connectionDirName, fingerprintOf, hostFieldFor, parseKnownHosts, evaluateKnownHosts, createSsh } = sshModule;

// Two well-formed public keys, one per "server": the values only have to be
// distinct and base64, which is all the matcher looks at.
const KEY_A = Buffer.from('key-a-for-the-unit-test').toString('base64');
const KEY_B = Buffer.from('key-b-for-the-unit-test').toString('base64');
const KEY_C = Buffer.from('key-c-for-the-unit-test').toString('base64');

const entry = (keyB64, keyType = 'ssh-ed25519', hostField = 'sftp') => ({ hosts: [hostField], hostField, keyType, keyB64, line: `${hostField} ${keyType} ${keyB64}` });

test('connectionDirName keeps a plain id and never lets one escape the directory', () => {
  assert.equal(connectionDirName('p1'), 'p1');
  assert.equal(connectionDirName('job_A-1.2'), 'job_A-1.2');
  // Anything that could be read as a path component is rewritten, and the
  // original is hashed into the name so two such ids cannot collide.
  for (const dangerous of ['../etc', 'a/b', 'a\\b', '..', '.', '', 'a b']) {
    const name = connectionDirName(dangerous);
    assert.equal(name.includes('/'), false, `${dangerous} produced a path separator`);
    assert.equal(name.includes('\\'), false, `${dangerous} produced a backslash`);
    assert.notEqual(name, '..');
    assert.notEqual(name, '.');
    assert.notEqual(name, '');
  }
  assert.notEqual(connectionDirName('../etc'), connectionDirName('..%2Fetc'));
  assert.equal(connectionDirName('../etc'), connectionDirName('../etc'));
});

test('fingerprintOf is OpenSSH\'s SHA256 fingerprint, without padding', () => {
  const key = Buffer.from('ssh-ed25519 key material').toString('base64');
  const expected = `SHA256:${crypto.createHash('sha256').update(Buffer.from(key, 'base64')).digest('base64').replace(/=+$/, '')}`;
  assert.equal(fingerprintOf(key), expected);
  assert.match(fingerprintOf(key), /^SHA256:[A-Za-z0-9+/]+$/);
});

test('hostFieldFor brackets a non-default port and nothing else', () => {
  assert.equal(hostFieldFor('sftp', 22), 'sftp');
  assert.equal(hostFieldFor('sftp', '22'), 'sftp');
  assert.equal(hostFieldFor('sftp', 2222), '[sftp]:2222');
  assert.equal(hostFieldFor('2001:db8::1', 22), '2001:db8::1');
});

test('parseKnownHosts reads host lists and skips what it cannot use', () => {
  const text = [
    '# a comment',
    '',
    `sftp,10.0.0.1 ssh-ed25519 ${KEY_A}`,
    `[sftp]:2222 ecdsa-sha2-nistp256 ${KEY_B}`,
    '@cert-authority sftp ssh-ed25519 ' + KEY_C,
    'sftp ssh-ed25519',
    'not a key type ssh-ed25519 ' + KEY_A
  ].join('\n');

  const entries = parseKnownHosts(text);
  assert.equal(entries.length, 2);
  assert.deepEqual(entries[0].hosts, ['sftp', '10.0.0.1']);
  assert.equal(entries[1].hosts[0], '[sftp]:2222');
  assert.equal(entries[1].keyType, 'ecdsa-sha2-nistp256');
});

test('a first contact is unknown, the same key is confirmed, another key is changed', () => {
  const first = evaluateKnownHosts({ storedText: '', host: 'sftp', port: 22, presented: [entry(KEY_A)] });
  assert.equal(first.state, 'unknown');
  assert.equal(first.presented[0].fingerprint, fingerprintOf(KEY_A));

  const stored = `sftp ssh-ed25519 ${KEY_A}\n`;
  assert.equal(evaluateKnownHosts({ storedText: stored, host: 'sftp', port: 22, presented: [entry(KEY_A)] }).state, 'confirmed');

  const changed = evaluateKnownHosts({ storedText: stored, host: 'sftp', port: 22, presented: [entry(KEY_B)] });
  assert.equal(changed.state, 'changed');
  assert.deepEqual(changed.changedTypes, ['ssh-ed25519']);

  // A different host on the same file is a different endpoint.
  assert.equal(evaluateKnownHosts({ storedText: `other ssh-ed25519 ${KEY_A}\n`, host: 'sftp', port: 22, presented: [entry(KEY_A)] }).state, 'unknown');
});

test('the endpoint includes the port, and a retired key type is no verdict', () => {
  const storedOn2222 = `[sftp]:2222 ssh-ed25519 ${KEY_A}\n`;
  assert.equal(evaluateKnownHosts({ storedText: storedOn2222, host: 'sftp', port: 2222, presented: [entry(KEY_A, 'ssh-ed25519', '[sftp]:2222')] }).state, 'confirmed');
  assert.equal(evaluateKnownHosts({ storedText: storedOn2222, host: 'sftp', port: 22, presented: [entry(KEY_A)] }).state, 'unknown');

  const stored = `sftp ssh-ed25519 ${KEY_A}\nsftp ssh-rsa ${KEY_B}\n`;
  // ssh-rsa is stored but no longer offered: the ed25519 key still matches, so
  // the server is the one that was confirmed.
  assert.equal(evaluateKnownHosts({ storedText: stored, host: 'sftp', port: 22, presented: [entry(KEY_A)] }).state, 'confirmed');
  // A key type that is offered but unknown, with nothing matching, is a first
  // contact for that key.
  assert.equal(evaluateKnownHosts({ storedText: stored, host: 'sftp', port: 22, presented: [entry(KEY_C, 'ecdsa-sha2-nistp256')] }).state, 'unknown');
});

test('the global key and known_hosts are copied to each connection exactly once', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-ssh-'));
  const configDir = path.join(root, 'config');
  const runtimeDir = path.join(root, 'runtime');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'id_rsa'), 'PRIVATE KEY\n');
  fs.writeFileSync(path.join(configDir, 'id_rsa.pub'), 'ssh-ed25519 AAAA test\n');
  fs.writeFileSync(path.join(configDir, 'known_hosts'), `sftp ssh-ed25519 ${KEY_A}\n`);

  const ssh = createSsh({ configDir, runtimeDir, log: { log() {}, error() {} } });

  assert.equal(ssh.migrateGlobalMaterial([{ id: 'p1' }, { id: 'p2' }]), 2);
  assert.equal(fs.readFileSync(path.join(configDir, 'ssh', 'p1', 'id_rsa'), 'utf8'), 'PRIVATE KEY\n');
  assert.equal(fs.readFileSync(path.join(configDir, 'ssh', 'p1', 'known_hosts'), 'utf8'), `sftp ssh-ed25519 ${KEY_A}\n`);
  assert.equal(fs.existsSync(path.join(configDir, 'ssh', 'p2', 'id_rsa.pub')), true);
  assert.equal(ssh.stateFor('p1').hasKey, true);

  // Once handed out, a connection added later inherits nothing.
  assert.equal(ssh.migrateGlobalMaterial([{ id: 'p3' }]), 0);
  assert.equal(fs.existsSync(path.join(configDir, 'ssh', 'p3')), false);

  // A connection with files of its own is never overwritten, and the runtime
  // copy is what the scripts read - refreshed at boot, after a key generation
  // and after a confirmation, not on every hand edit of /config (the config
  // cache of 1.7 has the same rule).
  fs.rmSync(path.join(configDir, 'ssh', '.global-migrated'));
  fs.writeFileSync(path.join(configDir, 'ssh', 'p1', 'known_hosts'), `sftp ssh-ed25519 ${KEY_B}\n`);
  ssh.migrateGlobalMaterial([{ id: 'p1' }]);
  assert.equal(fs.readFileSync(path.join(configDir, 'ssh', 'p1', 'known_hosts'), 'utf8'), `sftp ssh-ed25519 ${KEY_B}\n`);
  assert.equal(ssh.stateFor('p1').knownHosts, path.join(runtimeDir, 'conn', 'p1', 'known_hosts'));
  assert.equal(fs.readFileSync(ssh.stateFor('p1').knownHosts, 'utf8'), `sftp ssh-ed25519 ${KEY_A}\n`);
  ssh.refresh('p1');
  assert.equal(fs.readFileSync(ssh.stateFor('p1').knownHosts, 'utf8'), `sftp ssh-ed25519 ${KEY_B}\n`);
  // The private copy sits beside the key the connection's scripts point at,
  // not under the file the user hands out: /config stays off the hot path.
  assert.equal(path.dirname(ssh.stateFor('p1').knownHosts), path.join(runtimeDir, 'conn', 'p1'));

  fs.rmSync(root, { recursive: true, force: true });
});

test('an empty known_hosts is still written, so ssh has a file it can refuse with', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-ssh-empty-'));
  const ssh = createSsh({ configDir: path.join(root, 'config'), runtimeDir: path.join(root, 'runtime'), log: { log() {}, error() {} } });
  const state = ssh.stateFor('p1');
  assert.equal(state.hasKey, false);
  assert.equal(fs.existsSync(state.knownHosts), true);
  assert.equal(fs.readFileSync(state.knownHosts, 'utf8'), '');
  assert.equal(ssh.hostKeySummary('p1', 'sftp', 22).confirmed, false);
  fs.rmSync(root, { recursive: true, force: true });
});
