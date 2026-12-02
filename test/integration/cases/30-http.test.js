'use strict';
// The HTTP and WebSocket surface: sign-in (with and without MFA), origin
// checks, the healthcheck Docker reads, and what the file explorer will do
// with the paths it is given - including the confirmations 2.11 added
// (A19 outside the job's folders, A20 the listing that no longer creates,
// A22 the transfer that asks about delete).
const assert = require('assert/strict');
const crypto = require('crypto');
const http = require('http');
const { test, describe } = require('../lib/runner');
const { dockerOk } = require('../lib/docker');
const { SLOW, seedPullRemote, startSlowPull } = require('../lib/fixtures');

const PASSWORD = 'testing-password';
const WEB_PASSWORD = 'correct horse battery staple';
const AUTH = { authEnabled: true, authUser: 'admin', authPassword: WEB_PASSWORD };
const PULL_JOB = 'p1-pull';

// A base32 secret a real authenticator would hold (32 chars, 160 bits).
const MFA_SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';

async function signIn(app) {
  const res = await app.request('POST', '/api/auth/login', { username: 'admin', password: WEB_PASSWORD });
  assert.equal(res.status, 200, `login failed: ${res.status} ${res.text}`);
  return res.headers.get('set-cookie').split(';')[0];
}

// The TOTP code a real authenticator app would derive from the secret right
// now: HMAC-SHA1 over the 30-second counter, dynamic truncation, six digits
// (RFC 6238 with a Sha1 key, which is what the app verifies).
function totpNow(secret) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let val = 0;
  let count = 0;
  const bytes = [];
  for (const ch of secret.replace(/=+$/, '')) {
    val = (val << 5) | alphabet.indexOf(ch);
    count += 5;
    if (count >= 8) {
      bytes.push((val >>> (count - 8)) & 255);
      count -= 8;
    }
  }
  const counter = Math.floor(Date.now() / 1000 / 30);
  const buffer = Buffer.alloc(8);
  buffer.writeUInt32BE(0, 0);
  buffer.writeUInt32BE(counter, 4);
  const hmac = crypto.createHmac('sha1', Buffer.from(bytes)).update(buffer).digest();
  const offset = hmac[hmac.length - 1] & 0xf;
  const code = (((hmac[offset] & 0x7f) << 24) | (hmac[offset + 1] << 16) |
    (hmac[offset + 2] << 8) | hmac[offset + 3]) % 1000000;
  return String(code).padStart(6, '0');
}

describe('web sign-in and WebSocket', () => {
  test('a WebSocket handshake with a malformed session cookie is refused with 401 and the app stays up', async (h) => {
    const app = await h.startApp();
    await app.configure({}, AUTH);
    const cookie = { Cookie: 'lftp_session=%E0%A4%A' };

    // Over plain HTTP the cookie used to be a 500 (Express caught the throw
    // from parseCookie); a cookie that cannot be decoded now reads as no
    // cookie at all.
    const http = await app.request('GET', '/api/status', undefined, cookie);
    assert.equal(http.status, 401);
    assert.equal(await app.state(), 'running');

    // The same throw inside the WebSocket handshake used to kill the app
    // before any handler could answer. No Origin header, so a non-browser
    // client can send it; no credentials are involved.
    const upgrade = await h.rawUpgrade(app, cookie);
    assert.deepEqual(upgrade, { upgraded: false, status: 401 });
    await h.sleep(1500);
    assert.equal(await app.state(), 'running', 'the app died on the handshake');
    assert.equal((await app.request('GET', '/api/health')).status, 200);
    const logs = await app.containerLogs();
    assert.doesNotMatch(logs, /URIError/);
    assert.doesNotMatch(logs, /at parseCookie/);
  });

  test('control: the same malformed cookie is harmless without a password', async (h) => {
    const app = await h.startApp();
    await app.configure();
    const upgrade = await h.rawUpgrade(app, { Cookie: 'lftp_session=%E0%A4%A' });
    assert.equal(upgrade.upgraded, true, JSON.stringify(upgrade));
    assert.equal(await app.state(), 'running');
    assert.equal((await app.request('GET', '/api/health')).status, 200);
  });

  test('cross-site requests and handshakes are refused', async (h) => {
    const app = await h.startApp();
    await app.configure({}, AUTH);
    const cookie = await signIn(app);

    const cross = await app.request('POST', `/api/sync/start/${PULL_JOB}`, {}, { Cookie: cookie, Origin: 'http://evil.example' });
    assert.equal(cross.status, 403);
    const crossWs = await h.rawUpgrade(app, { Cookie: cookie, Origin: 'http://evil.example' });
    assert.equal(crossWs.upgraded, false);
    assert.equal(crossWs.status, 403);
    const fetchSite = await h.rawUpgrade(app, { Cookie: cookie, 'Sec-Fetch-Site': 'cross-site' });
    assert.equal(fetchSite.upgraded, false);

    const same = await h.rawUpgrade(app, { Cookie: cookie, Origin: `http://127.0.0.1:${app.port}` });
    assert.equal(same.upgraded, true);
    const started = await app.request('POST', `/api/sync/start/${PULL_JOB}`, {}, { Cookie: cookie, Origin: `http://127.0.0.1:${app.port}` });
    assert.equal(started.status, 200);
  });

  // DNS rebinding: a page on attacker.example switches its DNS to the app's
  // LAN address. The browser then sends Host and Origin both naming the
  // attacker's domain, from the victim's private address, so the Origin check
  // and the LAN check pass. Without a password the Host header is what tells
  // it apart.
  test('without a password, a request under a public host name is refused (DNS rebinding)', async (h) => {
    const app = await h.startApp({ env: { ALLOWED_HOSTS: 'sync.example.com' } });
    await app.configure();
    const get = (host) => new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: app.port, path: '/api/config', method: 'GET',
        headers: { Host: host, Origin: `http://${host}` } }, (res) => {
        const body = [];
        res.on('data', (d) => body.push(d));
        res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(body).toString('utf8') }));
      });
      req.on('error', reject);
      req.end();
    });

    const rebound = await get('attacker.example:9342');
    assert.equal(rebound.status, 403);
    assert.match(rebound.text, /ALLOWED_HOSTS/);
    const ws = await h.rawUpgrade(app, { Host: 'attacker.example:9342', Origin: 'http://attacker.example:9342' });
    assert.equal(ws.upgraded, false);
    assert.equal(ws.status, 403);

    for (const host of [`127.0.0.1:${app.port}`, 'tower:9342', 'tower.local:9342', 'sync.example.com']) {
      assert.equal((await get(host)).status, 200, host);
    }
    const local = await h.rawUpgrade(app, { Host: 'tower:9342', Origin: 'http://tower:9342' });
    assert.equal(local.upgraded, true);
  });

  test('sign-in without MFA: wrong password is refused and rate limited, the cookie opens HTTP and WebSocket, logout does not revoke it', async (h) => {
    await seedPullRemote(h);
    const app = await h.startApp();
    await app.configure({}, AUTH);

    assert.equal((await app.request('GET', '/api/status')).status, 401);
    assert.equal((await app.request('POST', '/api/auth/login', { username: 'admin', password: 'nope' })).status, 401);
    const cookie = await signIn(app);
    assert.equal((await app.request('GET', '/api/status', undefined, { Cookie: cookie })).status, 200);
    assert.equal((await h.rawUpgrade(app, { Cookie: cookie })).upgraded, true);

    // Logout only clears the browser's cookie; the signed token stays valid
    // for its full 30 days.
    assert.equal((await app.request('POST', '/api/auth/logout', {}, { Cookie: cookie })).status, 200);
    assert.equal((await app.request('GET', '/api/status', undefined, { Cookie: cookie })).status, 200);

    let limited = null;
    for (let i = 0; i < 12 && !limited; i++) {
      const res = await app.request('POST', '/api/auth/login', { username: 'admin', password: 'wrong' });
      if (res.status === 429) limited = res.status;
    }
    assert.equal(limited, 429, 'eleven wrong passwords did not trip the rate limit');
  });

  test('sign-in with MFA: the code is required, a wrong one is refused, a right one opens the session', async (h) => {
    const app = await h.startApp();
    await app.configure({}, { ...AUTH, mfaEnabled: true, mfaSecret: MFA_SECRET });

    // The status page a logged-out browser would consult says MFA is on.
    assert.deepEqual(await (await app.request('GET', '/api/auth/status')).json, { authEnabled: true, mfaEnabled: true });

    const noCode = await app.request('POST', '/api/auth/login', { username: 'admin', password: WEB_PASSWORD });
    assert.equal(noCode.status, 400, 'a login without a code was accepted');

    const wrongCode = await app.request('POST', '/api/auth/login', { username: 'admin', password: WEB_PASSWORD, mfaCode: '000000' });
    assert.equal(wrongCode.status, 401);

    const rightCode = await app.request('POST', '/api/auth/login', { username: 'admin', password: WEB_PASSWORD, mfaCode: totpNow(MFA_SECRET) });
    assert.equal(rightCode.status, 200, `the derived code was refused: ${rightCode.status} ${rightCode.text}`);
    const cookie = rightCode.headers.get('set-cookie').split(';')[0];
    assert.equal((await app.request('GET', '/api/status', undefined, { Cookie: cookie })).status, 200);
    assert.equal((await h.rawUpgrade(app, { Cookie: cookie })).upgraded, true);
  });

  test('after a skipped pull, /api/status and the WebSocket agree about startTime', async (h) => {
    await seedPullRemote(h);
    await h.sftp.remove('/downloads/A');
    await h.sftp.mkdir('/downloads/A');   // exists and is empty
    const app = await h.startApp();
    await app.configure();

    const socket = h.openSocket(app);
    await socket.opened;
    const result = await app.run(PULL_JOB);
    await h.sleep(500);
    socket.close();

    assert.equal(result.lastCompleted.status, 'success (skipped - empty)');
    // Both surfaces read the same run record now, and the pre-check's
    // skip path clears the record's startTime instead of broadcasting a
    // null over a state that still held the run's start Date (A16).
    const jobOf = (msg) => (msg.jobs || []).find((j) => j.id === PULL_JOB);
    const statuses = socket.messages.filter((m) => m.type === 'status' || m.type === 'init');
    assert.equal(jobOf(statuses.at(-1)).startTime, null, 'the WebSocket said startTime was cleared');
    assert.equal((await app.jobStatus(PULL_JOB)).startTime, null, '/api/status still reported a start time');
  });

  test("the image's own healthcheck reports the container healthy", async (h) => {
    const app = await h.startApp();
    await app.waitHealthy();
    // Docker's HEALTHCHECK (not just the endpoint): the container itself
    // reads as healthy once its periodic /api/health probe has passed
    // often enough.
    await h.until(async () =>
      (await dockerOk(['inspect', '-f', '{{.State.Health.Status}}', app.name])).trim() === 'healthy',
    { timeoutMs: 120000, label: 'the container healthcheck to report healthy' });
  });
});

describe('file explorer', () => {
  test('listing a local folder that does not exist reports it and creates nothing; creating it is an explicit request', async (h) => {
    const app = await h.startApp({ createLocalJobDirs: false });
    await app.configure({ dryRun: true });

    // A20: the listing used to mkdir -p any depth, in dry run too. It now
    // answers 404 with a missing marker, and the folder appears only
    // through the explicit create endpoint.
    const res = await app.request('GET', `/api/explorer/local?jobId=${PULL_JOB}&path=` + encodeURIComponent('made/by/a/GET'));

    assert.equal(res.status, 404);
    assert.equal(res.json.missing, true);
    assert.equal((await app.exec('test -d /local-pull/A/made/by/a/GET && echo yes || echo no')).trim(), 'no');

    const create = await app.request('POST', '/api/explorer/local/create', { jobId: PULL_JOB, path: 'made/by/a/GET' });
    assert.equal(create.status, 200, create.text);
    assert.deepEqual(await (await app.request('GET', `/api/explorer/local?jobId=${PULL_JOB}&path=` + encodeURIComponent('made/by/a/GET'))).json, []);
    assert.equal((await app.exec('test -d /local-pull/A/made/by/a/GET && echo yes')).trim(), 'yes');
  });

  test('a symlink inside the local folder cannot make the explorer list or delete outside it', async (h) => {
    await seedPullRemote(h);
    // A remote symlink comes down as a symlink. Its target is read on this
    // side, so it now points into the app container's own filesystem.
    await h.sftp.exec('ln -s /srv /downloads/A/elsewhere');
    const app = await h.startApp();
    await app.exec('mkdir -p /srv/victim && echo "do not delete" > /srv/victim/important.txt');
    await app.configure();
    await app.run(PULL_JOB);
    assert.equal((await app.exec('readlink /local-pull/A/elsewhere')).trim(), '/srv');

    const list = await app.request('GET', `/api/explorer/local?jobId=${PULL_JOB}&path=elsewhere`);
    assert.equal(list.status, 403);
    assert.match(list.json.error, /outside the configured allowed local roots/);

    const del = await app.request('POST', '/api/explorer/local/delete', { jobId: PULL_JOB, path: 'elsewhere/victim/important.txt' });

    assert.equal(del.status, 403, del.text);
    assert.equal((await app.exec('cat /srv/victim/important.txt')).trim(), 'do not delete');
  });

  test("deleting '.' is refused and preserves the job's local folder", async (h) => {
    const app = await h.startApp();
    await app.configure();
    await app.write('/local-pull/A/some.file', 'x');

    const del = await app.request('POST', '/api/explorer/local/delete', { jobId: PULL_JOB, path: '.' });

    assert.equal(del.status, 403, del.text);
    assert.equal((await app.exec('test -e /local-pull/A/some.file && echo yes || echo no')).trim(), 'yes');
  });

  test('a local job folder replaced by an outside symlink is blocked again when the run starts', async (h) => {
    await seedPullRemote(h);
    const remoteBefore = await h.sftp.hashes('/downloads/A');
    const app = await h.startApp();
    await app.configure();
    await app.exec('mkdir -p /srv && echo keep > /srv/marker.txt && rm -rf /local-pull/A && ln -s /srv /local-pull/A');

    const result = await app.run(PULL_JOB);

    assert.equal(result.lastCompleted.status, 'failed (storage check)');
    assert.match(result.log, /resolves outside the configured allowed local roots/);
    assert.deepEqual(await h.sftp.hashes('/downloads/A'), remoteBefore);
    assert.equal((await app.exec('cat /srv/marker.txt')).trim(), 'keep');
  });

  test("remote paths outside the job's folders need a confirmation; inside them they do not", async (h) => {
    // The job's remote folder is /downloads/A; this is the login's own home
    // directory instead. The explorer still reaches it - that is what makes
    // it useful - but only once the client re-sends the request confirmed
    // (A19, kept otherwise).
    await h.sftp.write('/home/tester/unrelated/file.txt', 'x');
    await seedPullRemote(h);
    const app = await h.startApp();
    await app.configure();

    const outside = await app.request('GET', `/api/explorer/remote?jobId=${PULL_JOB}&path=` + encodeURIComponent('/home/tester/unrelated'));
    assert.equal(outside.status, 403);
    assert.equal(outside.json.confirmRequired, true);
    assert.match(outside.json.error, /outside job p1-pull's remote folder/);

    const outsideConfirmed = await app.request('GET', `/api/explorer/remote?jobId=${PULL_JOB}&confirm=true&path=` + encodeURIComponent('/home/tester/unrelated'));
    assert.equal(outsideConfirmed.status, 200, outsideConfirmed.text);
    assert.deepEqual(outsideConfirmed.json.map((f) => f.name), ['file.txt']);

    // Inside the job's own folder nothing is asked.
    const inside = await app.request('GET', `/api/explorer/remote?jobId=${PULL_JOB}&path=` + encodeURIComponent('/downloads/A'));
    assert.equal(inside.status, 200, inside.text);
    assert.ok(inside.json.length > 0);

    // The same gate on a destructive action.
    const del = await app.request('POST', '/api/explorer/remote/delete', { jobId: PULL_JOB, path: '/home/tester/unrelated/file.txt' });
    assert.equal(del.status, 403);
    assert.equal(del.json.confirmRequired, true);
    assert.equal(await h.sftp.exists('/home/tester/unrelated/file.txt'), true, 'the unconfirmed delete ran anyway');

    const delConfirmed = await app.request('POST', '/api/explorer/remote/delete', { jobId: PULL_JOB, path: '/home/tester/unrelated/file.txt', confirm: true });
    assert.equal(delConfirmed.status, 200, delConfirmed.text);
    assert.equal(await h.sftp.exists('/home/tester/unrelated/file.txt'), false);
  });

  test('a folder pulled through the explorer deletes only when the request asks, not by the job\'s flag', async (h) => {
    await h.sftp.exec('mkdir -p /downloads/x && echo a > /downloads/x/a.txt');
    const app = await h.startApp();
    await app.write('/local-pull/A/x/only-local.txt', 'keep me?\n');
    await app.configure({ delete: true });

    // A22: the job's own delete flag must not reach a one-off transfer. A
    // pull of the folder without `delete` leaves the local-only file alone.
    // /downloads/x is outside the job's remote folder, so the pull is a
    // confirmed one (A19's gate applies to transfers too).
    const pull = await app.request('POST', '/api/explorer/remote/pull', { jobId: PULL_JOB, path: '/downloads/x', isDirectory: true, confirm: true });

    assert.equal(pull.status, 200, pull.text);
    assert.deepEqual((await app.files('/local-pull/A/x')).map((l) => l.split(' ').pop()).sort(),
      ['/local-pull/A/x/a.txt', '/local-pull/A/x/only-local.txt']);
    assert.deepEqual(await h.sftp.entries('/downloads/x'), ['a.txt']);

    // Asked for, the same transfer does delete what the source does not have.
    const pullDeleting = await app.request('POST', '/api/explorer/remote/pull', { jobId: PULL_JOB, path: '/downloads/x', isDirectory: true, delete: true, confirm: true });

    assert.equal(pullDeleting.status, 200, pullDeleting.text);
    assert.deepEqual((await app.files('/local-pull/A/x')).map((l) => l.split(' ').pop()),
      ['/local-pull/A/x/a.txt']);
  });

  test('folder dry runs with delete requested leave missing destination roots absent', async (h) => {
    await h.sftp.remove('/downloads/A', '/downloads/A_lftp', '/downloads/inbox');
    await h.sftp.write('/downloads/A/remote-source.txt', 'remote source\n');
    const app = await h.startApp({ env: { PUID: '0', PGID: '0' }, createLocalJobDirs: false });
    await app.write('/local-push/up/folder/push-source.txt', 'push source\n');
    await app.configure({ delete: true, dryRun: true });

    assert.equal((await app.exec('test -e /local-pull/A && echo yes || echo no')).trim(), 'no');
    assert.equal(await h.sftp.exists('/downloads/inbox'), false);
    const pushSourceBefore = await app.hashes('/local-push/up/folder');
    const pullSourceBefore = await h.sftp.hashes('/downloads/A');

    const push = await app.request('POST', '/api/explorer/local/push', {
      jobId: 'p1-push', path: 'folder', delete: true
    });
    assert.equal(push.status, 200, push.text);
    assert.deepEqual(push.json, { success: true, dryRun: true });
    const remoteRootAfterPush = await h.sftp.exists('/downloads/inbox');

    const pull = await app.request('POST', '/api/explorer/remote/pull', {
      jobId: PULL_JOB, path: '/downloads/A', isDirectory: true, delete: true
    });
    assert.equal(pull.status, 200, pull.text);
    assert.deepEqual(pull.json, { success: true, dryRun: true });
    const localRootAfterPull = (await app.exec('test -e /local-pull/A && echo yes || echo no')).trim() === 'yes';

    assert.deepEqual({ remoteRootAfterPush, localRootAfterPull }, {
      remoteRootAfterPush: false,
      localRootAfterPull: false
    }, 'an Explorer dry run created a missing destination root');
    assert.deepEqual(await app.hashes('/local-push/up/folder'), pushSourceBefore);
    assert.deepEqual(await h.sftp.hashes('/downloads/A'), pullSourceBefore);
  });

  test('explorer transfers are not tagged, so the sync state and the run guard do not see them', async (h) => {
    await h.sftp.exec('mkdir -p /downloads/x && dd if=/dev/zero of=/downloads/x/big.bin bs=1024 count=64 2>/dev/null');
    const app = await h.startApp();
    await app.configure(SLOW);

    const pull = app.request('POST', '/api/explorer/remote/pull', { jobId: PULL_JOB, path: '/downloads/x/big.bin', isDirectory: false, confirm: true });
    let during = null;
    for (let i = 0; i < 60 && !during; i++) {
      const procs = await app.procs();
      if (procs.some((p) => p.comm === 'lftp')) during = { procs, status: await app.jobStatus(PULL_JOB) };
      else await h.sleep(150);
    }
    assert.equal((await pull).status, 200);

    assert.ok(during, 'never saw the explorer transfer running');
    assert.ok(during.procs.some((p) => p.comm === 'lftp'), 'expected a plain lftp process');
    assert.equal(during.procs.some((p) => /^(lftp|ssh)-r\d+$/.test(p.comm)), false, 'explorer transfer was tagged');
    assert.equal(during.status.isSyncing, false);
  });
});

describe('configuration and secrets', () => {
  test('saving a job refuses /, relative paths, and local folders outside allowed roots', async (h) => {
    const app = await h.startApp();
    const base = {
      connections: [app.connection()],
      averageSpeedDays: 7,
      allowedLocalRoots: [{ path: '/local-pull' }, { path: '/local-push' }]
    };
    for (const [job, description] of [
      [app.job({ target: '/' }), 'root folder'],
      [app.pushJob({ source: 'relative/dir' }), 'relative folder'],
      [app.job({ target: '/etc' }), 'outside folder']
    ]) {
      const saved = await app.request('POST', '/api/config', { ...base, jobs: [job] });
      assert.equal(saved.status, 400, `${description} was accepted: ${saved.text}`);
    }

    const saved = await app.request('POST', '/api/config', {
      ...base,
      jobs: [app.job({ target: '/local-pull/custom' })]
    });
    assert.equal(saved.status, 200, saved.text);
    assert.equal(saved.json.config.allowedLocalRoots[0].path, '/local-pull');
    assert.equal(saved.json.config.jobs[0].target, '/local-pull/custom');
  });

  test('boot disables a configured job whose local folder resolves outside its allowed root', async (h) => {
    const app = await h.startApp();
    await app.configure({ target: '/local-pull/A', pullCronEnabled: true, pullCronSchedule: '* * * * *' });
    await app.exec('mkdir -p /outside; rm -rf /local-pull/A; ln -s /outside /local-pull/A');
    await app.stop();
    await app.restart();

    const blocked = await h.until(async () => {
      const config = (await app.request('GET', '/api/config')).json;
      return config.jobs.find((job) => job.id === PULL_JOB)?.storageBlocked ? config.jobs[0] : null;
    }, { timeoutMs: 10000, label: 'the unsafe boot path to be disabled' });

    assert.equal(blocked.enabled, false);
    assert.match(blocked.storageBlockedReason, /resolves outside/);
    assert.equal((await app.request('GET', '/api/health')).status, 200);
    assert.match(await app.containerLogs(), /\[Storage\] Disabled job p1-pull:/);
  });

  test('the SFTP password is masked in the API and absent from every log', async (h) => {
    await seedPullRemote(h);
    const app = await h.startApp();
    await app.configure({ logLevel: 3 });
    const result = await app.run(PULL_JOB);

    assert.equal(result.lastCompleted.status, 'success');
    assert.match(result.log, /\[DEBUG\] Executing LFTP script:/);
    assert.doesNotMatch(result.log, /testing-password/);
    assert.doesNotMatch(await app.containerLogs(), /testing-password/);
    const status = await app.request('GET', '/api/config');
    assert.equal(status.json.connections[0].pass, '••••••••');
    assert.equal('sessionSecret' in status.json, false);
    assert.equal('authPass' in status.json, false);
    // A job carries no secret of its own.
    assert.equal('pass' in status.json.jobs[0], false);

    // The Explorer's stderr line (A29, 4.2): a listing of a folder that is not
    // there leaves lftp's own words in the container log, masked like every
    // other line. Nothing of the password, in either the escaped or the plain
    // form lftp would echo.
    const listing = await app.request('GET',
      `/api/explorer/remote?path=${encodeURIComponent('/downloads/A/no-such-folder')}&jobId=${PULL_JOB}`);
    assert.equal(listing.status, 500, listing.text);
    await h.until(async () => /\[Explorer\] lftp stderr output:/.test(await app.containerLogs()),
      { label: "the Explorer's stderr line in the container log" });
    const explorerLogs = await app.containerLogs();
    assert.doesNotMatch(explorerLogs, /testing-password/);
    assert.doesNotMatch(listing.text, /testing-password/);
  });

  test('a log is one job\'s, and a direction is not one', async (h) => {
    const app = await h.startApp();
    await app.configure();

    // The job's own log is served, and so is the app log for the lines that
    // belong to no job (4.3).
    assert.equal((await app.request('GET', `/api/logs/${PULL_JOB}?lines=50`)).status, 200);
    assert.equal((await app.request('GET', '/api/logs/app?lines=50')).status, 200);

    // The direction the surface used to take is refused rather than answered
    // with some job's file, and so is an id that names no job. Both refusals
    // are JSON, so a client can say what went wrong instead of reading "".
    const direction = await app.request('GET', '/api/logs/pull?lines=50');
    assert.equal(direction.status, 404, direction.text);
    assert.match(direction.json.error, /per job/);
    const unknown = await app.request('GET', '/api/logs/no-such-job?lines=50');
    assert.equal(unknown.status, 404, unknown.text);
    assert.equal((await app.request('POST', '/api/logs/pull/clear')).status, 404);

    // Clearing one job's log empties that file, and nothing else.
    const cleared = await app.request('POST', `/api/logs/${PULL_JOB}/clear`);
    assert.equal(cleared.status, 200, cleared.text);
    assert.equal((await app.request('GET', `/api/logs/${PULL_JOB}?lines=50`)).text, '');
    assert.equal((await app.request('GET', '/api/logs/app?lines=50')).status, 200);
  });

  test('the remote cleanup failure line carries no secret either', async (h) => {
    await seedPullRemote(h);
    // A file the mirror leaves behind, so the after-run cleanup has something
    // to move back - and a same-name file arriving in the source folder while
    // the pull runs makes that move collide, which fails the cleanup.
    await h.sftp.write('/downloads/A/keep.partial', 'left for the cleanup\n');
    const app = await h.startApp();
    await app.configure({ ...SLOW, excludePatterns: '*.partial' });

    const before = await startSlowPull(h, app);
    await h.sftp.write('/downloads/A/keep.partial', 'a same-name file left in the source folder\n');
    await app.waitSync(PULL_JOB, { before });

    await h.until(async () => /\[Pull\] Remote directory cleanup failed/.test(await app.containerLogs()),
      { timeoutMs: 45000, label: 'the remote cleanup failure line' });
    const logs = await app.containerLogs();
    // The line names the exit code and lftp's words, and neither holds the
    // password (A29).
    assert.match(logs, /\[Pull\] Remote directory cleanup failed \(exit code: [1-9]\d* \):/);
    assert.doesNotMatch(logs, /testing-password/);
  });

  test('a password kept in a file is read at use time, and neither the file nor its content reaches a client', async (h) => {
    await seedPullRemote(h);
    const app = await h.startApp();
    // The path a Docker secret would be mounted at, written as the app's own
    // user so it can read it at all.
    const SECRET_FILE = '/config/sftp-password';
    await app.write(SECRET_FILE, `${PASSWORD}\n`);
    await app.configure({ pass: `file:${SECRET_FILE}` });

    // The API masks the path exactly like it masked the password: a client,
    // an export and every response carry neither the value nor where it lives.
    const stored = (await app.request('GET', '/api/config')).json.connections[0];
    assert.equal(stored.pass, '••••••••');
    // The job's own log (4.3): one file per job, and its export is the
    // redacted one the log drawer's shield button downloads.
    for (const view of ['/api/config', '/api/status', '/api/history', `/api/logs/${PULL_JOB}?lines=5000`]) {
      const text = (await app.request('GET', view)).text;
      assert.doesNotMatch(text, new RegExp(PASSWORD), `${view} carries the password`);
      assert.doesNotMatch(text, /sftp-password/, `${view} carries the path of the file`);
    }

    const result = await app.run(PULL_JOB);
    assert.equal(result.refused, null, 'the run was refused');
    assert.equal(result.lastCompleted.status, 'success', result.log);
    assert.doesNotMatch(result.log, new RegExp(PASSWORD));
    assert.doesNotMatch(await app.containerLogs(), new RegExp(PASSWORD));

    // The redacted export of the log: identifiers go, and the password was
    // never in there to begin with.
    const exported = (await app.request('GET', `/api/logs/${PULL_JOB}?redact=true&lines=5000`)).text;
    assert.doesNotMatch(exported, new RegExp(PASSWORD));
    assert.doesNotMatch(exported, /sftp-password/);

    // A rotated file is what the next run reads, with no restart: the wrong
    // password that is written now is the one the check fails with, and it
    // stays out of the log too.
    await app.write(SECRET_FILE, 'rotated-wrong-password\n');
    await seedPullRemote(h);
    const failed = await app.run(PULL_JOB);
    assert.match(failed.lastCompleted.status, /^failed/, 'the rotated password was not used');
    assert.doesNotMatch(failed.log, /rotated-wrong-password/);
    assert.doesNotMatch(await app.containerLogs(), /rotated-wrong-password/);

    // And a file that is not there at all is named in the log, without stopping
    // the app or reaching the remote.
    await app.exec(`rm -f ${SECRET_FILE}`);
    const missing = await app.run(PULL_JOB);
    assert.equal(missing.lastCompleted.status, 'failed (validation error)', missing.log);
    assert.match(missing.log, /the credentials file \/config\/sftp-password could not be read/);
  });

  test('the connection test uses the saved connection\'s host key, and reports an unconfirmed one', async (h) => {
    const app = await h.startApp();
    await app.configure();   // the fixture confirms p1's host key

    // The editor posts the selected connection; a caller that posts only the
    // form's fields still gets the stored connection with that host and login,
    // whose key and known_hosts are the ones a test has to use (4.1).
    const saved = await app.request('POST', '/api/test-connection', {
      host: h.SFTP.host, port: '22', login: h.SFTP.login, pass: PASSWORD
    });
    assert.equal(saved.status, 200, saved.text);
    assert.equal(saved.json.success, true, saved.text);
    assert.equal(saved.json.hostKeyVerified, true);
    assert.doesNotMatch(saved.json.message || '', /not verified/);

    // Named explicitly, and with the mask the form shows, which resolves to
    // the stored password.
    const named = await app.request('POST', '/api/test-connection', {
      connectionId: 'p1', host: h.SFTP.host, port: '22', login: h.SFTP.login, pass: PASSWORD
    });
    assert.equal(named.json.success, true, named.text);
    const masked = await app.request('POST', '/api/test-connection', {
      connectionId: 'p1', host: h.SFTP.host, port: '22', login: h.SFTP.login, pass: '••••••••'
    });
    assert.equal(masked.json.success, true, masked.text);

    // A saved connection whose host key nobody has confirmed says that, instead
    // of reporting ssh's words about a server that is perfectly healthy.
    const unconfirmed = await h.startApp();
    await unconfirmed.configure({}, {}, { confirmHostKeys: false });
    const refused = await unconfirmed.request('POST', '/api/test-connection', {
      host: h.SFTP.host, port: '22', login: h.SFTP.login, pass: PASSWORD
    });
    assert.equal(refused.json.success, false, refused.text);
    assert.match(refused.json.error, /has not been confirmed for connection p1/);
    assert.doesNotMatch(refused.json.error, /Host key verification failed/);
    assert.equal(refused.json.hostKey.state, 'unknown');

    // A form that has not been saved has no key and no known_hosts to pin the
    // host key against: the test proves the credentials and says so.
    const unsaved = await unconfirmed.request('POST', '/api/test-connection', {
      host: h.SFTP.host, port: '22', login: 'other', pass: 'other-password'
    });
    assert.equal(unsaved.json.success, true, unsaved.text);
    assert.equal(unsaved.json.hostKeyVerified, false);
    assert.match(unsaved.json.message, /host key is not verified/);

    // A wrong password for that unsaved form is still a failure, not a pass
    // with a note.
    const wrong = await unconfirmed.request('POST', '/api/test-connection', {
      host: h.SFTP.host, port: '22', login: 'other', pass: 'not-the-password'
    });
    assert.equal(wrong.json.success, false, wrong.text);
    assert.doesNotMatch(wrong.text, /not-the-password/);
  });

  test('a wrong remote password is a check error that starts the connection cooldown, and the password stays out of the log', async (h) => {
    await seedPullRemote(h);
    const app = await h.startApp();
    await app.configure({ pass: 'wrong-password-123' });

    const result = await app.run(PULL_JOB);

    assert.equal(result.lastCompleted.status, 'failed (check error)');
    // The check is where a wrong password shows up, and its failure now
    // starts the connection's cooldown (2.8, finding A8) - it used to be
    // invisible to it, so every scheduled tick tried two logins again.
    assert.match(result.log, /\[Cooldown\] auth failure on connection p1/);
    assert.match(await app.containerLogs(), /\[Cooldown\]/);
    assert.match(result.log, /Retrying in 15s/);
    assert.doesNotMatch(result.log, /wrong-password-123/);
    assert.doesNotMatch(await app.containerLogs(), /wrong-password-123/);
  });

  test('editing config.json inside the container changes nothing until a restart', async (h) => {
    const app = await h.startApp();
    await app.configure();

    // The config is cached in memory (A34), so a hand edit of the file
    // behind the cache is invisible to the running app.
    await app.exec('node -e \'const fs = require("fs"); const f = "/config/config.json"; ' +
      'const c = JSON.parse(fs.readFileSync(f, "utf8")); c.averageSpeedDays = 42; ' +
      'fs.writeFileSync(f, JSON.stringify(c, null, 2))\'');
    assert.equal((await app.request('GET', '/api/config')).json.averageSpeedDays, 7);

    // The atomic save writes a 0600 temp file and renames it over the old
    // one, so a save leaves config.json private - checked here because
    // Windows, where the unit tests run, cannot see modes through stat().
    assert.equal((await app.exec("stat -c '%a' /config/config.json")).trim(), '600');

    // After a restart the edited file is what loads.
    await app.stop();
    await app.restart();
    assert.equal((await app.request('GET', '/api/config')).json.averageSpeedDays, 42);
  });

  test('a config.json that does not parse is a startup error naming the path and the parse message', async (h) => {
    const app = await h.startApp();
    await app.configure();
    await app.write('/config/config.json', '{ this is not json');
    await app.stop();

    await dockerOk(['start', app.name]);
    await h.until(async () => (await app.state()) === 'exited',
      { timeoutMs: 30000, label: 'the app to exit on the unparseable config' });
    assert.notEqual((await dockerOk(['inspect', '-f', '{{.State.ExitCode}}', app.name])).trim(), '0');

    const logs = await app.containerLogs();
    // The path, and V8's own parse message after it (its wording differs
    // between Node versions, so only its presence is asserted).
    assert.match(logs, /Could not parse the config file \/config\/config\.json: .+/);
    assert.doesNotMatch(logs, /Error reading config file/);
  });
});
