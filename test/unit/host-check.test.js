'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { isTrustedHost, parseAllowedHosts, hostName } = require('../../lib/host-check');

test('IP addresses, localhost and single-label names are trusted', () => {
  for (const h of ['192.168.1.10:9342', '10.0.0.5', '127.0.0.1:9342', '[::1]:9342', '[fd00::1]',
    'localhost:9342', 'tower:9342', 'TOWER', 'app.localhost:9342']) {
    assert.equal(isTrustedHost(h), true, h);
  }
});

test('local-only suffixes are trusted', () => {
  for (const h of ['tower.local:9342', 'nas.lan', 'nas.home.arpa:9342', 'nas.internal', 'nas.local.']) {
    assert.equal(isTrustedHost(h), true, h);
  }
});

test('a public domain is refused: it is what a DNS rebinding page arrives as', () => {
  for (const h of ['attacker.example:9342', 'evil.com', 'local.evil.com', 'lan.attacker.example:9342',
    'sync.example.com']) {
    assert.equal(isTrustedHost(h), false, h);
  }
});

test('ALLOWED_HOSTS adds exact names and, with a leading dot, whole domains', () => {
  const allowed = parseAllowedHosts(' sync.example.com , .home.example ,');
  assert.deepEqual(allowed, ['sync.example.com', '.home.example']);
  assert.equal(isTrustedHost('sync.example.com:443', allowed), true);
  assert.equal(isTrustedHost('nas.home.example', allowed), true);
  assert.equal(isTrustedHost('other.example.com', allowed), false);
  assert.equal(isTrustedHost('home.example.evil.com', allowed), false);
});

test('a request with no Host header is not a browser and is let through', () => {
  assert.equal(isTrustedHost(undefined), true);
  assert.equal(isTrustedHost(''), true);
});

test('hostName drops the port and IPv6 brackets', () => {
  assert.equal(hostName('NAS.lan:9342'), 'nas.lan');
  assert.equal(hostName('[fd00::1]:9342'), 'fd00::1');
  assert.equal(hostName('10.0.0.1'), '10.0.0.1');
});
