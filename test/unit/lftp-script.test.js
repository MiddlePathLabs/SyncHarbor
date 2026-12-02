'use strict';
// Unit tests for lib/lftp-script.js, the pure builders behind every lftp
// script the app writes. Run with `node --test test/unit/` (the test script
// in package.json runs them before the integration suite).
//
// The six sync variants are compared with test/integration/snapshots/ - the
// same files the integration suite compares with what the app logs at log
// level 3, so the builders cannot drift from the shipped scripts without one
// of the two failing. The pre-check, cleanup and explorer scripts are never
// logged by the app, so their baselines are pinned here, taken from the
// inlined script text the module replaced in 1.2.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const lftp = require('../../lib/lftp-script.js');

const SNAPSHOTS = path.join(__dirname, '..', 'integration', 'snapshots');

// The SSH state of the harness's connection p1 as the app holds it once its
// files have been copied to the runtime directory (4.1): its own key, and its
// own known_hosts that every login reads.
const KEY = { keyPath: '/tmp/lftp/conn/p1/id_rsa' };
const KNOWN_HOSTS = '/tmp/lftp/conn/p1/known_hosts';
const PINNED = ` -o StrictHostKeyChecking=yes -o UserKnownHostsFile=${KNOWN_HOSTS}`;
// The Explorer's connect program reads the same connection's known_hosts, with
// its own timeouts and the key only when the connection has one (4.1).
const EXPLORER_PINNED = `set sftp:connect-program "ssh -a -x${PINNED} -o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=3"
`;
// The tagged binaries live in a directory per run (1.6), so the builders are
// handed a run's tag the way the app hands them the run's own.
const sshBinFor = (tag) => `/tmp/lftp/bin/${tag}/ssh-${tag}`;

// A script names its run's tagged binaries (and their directory), so both
// sides of the snapshot comparison are normalised to one tag - the same
// normalisation the integration suite's snapshot() applies, documented there.
const normaliseRunTag = (s) => s.replace(/\br\d+\b/g, 'rX');

// The harness's default profile (test/integration/lib/harness.js) and its
// every-option variant (the "lftp scripts" cases), so the parameters here are
// the ones the snapshots were taken with.
const DEFAULT_PROFILE = {
  host: 'sftp', port: '22', login: 'tester', pass: 'testing-password',
  localPushDir: '/local-push/up', remotePullDir: '/downloads/inbox',
  remotePushDir: '/downloads/A', localPullDir: '/local-pull/A',
  nfile: '2', nsegment: '16', minchunk: '1'
};
const ALL_OPTIONS = {
  ...DEFAULT_PROFILE,
  nfile: '3', nsegment: '8', minchunk: '4',
  syncDelete: true, syncDryRun: true, syncIgnoreTime: true, syncOnlyMissing: true,
  excludePatterns: '*.tmp, .DS_Store', includePatterns: '*.bin',
  // SLOW: a throttle that is active all week.
  throttleEnabled: true, throttleDownloadLimit: 8, throttleUploadLimit: 8,
  throttleScheduleStart: '00:00', throttleScheduleEnd: '23:59', throttleScheduleDays: [0, 1, 2, 3, 4, 5, 6]
};

// The app masks the password before the script reaches the log; the snapshots
// hold the masked text.
const mask = (s) => s.split('testing-password').join('***');

// The profile, the module state and the throttle decision, gathered the way
// server.js's scriptInputs() gathers them.
// The snapshots are of jobs that move (the integration harness's jobs set
// "transferMode": "move"); a copying job is tested on its own below.
function syncOpts(direction, profile, useKey) {
  return {
    direction,
    transferMode: 'move',
    sshBin: sshBinFor('r1'),
    key: useKey ? { ...KEY } : null,
    knownHosts: KNOWN_HOSTS,
    sshTransferOpts: lftp.LFTP_SSH_TRANSFER_OPTS,
    sftpSettings: lftp.LFTP_SFTP_TRANSFER_SETTINGS,
    host: profile.host,
    port: parseInt(profile.port, 10) || 22,
    login: profile.login,
    pass: profile.pass,
    tuning: {
      minchunk: parseInt(profile.minchunk, 10) || 1,
      nsegment: parseInt(profile.nsegment, 10) || 16,
      nfile: parseInt(profile.nfile, 10) || 2
    },
    throttle: {
      active: lftp.isThrottleActive(profile, new Date('2026-11-29T12:00:00')),
      downBytes: lftp.throttleLimitBytes(profile.throttleDownloadLimit, 1024),
      upBytes: lftp.throttleLimitBytes(profile.throttleUploadLimit, 512)
    },
    flags: {
      syncDelete: profile.syncDelete, syncDryRun: profile.syncDryRun,
      syncIgnoreTime: profile.syncIgnoreTime, syncOnlyMissing: profile.syncOnlyMissing,
      excludePatterns: profile.excludePatterns, includePatterns: profile.includePatterns
    },
    source: direction === 'push' ? profile.localPushDir : profile.remotePushDir,
    target: direction === 'push' ? profile.remotePullDir : profile.localPullDir
  };
}

const NO_THROTTLE = { active: false, downBytes: 0, upBytes: 0 };
const THROTTLED = { active: true, downBytes: 8192, upBytes: 8192 };
const PLAIN_FLAGS = {
  syncDelete: false, syncDryRun: false, syncIgnoreTime: false, syncOnlyMissing: false,
  excludePatterns: '', includePatterns: ''
};
const ALL_FLAGS = {
  syncDelete: true, syncDryRun: true, syncIgnoreTime: true, syncOnlyMissing: true,
  excludePatterns: '*.tmp, .DS_Store', includePatterns: '*.bin'
};
const TUNING = { minchunk: 1, nsegment: 16, nfile: 2 };
const WIDE_TUNING = { minchunk: 4, nsegment: 8, nfile: 3 };
const CONNECTION = { host: 'sftp', port: 22, login: 'tester', pass: 'testing-password', knownHosts: KNOWN_HOSTS };

function explorerOpts(direction, { key = null, tuning = TUNING, throttle = NO_THROTTLE, flags = PLAIN_FLAGS, item } = {}) {
  return {
    direction,
    key,
    knownHosts: KNOWN_HOSTS,
    sshTransferOpts: lftp.LFTP_SSH_TRANSFER_OPTS,
    sftpSettings: lftp.LFTP_SFTP_TRANSFER_SETTINGS,
    ...CONNECTION,
    tuning,
    throttle,
    flags,
    item
  };
}

// ---------------------------------------------------------------- the builders

test('syncScript equals the six integration snapshots, byte for byte', () => {
  const cases = [
    ['push-default.txt', syncOpts('push', DEFAULT_PROFILE, false)],
    ['push-all-options.txt', syncOpts('push', ALL_OPTIONS, false)],
    ['push-key.txt', syncOpts('push', DEFAULT_PROFILE, true)],
    ['pull-default.txt', syncOpts('pull', DEFAULT_PROFILE, false)],
    ['pull-all-options.txt', syncOpts('pull', ALL_OPTIONS, false)],
    ['pull-key.txt', syncOpts('pull', DEFAULT_PROFILE, true)]
  ];
  for (const [file, opts] of cases) {
    // The snapshot is scriptFromLog()'s slice of the app's [DEBUG] block, and
    // that block's template adds one newline after the script text. The run
    // tag is normalised on both sides (see normaliseRunTag above).
    const expected = normaliseRunTag(fs.readFileSync(path.join(SNAPSHOTS, file), 'utf8').replace(/\r\n/g, '\n'));
    assert.equal(normaliseRunTag(mask(lftp.syncScript(opts))) + '\n', expected, file);
  }
});

test('syncScript: a pull with no throttle keeps the empty line where the block would be', () => {
  const script = lftp.syncScript(syncOpts('pull', DEFAULT_PROFILE, false));
  // Since 1.4 the pull sets the same net timeout/retry block as the push, so
  // the empty line now sits between that block and the mkdir/mv claim.
  assert.match(script, /set net:reconnect-interval-max 10\n\nmkdir -f "\/downloads\/A"/);
});

test('syncScript can keep push sources and disable delete for a first-copy run', () => {
  const opts = syncOpts('push', { ...DEFAULT_PROFILE, syncDelete: true }, false);
  const script = lftp.syncScript({
    ...opts,
    removeSourceFiles: false,
    flags: { ...opts.flags, syncDelete: false }
  });

  assert.match(script, /^mirror -R -c -v "\/local-push\/up\/" "\/downloads\/inbox"$/m);
  assert.doesNotMatch(script, /--Remove-source-files|--delete/);
});

test('preCheckScript always sets the tagged connect program; key options only with a key', () => {
  assert.equal(lftp.preCheckScript({ sshBin: sshBinFor('r1'), key: null, ...CONNECTION, remoteDir: '/downloads/A' }), `set sftp:connect-program "/tmp/lftp/bin/r1/ssh-r1 -a -x${PINNED}"
open -p "22" -u "tester,testing-password" sftp://"sftp"
set sftp:auto-confirm yes
set net:timeout 10
set net:max-retries 2
set net:reconnect-interval-base 5
set net:reconnect-interval-max 5
set ftp:list-options -a
set cache:enable no
echo __LSM_REMOTE_LISTING_FIRST_START__
find "/downloads/A" || echo __LSM_REMOTE_LISTING_FIRST_FAILED__
echo __LSM_REMOTE_LISTING_FIRST_END__
quit
`);
  assert.equal(lftp.preCheckScript({ sshBin: sshBinFor('r1'), key: { ...KEY }, ...CONNECTION, remoteDir: '/downloads/A' }), `set sftp:connect-program "/tmp/lftp/bin/r1/ssh-r1 -a -x -o StrictHostKeyChecking=yes -o UserKnownHostsFile=/tmp/lftp/conn/p1/known_hosts -o ConnectTimeout=10 -o ServerAliveInterval=10 -o ServerAliveCountMax=2 -i /tmp/lftp/conn/p1/id_rsa"
open -p "22" -u "tester,testing-password" sftp://"sftp"
set sftp:auto-confirm yes
set net:timeout 10
set net:max-retries 2
set net:reconnect-interval-base 5
set net:reconnect-interval-max 5
set ftp:list-options -a
set cache:enable no
echo __LSM_REMOTE_LISTING_FIRST_START__
find "/downloads/A" || echo __LSM_REMOTE_LISTING_FIRST_FAILED__
echo __LSM_REMOTE_LISTING_FIRST_END__
quit
`);
});

test('remoteListingVerifyScript disables cache and checks every discovered parent directory', () => {
  assert.equal(lftp.remoteListingVerifyScript({
    sshBin: sshBinFor('r1'), key: null, ...CONNECTION, remoteDir: '/downloads/A'
  }, ['/downloads/A', '/downloads/A/sub']), `set sftp:connect-program "/tmp/lftp/bin/r1/ssh-r1 -a -x${PINNED}"
open -p "22" -u "tester,testing-password" sftp://"sftp"
set sftp:auto-confirm yes
set net:timeout 10
set net:max-retries 2
set net:reconnect-interval-base 5
set net:reconnect-interval-max 5
set ftp:list-options -a
set cache:enable no
echo __LSM_REMOTE_LISTING_SECOND_START__
find "/downloads/A" || echo __LSM_REMOTE_LISTING_SECOND_FAILED__
echo __LSM_REMOTE_LISTING_SECOND_END__
echo __LSM_REMOTE_LISTING_METADATA_0_START__
cls -l -a "/downloads/A" || echo __LSM_REMOTE_LISTING_METADATA_0_FAILED__
echo __LSM_REMOTE_LISTING_METADATA_0_END__
echo __LSM_REMOTE_LISTING_METADATA_1_START__
cls -l -a "/downloads/A/sub" || echo __LSM_REMOTE_LISTING_METADATA_1_FAILED__
echo __LSM_REMOTE_LISTING_METADATA_1_END__
quit
`);
});

test('cleanupScript always sets the tagged connect program, dotfile pattern included', () => {
  const expected = `set sftp:connect-program "/tmp/lftp/bin/r1/ssh-r1 -a -x${PINNED}"
open -p "22" -u "tester,testing-password" sftp://"sftp"
set sftp:auto-confirm yes
set cache:enable no
set net:timeout 15
set net:max-retries 2
set net:reconnect-interval-base 5
set net:reconnect-interval-max 5
cls -d "/downloads/A_lftp" || exit 0
echo __LSM_CLEANUP_DIR_PRESENT__
mmv "/downloads/A_lftp/*" "/downloads/A/"
mmv "/downloads/A_lftp/.[!.]*" "/downloads/A/"
rmdir "/downloads/A_lftp"
quit
`;
  assert.equal(lftp.cleanupScript({ sshBin: sshBinFor('r1'), key: null, ...CONNECTION, remoteDir: '/downloads/A' }), expected);
  assert.equal(lftp.cleanupScript({ sshBin: sshBinFor('r1'), key: null, ...CONNECTION, remoteDir: '/downloads/A/' }), expected);
  const rest = expected.slice(expected.indexOf('\n') + 1);   // everything but the connect-program line
  assert.equal(lftp.cleanupScript({ sshBin: sshBinFor('r1'), key: { ...KEY }, ...CONNECTION, remoteDir: '/downloads/A' }), `set sftp:connect-program "/tmp/lftp/bin/r1/ssh-r1 -a -x -o StrictHostKeyChecking=yes -o UserKnownHostsFile=/tmp/lftp/conn/p1/known_hosts -o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -i /tmp/lftp/conn/p1/id_rsa"
` + rest);
});

// The startup reconciliation's probe and move scripts (2.4). Like the
// cleanup script they are never logged by the app, so their baselines are
// pinned here: read-only probe, one mv per entry going back.
test('reconcileProbeScript lists both folders without creating anything', () => {
  const expected = `set sftp:connect-program "ssh -a -x${PINNED}"
open -p "22" -u "tester,testing-password" sftp://"sftp"
set sftp:auto-confirm yes
set cache:enable no
set net:timeout 15
set net:max-retries 2
set net:reconnect-interval-base 5
set net:reconnect-interval-max 5
cls -1 -B "/downloads/A"
echo __LSM_RECON_SOURCE_LISTED__
cls -d -B "/downloads/A_lftp" || echo __LSM_RECON_TEMP_MISSING__
cls -1 -B "/downloads/A_lftp"
echo __LSM_RECON_TEMP_LISTED__
quit
`;
  assert.equal(lftp.reconcileProbeScript({ sshBin: 'ssh', key: null, ...CONNECTION, remoteDir: '/downloads/A' }), expected);
  const rest = expected.slice(expected.indexOf('\n') + 1);
  assert.equal(lftp.reconcileProbeScript({ sshBin: 'ssh', key: { ...KEY }, ...CONNECTION, remoteDir: '/downloads/A' }), `set sftp:connect-program "ssh -a -x -o StrictHostKeyChecking=yes -o UserKnownHostsFile=/tmp/lftp/conn/p1/known_hosts -o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -i /tmp/lftp/conn/p1/id_rsa"
` + rest);
});

test('reconcileMoveScript moves one entry at a time and rmdir\'s only an emptied _lftp', () => {
  assert.equal(lftp.reconcileMoveScript({ sshBin: 'ssh', key: null, ...CONNECTION, remoteDir: '/downloads/A', names: ['one.bin', 'sub'], removeTempDir: true }), `set sftp:connect-program "ssh -a -x${PINNED}"
open -p "22" -u "tester,testing-password" sftp://"sftp"
set sftp:auto-confirm yes
set cache:enable no
set net:timeout 15
set net:max-retries 2
set net:reconnect-interval-base 5
set net:reconnect-interval-max 5
mv "/downloads/A_lftp/one.bin" "/downloads/A/one.bin"
mv "/downloads/A_lftp/sub" "/downloads/A/sub"
rmdir "/downloads/A_lftp"
quit
`);
  // A collision stays behind, so the temp directory is not removed.
  assert.doesNotMatch(lftp.reconcileMoveScript({ sshBin: 'ssh', key: null, ...CONNECTION, remoteDir: '/downloads/A', names: ['one.bin'], removeTempDir: false }), /rmdir/);
});

test('explorerScript matches the text the app sent before 1.2', () => {
  const pushFile = lftp.explorerScript(explorerOpts('push', {
    item: { isDirectory: false, localPath: '/local-push/up/a.bin', remoteRoot: '/downloads/inbox', remoteDest: '/downloads/inbox/a.bin' }
  }));
  assert.equal(pushFile, `${EXPLORER_PINNED}open -p "22" -u "tester,testing-password" sftp://"sftp"
set sftp:auto-confirm yes
set cmd:interactive yes
set cmd:show-status yes
set cmd:status-interval 1s
set net:timeout 15
set net:max-retries 2
set net:reconnect-interval-base 5
set net:reconnect-interval-max 5
set pget:min-chunk-size 1M
set sftp:max-packets-in-flight 64
set sftp:size-read 64k
mkdir -f "/downloads/inbox"
put -c "/local-push/up/a.bin" -o "/downloads/inbox/a.bin"
wait all
quit
`);

  const pushDir = lftp.explorerScript(explorerOpts('push', {
    tuning: WIDE_TUNING, throttle: THROTTLED, flags: ALL_FLAGS,
    item: { isDirectory: true, localPath: '/local-push/up/dir', remoteRoot: '/downloads/inbox', remoteDest: '/downloads/inbox/dir' }
  }));
  assert.equal(pushDir, `${EXPLORER_PINNED}open -p "22" -u "tester,testing-password" sftp://"sftp"
set sftp:auto-confirm yes
set cmd:interactive yes
set cmd:show-status yes
set cmd:status-interval 1s
set net:timeout 15
set net:max-retries 2
set net:reconnect-interval-base 5
set net:reconnect-interval-max 5
set pget:min-chunk-size 4M
set sftp:max-packets-in-flight 64
set sftp:size-read 64k
set net:limit-total-rate 8192:8192
set net:limit-rate 8192:8192
set mirror:use-pget-n 8
set mirror:parallel-transfer-count 3
set mirror:parallel-directories yes
mirror -R -c -v --delete --dry-run --ignore-time --only-missing -X "*.tmp" -X ".DS_Store" -I "*.bin" "/local-push/up/dir/" "/downloads/inbox/dir"
wait all
quit
`);

  const pushKeyFile = lftp.explorerScript(explorerOpts('push', {
    key: { ...KEY },
    item: { isDirectory: false, localPath: '/local-push/up/a.bin', remoteRoot: '/downloads/inbox', remoteDest: '/downloads/inbox/a.bin' }
  }));
  assert.match(pushKeyFile, /^set sftp:connect-program "ssh -a -x -o Compression=no /);
  assert.ok(pushKeyFile.endsWith(` -i /tmp/lftp/conn/p1/id_rsa"
open -p "22" -u "tester,testing-password" sftp://"sftp"
set sftp:auto-confirm yes
set cmd:interactive yes
set cmd:show-status yes
set cmd:status-interval 1s
set net:timeout 15
set net:max-retries 2
set net:reconnect-interval-base 5
set net:reconnect-interval-max 5
set pget:min-chunk-size 1M
set sftp:max-packets-in-flight 64
set sftp:size-read 64k
mkdir -f "/downloads/inbox"
put -c "/local-push/up/a.bin" -o "/downloads/inbox/a.bin"
wait all
quit
`), 'the key variant differs only by the connect-program line');

  const pullFile = lftp.explorerScript(explorerOpts('pull', {
    item: { isDirectory: false, localPath: '/local-pull/A/a.bin', remotePath: '/downloads/A/a.bin' }
  }));
  assert.equal(pullFile, `${EXPLORER_PINNED}open -p "22" -u "tester,testing-password" sftp://"sftp"
set sftp:auto-confirm yes
set cmd:interactive yes
set cmd:show-status yes
set cmd:status-interval 1s
set net:timeout 15
set net:max-retries 2
set net:reconnect-interval-base 5
set net:reconnect-interval-max 5
set pget:min-chunk-size 1M
set sftp:max-packets-in-flight 64
set sftp:size-read 64k
set pget:default-n 16
pget -n 16 -c "/downloads/A/a.bin" -o "/local-pull/A/a.bin"
wait all
quit
`);

  const pullDir = lftp.explorerScript(explorerOpts('pull', {
    tuning: WIDE_TUNING, throttle: THROTTLED, flags: ALL_FLAGS,
    item: { isDirectory: true, localPath: '/local-pull/A/dir', remotePath: '/downloads/A/dir' }
  }));
  assert.equal(pullDir, `${EXPLORER_PINNED}open -p "22" -u "tester,testing-password" sftp://"sftp"
set sftp:auto-confirm yes
set cmd:interactive yes
set cmd:show-status yes
set cmd:status-interval 1s
set net:timeout 15
set net:max-retries 2
set net:reconnect-interval-base 5
set net:reconnect-interval-max 5
set pget:min-chunk-size 4M
set sftp:max-packets-in-flight 64
set sftp:size-read 64k
set net:limit-total-rate 8192:8192
set net:limit-rate 8192:8192
set mirror:use-pget-n 8
set mirror:parallel-transfer-count 3
set mirror:parallel-directories yes
mirror -c -v --delete --dry-run --ignore-time --only-missing -X "*.tmp" -X ".DS_Store" -I "*.bin" "/downloads/A/dir/" "/local-pull/A/dir"
wait all
quit
`);

  const pullKeyDir = lftp.explorerScript(explorerOpts('pull', {
    key: { ...KEY },
    item: { isDirectory: true, localPath: '/local-pull/A/dir', remotePath: '/downloads/A/dir' }
  }));
  assert.ok(pullKeyDir.endsWith(` -i /tmp/lftp/conn/p1/id_rsa"
open -p "22" -u "tester,testing-password" sftp://"sftp"
set sftp:auto-confirm yes
set cmd:interactive yes
set cmd:show-status yes
set cmd:status-interval 1s
set net:timeout 15
set net:max-retries 2
set net:reconnect-interval-base 5
set net:reconnect-interval-max 5
set pget:min-chunk-size 1M
set sftp:max-packets-in-flight 64
set sftp:size-read 64k
set mirror:use-pget-n 16
set mirror:parallel-transfer-count 2
set mirror:parallel-directories yes
mirror -c -v "/downloads/A/dir/" "/local-pull/A/dir"
wait all
quit
`), 'the key variant differs only by the connect-program line');
});

// ------------------------------------------------------------------- the helpers
// The two cases below moved from the integration suite's "lftp quoting"
// group, which used to slice these functions out of server.js: they live in
// a requirable module now.

test('a host name keeps only what a hostname can contain', () => {
  assert.equal(lftp.sanitizeLftpHost('sftp.example.com'), 'sftp.example.com');
  assert.equal(lftp.sanitizeLftpHost('192.0.2.10'), '192.0.2.10');
  assert.equal(lftp.sanitizeLftpHost('[2001:db8::1]'), '[2001:db8::1]');
  // ';' separates lftp commands and '!' is its shell escape; quotes, spaces,
  // slashes, "$(" and line breaks have no business in a host name either.
  assert.equal(lftp.sanitizeLftpHost('evil; !touch /tmp/x'), 'eviltouchtmpx');
  assert.equal(lftp.sanitizeLftpHost('a"b\nc$(d)'), 'abcd');
});

test('an argument keeps every character, escaped, except line breaks', () => {
  assert.equal(lftp.escapeLftpArg('plain/path'), 'plain/path');
  assert.equal(lftp.escapeLftpArg('a"b\\c'), 'a\\"b\\\\c');
  assert.equal(lftp.escapeLftpArg('line1\nline2\r'), 'line1line2');
  assert.equal(lftp.escapeLftpArg(undefined), '');
  assert.equal(lftp.escapeLftpArg(null), '');
});

test('isThrottleActive reads the window, the days and the wrap-around from the clock it is given', () => {
  const weekdays = { throttleEnabled: true, throttleScheduleDays: [1, 2, 3, 4, 5], throttleScheduleStart: '09:00', throttleScheduleEnd: '17:00' };
  // 2026-11-25 is a Wednesday, 2026-11-28 a Saturday; times are local like
  // the app's own reads of getHours()/getMinutes().
  assert.equal(lftp.isThrottleActive(weekdays, new Date(2026, 10, 25, 12, 0)), true);
  assert.equal(lftp.isThrottleActive(weekdays, new Date(2026, 10, 25, 8, 0)), false);
  assert.equal(lftp.isThrottleActive(weekdays, new Date(2026, 10, 25, 18, 0)), false);
  assert.equal(lftp.isThrottleActive(weekdays, new Date(2026, 10, 28, 12, 0)), false, 'Saturday is not scheduled');
  assert.equal(lftp.isThrottleActive({ ...weekdays, throttleEnabled: false }, new Date(2026, 10, 25, 12, 0)), false);
  assert.equal(lftp.isThrottleActive({ ...weekdays, throttleScheduleDays: [] }, new Date(2026, 10, 28, 12, 0)), true, 'no days set means every day');
  // A window that crosses midnight is active on both sides of it.
  const overnight = { throttleEnabled: true, throttleScheduleDays: [], throttleScheduleStart: '22:00', throttleScheduleEnd: '06:00' };
  assert.equal(lftp.isThrottleActive(overnight, new Date(2026, 10, 25, 23, 0)), true);
  assert.equal(lftp.isThrottleActive(overnight, new Date(2026, 10, 26, 3, 0)), true);
  assert.equal(lftp.isThrottleActive(overnight, new Date(2026, 10, 25, 12, 0)), false);
});

test('throttleLimitBytes keeps a stored 0 and falls back when nothing parses', () => {
  assert.equal(lftp.throttleLimitBytes('0', 1024), 0);
  assert.equal(lftp.throttleLimitBytes('8', 1024), 8 * 1024);
  assert.equal(lftp.throttleLimitBytes(undefined, 1024), 1024 * 1024);
  assert.equal(lftp.throttleLimitBytes('not a number', 512), 512 * 1024);
  assert.equal(lftp.throttleLimitBytes('', 512), 512 * 1024);
});

// ------------------------------------------------------------------ FTPS

// An FTPS connection (explicit TLS on port 21): the same scripts, logged in
// with the TLS settings and an ftp:// open instead of ssh and sftp://.
const FTPS_OPEN = 'set ftp:ssl-allow yes\nset ftp:ssl-force yes\nset ftp:ssl-protect-data yes\nset ftp:ssl-protect-list yes\n' +
  'set ssl:verify-certificate yes\nopen -p "21" -u "tester,testing-password" ftp://"ftp.example.com"\n';
const ftpsOpts = (base) => ({ ...base, protocol: 'ftps', host: 'ftp.example.com', port: 21, key: null });

test('every script of an FTPS connection logs in with explicit TLS and runs no ssh', () => {
  const scripts = {
    syncPush: lftp.syncScript(ftpsOpts(syncOpts('push', DEFAULT_PROFILE, false))),
    syncPull: lftp.syncScript(ftpsOpts(syncOpts('pull', DEFAULT_PROFILE, false))),
    preCheck: lftp.preCheckScript(ftpsOpts({ ...CONNECTION, sshBin: sshBinFor('r1'), remoteDir: '/in' })),
    verify: lftp.remoteListingVerifyScript(ftpsOpts({ ...CONNECTION, sshBin: sshBinFor('r1'), remoteDir: '/in' }), ['/in']),
    cleanup: lftp.cleanupScript(ftpsOpts({ ...CONNECTION, sshBin: sshBinFor('r1'), remoteDir: '/in' })),
    probe: lftp.reconcileProbeScript(ftpsOpts({ ...CONNECTION, sshBin: sshBinFor('r1'), remoteDir: '/in' })),
    move: lftp.reconcileMoveScript(ftpsOpts({ ...CONNECTION, sshBin: sshBinFor('r1'), remoteDir: '/in', names: ['a'] })),
    explorer: lftp.explorerScript(ftpsOpts(explorerOpts('pull', {
      item: { isDirectory: false, remotePath: '/in/a.bin', localPath: '/local-pull/a.bin' }
    })))
  };
  for (const [name, script] of Object.entries(scripts)) {
    assert.ok(script.startsWith(FTPS_OPEN), `${name} starts with the FTPS login:\n${script}`);
    assert.doesNotMatch(script, /sftp:connect-program|sftp:\/\/|ssh -a -x/, `${name} runs no ssh`);
  }
});

test('an FTPS connection can turn certificate verification off, and never offers the key placeholder', () => {
  const script = lftp.preCheckScript({ ...CONNECTION, protocol: 'ftps', verifyCertificate: false, port: 21, pass: '', key: null, remoteDir: '/in' });
  assert.match(script, /^set ssl:verify-certificate no$/m);
  assert.match(script, /^open -p "21" -u "tester," ftp:\/\/"sftp"$/m);
});

test('connectLines keeps an SFTP login byte for byte, and protocol helpers default to SFTP', () => {
  const ssh = 'set sftp:connect-program "ssh -a -x"\n';
  assert.equal(lftp.connectLines({ host: 'h;!x', port: 22, login: 'u"' }, 'p', ssh),
    `${ssh}open -p "22" -u "u\\",p" sftp://"hx"\n`);
  assert.equal(lftp.connectLines({ protocol: 'sftp', host: 'h', port: 22, login: 'u' }, 'p', ssh),
    `${ssh}open -p "22" -u "u,p" sftp://"h"\n`);
  assert.match(lftp.connectLines({ protocol: 'ftps', host: 'h;rm', port: 21, login: 'u' }, 'p', ssh), /ftp:\/\/"hrm"\n$/);
  assert.equal(lftp.connectionProtocol(undefined), 'sftp');
  assert.equal(lftp.connectionProtocol('FTPS'), 'sftp');
  assert.equal(lftp.connectionProtocol('ftps'), 'ftps');
  assert.equal(lftp.defaultPortFor('ftps'), 21);
  assert.equal(lftp.defaultPortFor('sftp'), 22);
});

// ---------------------------------------------------------------- copy mode

test('syncScript: a copying pull mirrors the remote folder where it is and removes nothing', () => {
  const opts = syncOpts('pull', DEFAULT_PROFILE, false);
  for (const transferMode of ['copy', undefined]) {
    const script = lftp.syncScript({ ...opts, transferMode });
    assert.doesNotMatch(script, /--Move/);
    assert.doesNotMatch(script, /_lftp/);
    assert.doesNotMatch(script, /^mv /m);
    assert.match(script, /^mirror -c -v "\/downloads\/A" "\/local-pull\/A"$/m);
  }
});

test('syncScript: a copying push keeps its local source files', () => {
  const opts = syncOpts('push', DEFAULT_PROFILE, false);
  for (const transferMode of ['copy', undefined]) {
    const script = lftp.syncScript({ ...opts, transferMode });
    assert.doesNotMatch(script, /--Remove-source-files/);
    assert.match(script, /^mirror -R -c -v "/m);
  }
});
