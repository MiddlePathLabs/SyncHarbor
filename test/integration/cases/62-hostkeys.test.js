'use strict';
// Acceptance for 4.1 (finding A27): each connection has its own SSH key and
// its own known_hosts under /config/ssh/<connection>/, a host key seen for the
// first time is shown with its fingerprint and has to be confirmed, and from
// then on a changed key is refused and reported - after a container restart
// too, for a password login as much as for a key login.
//
// The SFTP fixture regenerates its host keys on every run, so every test here
// starts at a first contact; the other suites confirm the key through the
// harness (configure() and confirmHostKey()), the way a user does.
const assert = require('assert/strict');
const { test, describe } = require('../lib/runner');
const { seedPullRemote, hashTable } = require('../lib/fixtures');

const PULL_JOB = 'p1-pull';

// What a run says when its connection's host key is not settled.
const BLOCKED = 'failed (host key check)';

// The connection's known_hosts as the container holds it.
const knownHostsOf = (app, connectionId = 'p1') => app.exec(`cat /config/ssh/${connectionId}/known_hosts 2>/dev/null || true`);

// A well-formed host key that is not the one the server presents: generated in
// the container, so the file this writes is one ssh would itself have written.
async function foreignHostKey(app) {
  await app.exec('rm -f /tmp/fake-host-key /tmp/fake-host-key.pub && ssh-keygen -t ed25519 -N "" -f /tmp/fake-host-key >/dev/null 2>&1');
  const pub = (await app.exec('cat /tmp/fake-host-key.pub')).trim();
  const [keyType, keyB64] = pub.split(/\s+/);
  return `sftp ${keyType} ${keyB64}`;
}

describe('host keys', () => {
  test('a first contact stores the key under /config once its fingerprint is confirmed', async (h) => {
    await seedPullRemote(h);
    const expected = hashTable(await h.sftp.hashes('/downloads/A'), '/downloads/A');
    const app = await h.startApp();
    // Saved without confirming anything: this is the state a fresh install is
    // in, and the state the fixture would otherwise leave behind.
    await app.configure({ logLevel: 3 }, {}, { confirmHostKeys: false });

    // Nothing is stored yet, so the connection cannot run.
    assert.equal((await knownHostsOf(app)).trim(), '');
    const blocked = await app.run(PULL_JOB);
    assert.equal(blocked.refused, null, 'the run was refused at the API');
    assert.equal(blocked.lastCompleted.status, BLOCKED, blocked.log);
    assert.match(blocked.log, /\[HostKey\] Sync blocked before transfer: the host key of sftp has not been confirmed yet/);
    assert.match(blocked.log, /SHA256:[A-Za-z0-9+/]+ \(ssh-ed25519\)/);
    // Refused, not trusted: the key was not written anywhere on the way past.
    assert.equal((await knownHostsOf(app)).trim(), '');
    assert.equal((await h.sftp.entries('/downloads/A_lftp')).length, 0, 'the remote folder was claimed anyway');

    // The settings drawer's two calls: ask what the server presents, then
    // confirm exactly that.
    const probe = await app.request('POST', '/api/ssh/hostkey/probe', { connectionId: 'p1' });
    assert.equal(probe.status, 200, probe.text);
    assert.equal(probe.json.hostKey.state, 'unknown');
    const presented = probe.json.hostKey.presented;
    assert.ok(presented.length > 0, 'the server presented no host key');
    const ed25519 = presented.find((entry) => entry.keyType === 'ssh-ed25519');
    assert.match(ed25519.fingerprint, /^SHA256:/);

    const confirmed = await app.request('POST', '/api/ssh/hostkey/confirm', {
      connectionId: 'p1', fingerprints: presented.map((entry) => entry.fingerprint)
    });
    assert.equal(confirmed.status, 200, confirmed.text);
    assert.equal(confirmed.json.hostKey.confirmed, true);

    // The key is under /config, in the connection's own directory, and the
    // status reports it as stored.
    const stored = await knownHostsOf(app);
    assert.match(stored, /^sftp ssh-ed25519 /m);
    const status = (await app.request('GET', '/api/ssh/status?connectionId=p1')).json;
    assert.equal(status.hostKey.confirmed, true);
    assert.ok(status.hostKey.stored.some((entry) => entry.fingerprint === ed25519.fingerprint), 'the status does not report the confirmed key');

    // And now the run goes through, with the connection's own known_hosts on
    // the command line of every login - including the pull's pre-check and
    // cleanup scripts, which the log at level 3 does not show.
    const run = await app.run(PULL_JOB);
    assert.equal(run.lastCompleted.status, 'success', run.log);
    assert.deepEqual(hashTable(await app.hashes('/local-pull/A'), '/local-pull/A'), expected);
    const script = h.scriptFromLog(run.log);
    assert.match(script, /-o StrictHostKeyChecking=yes -o UserKnownHostsFile=\/tmp\/lftp\/conn\/p1\/known_hosts/);
    assert.doesNotMatch(script, /accept-new/);
  });

  test('a changed key is refused and reported, for a key login and a password login', async (h) => {
    await seedPullRemote(h);
    const app = await h.startApp();
    await app.configure();
    const original = (await knownHostsOf(app)).trim();
    assert.match(original, /^sftp ssh-/);

    // The server now presents a key that is not the one stored for it.
    const foreign = await foreignHostKey(app);
    await app.write('/config/ssh/p1/known_hosts', `${foreign}\n`);

    const refused = await app.run(PULL_JOB);
    assert.equal(refused.lastCompleted.status, BLOCKED, refused.log);
    assert.match(refused.log, /the host key of sftp has changed/);
    assert.match(refused.log, /Stored: SHA256:/);
    assert.match(refused.log, /Presented: SHA256:/);
    // The refusal is reported, not repaired: what the user stored stays.
    assert.equal((await knownHostsOf(app)).trim(), foreign);
    assert.deepEqual(await h.sftp.entries('/downloads/A'), ['.hidden', 'one.bin', 'sub']);

    // The same refusal with no key at all (a password login): the file it is
    // measured against is the connection's known_hosts now, not the root
    // home's.
    const passwordOnly = await app.request('POST', '/api/config', {
      connections: [app.connection({ name: 'Password login' })],
      jobs: [app.job(), app.pushJob()],
      averageSpeedDays: 7, maxLogLines: 5000, logLevel: 2,
      authEnabled: false, authUser: '', mfaEnabled: false
    });
    assert.equal(passwordOnly.status, 200, passwordOnly.text);
    const withPassword = await app.run(PULL_JOB);
    assert.equal(withPassword.lastCompleted.status, BLOCKED, withPassword.log);
    assert.match(withPassword.log, /the host key of sftp has changed/);
  });

  test('after the app container is restarted a changed key is still refused, for a password login too', async (h) => {
    await seedPullRemote(h);
    const app = await h.startApp();
    await app.configure();

    const foreign = await foreignHostKey(app);
    await app.write('/config/ssh/p1/known_hosts', `${foreign}\n`);
    await app.stop();
    await app.restart();

    // The container's writable layer is gone, so nothing ssh accepted into its
    // root home could survive; the refusal comes from /config.
    const refused = await app.run(PULL_JOB);
    assert.equal(refused.lastCompleted.status, BLOCKED, refused.log);
    assert.match(refused.log, /the host key of sftp has changed/);

    // Confirming the new key is what settles it, and the runs go through.
    const probe = await app.request('POST', '/api/ssh/hostkey/probe', { connectionId: 'p1' });
    assert.equal(probe.json.hostKey.state, 'changed');
    const confirmed = await app.request('POST', '/api/ssh/hostkey/confirm', {
      connectionId: 'p1', fingerprints: probe.json.hostKey.presented.map((entry) => entry.fingerprint)
    });
    assert.equal(confirmed.status, 200, confirmed.text);
    const run = await app.run(PULL_JOB);
    assert.equal(run.lastCompleted.status, 'success', run.log);
  });

  test('the explorer refuses an unconfirmed connection instead of trusting it on sight', async (h) => {
    const app = await h.startApp();
    await app.configure({}, {}, { confirmHostKeys: false });

    // The job's own remote folder, so the A19 confirmation is not what is
    // being answered here.
    const url = `/api/explorer/remote?path=${encodeURIComponent('/downloads/A')}&jobId=${encodeURIComponent(PULL_JOB)}`;
    const listing = await app.request('GET', url);
    assert.equal(listing.status, 500, listing.text);
    assert.match(listing.json.error, /Host key verification failed|not confirmed/i);

    await app.confirmHostKey('p1');
    const after = await app.request('GET', url);
    assert.equal(after.status, 200, after.text);
  });
});
