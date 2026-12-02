'use strict';
// Unit tests for lib/secrets.js: a secret field may name a mounted file (4.2).
// The value is read at use time, one trailing newline is not part of it, a file
// that cannot be read is reported by path and never by content, and a channel's
// credentials are resolved for one send.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const secrets = require('../../lib/secrets.js');

const { readSecret, isFileSecret, secretFilePath, resolveChannelSecrets } = secrets;

function tempFile(content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-secrets-'));
  const file = path.join(dir, 'secret');
  fs.writeFileSync(file, content);
  return { dir, file };
}

test('a plain value is the value, and a file: value is a file', () => {
  assert.equal(isFileSecret('hunter2'), false);
  assert.equal(isFileSecret(''), false);
  assert.equal(isFileSecret(undefined), false);
  assert.equal(isFileSecret('file:'), false);
  assert.equal(isFileSecret('file:/run/secrets/sftp'), true);
  assert.equal(secretFilePath('file:/run/secrets/sftp'), '/run/secrets/sftp');
  assert.equal(secretFilePath('hunter2'), null);
  assert.deepEqual(readSecret('hunter2'), { value: 'hunter2' });
  assert.deepEqual(readSecret(''), { value: '' });
  assert.deepEqual(readSecret(undefined), { value: '' });
});

test('a file-backed secret is read, and one trailing newline is not part of it', () => {
  const { dir, file } = tempFile('from-the-file\n');
  assert.deepEqual(readSecret(`file:${file}`), { value: 'from-the-file' });

  fs.writeFileSync(file, 'no-newline');
  assert.deepEqual(readSecret(`file:${file}`), { value: 'no-newline' });

  // A password that ends in a newline of its own is written with two, and one
  // of them survives.
  fs.writeFileSync(file, 'ends-with-newline\n\n');
  assert.deepEqual(readSecret(`file:${file}`), { value: 'ends-with-newline\n' });

  // A literal value that begins with the marker is written as file:file:...
  assert.deepEqual(readSecret('file:file:literal'), { value: 'file:literal' });

  fs.rmSync(dir, { recursive: true, force: true });
});

test('an unreadable file is reported by path, never by content', () => {
  const missing = path.join(os.tmpdir(), 'lsm-secrets-does-not-exist');
  const result = readSecret(`file:${missing}`);
  assert.equal(result.value, '');
  assert.match(result.error, /could not be read/);
  assert.ok(result.error.includes(missing), 'the path is what the message names');
  assert.equal('content' in result, false);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-secrets-dir-'));
  const unreadable = readSecret(`file:${dir}`);
  assert.equal(unreadable.value, '');
  assert.match(unreadable.error, /could not be read/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a channel is resolved for one send, and an unreadable credential fails by name', () => {
  const { dir, file } = tempFile('https://discord.example/webhook/abc\n');
  const channel = {
    id: 'chan_1', type: 'discord', webhookUrl: `file:${file}`, chatId: 'not-a-secret'
  };
  const resolved = resolveChannelSecrets(channel);
  assert.equal(resolved.webhookUrl, 'https://discord.example/webhook/abc');
  assert.equal(resolved.chatId, 'not-a-secret');
  // The stored object is untouched: the path stays what is saved and masked.
  assert.equal(channel.webhookUrl, `file:${file}`);

  const missing = path.join(os.tmpdir(), 'lsm-secrets-absent');
  assert.throws(() => resolveChannelSecrets({ ...channel, webhookUrl: `file:${missing}` }), /could not be read/);
  fs.rmSync(dir, { recursive: true, force: true });
});
