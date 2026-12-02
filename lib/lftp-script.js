'use strict';
const { REMOTE_LISTING_MARKERS } = require('./remote-listing');
// Builders for every lftp script the app hands to a transfer process: the
// two sync scripts, the pull pre-check, the remote pull-dir cleanup and the
// File Explorer's one-item transfers. Pure functions: everything a script
// embeds arrives as a parameter - the profile fields, the SSH module state
// (key path, known-hosts path, the tagged binary names) and the tuning
// constants below. Nothing here reads the config, the environment or the
// clock; isThrottleActive takes its "now" from the caller.
//
// The sync variants are pinned byte for byte by test/integration/snapshots/,
// which the integration suite compares with what the app logs at log level 3;
// the unit tests compare this module's output with the same files directly.
// The pre-check, cleanup and explorer scripts are never logged by the app, so
// their baselines live in test/unit/lftp-script.test.js, taken from the
// inlined script text this module replaced.

// Throughput tuning for every lftp script that moves file data.
//
// ssh: OpenSSH's client prefers chacha20-poly1305, which is several times
// slower per core than AES-GCM on any CPU with AES-NI - and each pget segment
// is its own ssh process doing its own encryption. This only reorders
// OpenSSH's default cipher list (same six ciphers), so any server that
// connected before still negotiates. Compression is off by default but a
// user ~/.ssh/config could turn it on; it only costs CPU on media files.
const LFTP_SSH_TRANSFER_OPTS = '-o Compression=no -c aes128-gcm@openssh.com,aes256-gcm@openssh.com,chacha20-poly1305@openssh.com,aes128-ctr,aes192-ctr,aes256-ctr';
// sftp: lftp's defaults (16 requests of 32 KiB in flight) cap each connection
// at 512 KiB per round trip - about 5 MiB/s at 100 ms - so a long-distance
// link can't be filled. 64 requests in flight lets OpenSSH's own 2 MiB channel
// window become the limit instead. Reads go up to 64 KiB, which servers clip
// to what they support. Writes stay at lftp's 32 KiB default: the SFTP spec
// only guarantees ~34000-byte packets, and a server that silently drops a
// larger write leaves the upload stuck at "Waiting for response" forever.
const LFTP_SFTP_TRANSFER_SETTINGS = `set sftp:max-packets-in-flight 64
set sftp:size-read 64k`;

// The close handler of a pull looks for this in the cleanup's output to tell
// "the temp _lftp directory was there" from "nothing to clean up".
const CLEANUP_DIR_PRESENT_MARKER = '__LSM_CLEANUP_DIR_PRESENT__';

// Escape function to prevent command injections in LFTP scripts
function escapeLftpArg(val) {
  if (val === undefined || val === null) return '';
  const str = String(val);
  const noNewlines = str.replace(/[\r\n]/g, '');
  return noNewlines.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

// Sanitizes a hostname/IP for safe use in an lftp script. Unlike escapeLftpArg,
// this value is embedded UNQUOTED in "sftp://"${host}"" (lftp's `open` command
// doesn't accept a quoted host), so escaping alone isn't enough — lftp treats
// ';' as a command separator and '!' as a shell-escape, so a crafted host value
// could otherwise inject additional lftp commands (including running arbitrary
// shell commands). A hostname/IPv4/IPv6 literal never legitimately needs anything
// outside this character set, so we strip everything else instead of trying to
// escape it.
function sanitizeLftpHost(val) {
  if (val === undefined || val === null) return '';
  return String(val).replace(/[^A-Za-z0-9.\-:_\[\]]/g, '');
}

// The two protocols a connection can speak. 'sftp' is the default, and what
// every connection saved before FTPS existed means. 'ftps' is plain FTP
// upgraded to TLS with AUTH TLS on the control port: "explicit" FTPS, port 21
// by default. Implicit FTPS (port 990, TLS from the first byte) is not offered.
const PROTOCOL_SFTP = 'sftp';
const PROTOCOL_FTPS = 'ftps';

function isFtps(protocol) {
  return protocol === PROTOCOL_FTPS;
}

// A connection's stored protocol, normalized: anything but 'ftps' is SFTP.
function connectionProtocol(value) {
  return isFtps(value) ? PROTOCOL_FTPS : PROTOCOL_SFTP;
}

function defaultPortFor(protocol) {
  return isFtps(protocol) ? 21 : 22;
}

// The TLS settings of an FTPS login. ssl-force refuses to fall back to plain
// FTP when the server does not offer AUTH TLS, so a password is never sent in
// the clear; protect-data and protect-list encrypt the data channel of
// transfers and listings too. The certificate is verified unless the
// connection turned that off (a self-signed certificate on a seedbox or NAS).
function ftpsSettings(verifyCertificate) {
  return 'set ftp:ssl-allow yes\n' +
    'set ftp:ssl-force yes\n' +
    'set ftp:ssl-protect-data yes\n' +
    'set ftp:ssl-protect-list yes\n' +
    `set ssl:verify-certificate ${verifyCertificate === false ? 'no' : 'yes'}\n`;
}

// The lines that log in, up to and including `open`, ending in a newline. An
// SFTP login is `sshLine` (the sftp:connect-program setting the caller built)
// and an sftp:// open, byte for byte what every script had before; an FTPS
// login runs no ssh at all - the TLS settings and an ftp:// open. `pass`
// arrives already escaped.
function connectLines(opts, pass, sshLine) {
  const target = `-p "${opts.port}" -u "${escapeLftpArg(opts.login)},${pass}"`;
  const host = sanitizeLftpHost(opts.host);
  if (isFtps(opts.protocol)) {
    return `${ftpsSettings(opts.verifyCertificate)}open ${target} ftp://"${host}"\n`;
  }
  return `${sshLine}open ${target} sftp://"${host}"\n`;
}

// One KB/s figure from the profile into the bytes/s lftp is configured with.
// A stored 0 means "no limit" (lftp treats 0 that way) and is kept as 0; a
// missing or unparseable value falls back to the default the field documents.
function throttleLimitBytes(value, fallbackKb) {
  const parsed = parseInt(value, 10);
  if (parsed === 0) return 0;
  return (parsed || fallbackKb) * 1024;
}

// True when the throttle window covers `now`. `schedule` only needs the four
// throttle fields of a profile; `now` is a parameter so this stays pure and
// testable. Days are getDay() numbers (0 = Sunday).
function isThrottleActive(schedule, now) {
  if (!schedule.throttleEnabled) return false;

  const currentDay = now.getDay();

  const enabledDays = (schedule.throttleScheduleDays || []).map(d => parseInt(d, 10));
  if (enabledDays.length > 0 && !enabledDays.includes(currentDay)) {
    return false;
  }

  const startParts = (schedule.throttleScheduleStart || '09:00').split(':');
  const endParts = (schedule.throttleScheduleEnd || '17:00').split(':');

  const startHour = parseInt(startParts[0], 10);
  const startMin = parseInt(startParts[1], 10);
  const endHour = parseInt(endParts[0], 10);
  const endMin = parseInt(endParts[1], 10);

  const startMinutes = startHour * 60 + startMin;
  const endMinutes = endHour * 60 + endMin;

  const currentMinutes = now.getHours() * 60 + now.getMinutes();

  if (startMinutes <= endMinutes) {
    return currentMinutes >= startMinutes && currentMinutes <= endMinutes;
  } else {
    return currentMinutes >= startMinutes || currentMinutes <= endMinutes;
  }
}

// The --delete/--dry-run/... options and the -X/-I filters the profile adds to
// a mirror command. Shared by the sync scripts and the explorer transfers,
// which must keep applying the same profile-level behavior settings.
function mirrorFlagOptions(flags) {
  let out = '';
  if (flags.syncDelete) out += ' --delete';
  if (flags.syncDryRun) out += ' --dry-run';
  if (flags.syncIgnoreTime) out += ' --ignore-time';
  if (flags.syncOnlyMissing) out += ' --only-missing';
  if (flags.excludePatterns) {
    const excludes = flags.excludePatterns.split(',').map(p => escapeLftpArg(p).trim()).filter(Boolean);
    excludes.forEach(pat => {
      out += ` -X "${pat}"`;
    });
  }
  if (flags.includePatterns) {
    const includes = flags.includePatterns.split(',').map(p => escapeLftpArg(p).trim()).filter(Boolean);
    includes.forEach(pat => {
      out += ` -I "${pat}"`;
    });
  }
  return out;
}

// The password lftp is offered: the profile's password escaped for a
// double-quoted lftp argument, or "dummy" for a key login (lftp needs -u to
// have something, and 'dummy' is never a real password).
function loginPassword(pass, hasKey) {
  return pass ? escapeLftpArg(pass) : (hasKey ? 'dummy' : '');
}

// The options that pin a connection's host key (4.1). Every login, key or
// password, reads the connection's own known_hosts and refuses a key that is
// not in it: `accept-new` trusted whoever answered first, and a password login
// ran lftp's default ssh with ssh's own defaults, which kept the accepted key
// in /root/.ssh/known_hosts - gone with the container, so a changed key was
// accepted again after every restart (finding A27). With `yes` ssh never asks
// the host-key question, so `sftp:auto-confirm` has nothing left to answer.
function hostKeyOptions(knownHosts) {
  return ` -o StrictHostKeyChecking=yes -o UserKnownHostsFile=${knownHosts}`;
}

// The connection options every sync script sets, both directions the same
// since 1.4 unified them (finding A32): the pull used to set none of them, so
// its retries were unbounded until the wall-clock watchdog stopped it, while
// the push gave up after three; and the pull's key login passed no keepalive
// options to ssh while the push's did.
const SYNC_NET_SETTINGS = 'set net:timeout 30\nset net:max-retries 3\nset net:reconnect-interval-base 10\nset net:reconnect-interval-max 10\n';
const SYNC_KEY_SSH_OPTIONS = ' -o ConnectTimeout=30 -o ServerAliveInterval=15 -o ServerAliveCountMax=3';

// The script for a full push or pull sync. `direction` ('push' or 'pull')
// carries what genuinely differs between the two: the base mirror flags, the
// trailing slash on a push's source, and which side the run claims with
// mkdir/mv before mirroring. The connection options are one set for both
// directions (the constants above).
//
//   direction:      'push' or 'pull'
//   sshBin:         the tagged ssh binary every login runs (see below)
//   key:            null, or { keyPath } for a key login
//   knownHosts:     the connection's known_hosts; every login reads it (4.1)
//   sshTransferOpts / sftpSettings: the tuning constants above
//   host, port, login, pass: the profile's connection fields
//   tuning:         { minchunk, nsegment, nfile } as integers
//   throttle:       { active, downBytes, upBytes }
//   flags:          the profile's syncDelete/syncDryRun/syncIgnoreTime/
//                   syncOnlyMissing/excludePatterns/includePatterns
//   source, target: the folders to transfer between, unescaped
//   transferMode:   'move' removes each file from the source once it has
//                   transferred (a pull's --Move with its _lftp claim, a
//                   push's --Remove-source-files); anything else copies and
//                   leaves the source as it was. Copy is the default.
function syncScript(opts) {
  const push = opts.direction === 'push';
  const hasKey = !!opts.key;
  const pass = loginPassword(opts.pass, hasKey);

  // The tagged ssh is the connect program for every login, key or password
  // (finding A10): lftp runs its default program as `ssh -a -x` and appends
  // `-s -l <login> -p <port> <host> sftp` to whatever is configured, so the
  // command line is identical apart from the binary - and the binary's name
  // is what makes a password login's ssh children visible to the run guard.
  // The key's own options follow only when there is a key.
  const keyOpts = (opts.key ? ` ${opts.sshTransferOpts}` : '') +
    hostKeyOptions(opts.knownHosts) +
    (opts.key ? `${SYNC_KEY_SSH_OPTIONS} -i ${opts.key.keyPath}` : '');
  let out = connectLines(opts, pass, `set sftp:connect-program "${opts.sshBin} -a -x${keyOpts}"\n`);

  out += `set cmd:interactive yes
set cmd:show-status yes
set cmd:status-interval 1s
set ftp:list-options -a
set sftp:auto-confirm yes
set pget:min-chunk-size ${opts.tuning.minchunk}M
${opts.sftpSettings}
set pget:default-n ${opts.tuning.nsegment}
set mirror:use-pget-n ${opts.tuning.nsegment}
set mirror:parallel-transfer-count ${opts.tuning.nfile}
set mirror:parallel-directories yes
set xfer:use-temp-file yes
set xfer:temp-file-name *.lftp
${SYNC_NET_SETTINGS}`;

  if (opts.throttle.active) {
    out += `set net:limit-total-rate ${opts.throttle.downBytes}:${opts.throttle.upBytes}\n`;
    out += `set net:limit-rate ${opts.throttle.downBytes}:${opts.throttle.upBytes}\n`;
  }

  const source = push && !opts.source.endsWith('/') ? `${opts.source}/` : opts.source;
  const src = escapeLftpArg(source);
  const dst = escapeLftpArg(opts.target);
  const move = opts.transferMode === 'move';
  const pushRemoval = move && opts.removeSourceFiles !== false ? ' --Remove-source-files' : '';
  const mirrorFlags = (push ? `-R -c -v${pushRemoval}` : `-c -v${move ? ' --Move' : ''}`) + mirrorFlagOptions(opts.flags);

  if (push && !opts.flags.syncDryRun) {
    // A normal push creates its remote target before mirroring. A dry run
    // leaves the target alone and lets mirror --dry-run preview the upload.
    out += `
mkdir -f "${dst}"
mirror ${mirrorFlags} "${src}" "${dst}"
wait all
quit
`;
  } else if (move && !opts.flags.syncDryRun) {
    // A moving pull claims the remote source by renaming it to <dir>_lftp, re-creates
    // the folder for the cleanup to move leftovers back into, and mirrors from
    // the renamed copy. A dry run must not touch the remote: it mirrors the
    // folder where it is (the mkdir/mv dance is what stranded every dotfile in
    // _lftp, findings A3 and A5).
    out += `
mkdir -f "${src}"
mv "${src}" "${src}_lftp"
mkdir -f "${src}"
mirror ${mirrorFlags} "${src}_lftp" "${dst}"
wait all
quit
`;
  } else {
    // A copying pull (the default) and every dry run mirror the folder where
    // it is and leave the remote as it was.
    out += `
mirror ${mirrorFlags} "${src}" "${dst}"
wait all
quit
`;
  }

  return out;
}

function escapeRemoteListingPath(value) {
  if (/[\r\n]/.test(String(value))) throw new Error('Remote listing paths cannot contain line breaks.');
  return escapeLftpArg(value).replace(/\$/g, '\\$');
}

// The first read discovers a bounded set of parent directories. A second
// uncached read verifies the path set and obtains long metadata for every
// parent, so symlinks cannot be mistaken for regular files. The runner must
// complete both scripts and compare their results before any destructive sync.
// The connect program is the tagged ssh for every login, like the sync script
// (finding A10); the key's own options follow only when there is a key.
function preCheckScript(opts) {
  const hasKey = !!opts.key;
  const pass = loginPassword(opts.pass, hasKey);

  const keyOpts = hostKeyOptions(opts.knownHosts) +
    (opts.key ? ` -o ConnectTimeout=10 -o ServerAliveInterval=10 -o ServerAliveCountMax=2 -i ${opts.key.keyPath}` : '');
  let cmd = connectLines(opts, pass, `set sftp:connect-program "${opts.sshBin} -a -x${keyOpts}"\n`);
  cmd += `set sftp:auto-confirm yes\n`;
  cmd += `set net:timeout 10\n`;
  cmd += `set net:max-retries 2\n`;
  cmd += `set net:reconnect-interval-base 5\n`;
  cmd += `set net:reconnect-interval-max 5\n`;
  cmd += `set ftp:list-options -a\n`;
  cmd += `set cache:enable no\n`;
  cmd += `echo ${REMOTE_LISTING_MARKERS.firstStart}\n`;
  cmd += `find "${escapeRemoteListingPath(opts.remoteDir)}" || echo ${REMOTE_LISTING_MARKERS.firstFailed}\n`;
  cmd += `echo ${REMOTE_LISTING_MARKERS.firstEnd}\n`;
  cmd += `quit\n`;
  return cmd;
}

function remoteListingVerifyScript(opts, directories) {
  const hasKey = !!opts.key;
  const pass = loginPassword(opts.pass, hasKey);

  const keyOpts = hostKeyOptions(opts.knownHosts) +
    (opts.key ? ` -o ConnectTimeout=10 -o ServerAliveInterval=10 -o ServerAliveCountMax=2 -i ${opts.key.keyPath}` : '');
  let cmd = connectLines(opts, pass, `set sftp:connect-program "${opts.sshBin} -a -x${keyOpts}"\n`);
  cmd += `set sftp:auto-confirm yes\n`;
  cmd += `set net:timeout 10\n`;
  cmd += `set net:max-retries 2\n`;
  cmd += `set net:reconnect-interval-base 5\n`;
  cmd += `set net:reconnect-interval-max 5\n`;
  cmd += `set ftp:list-options -a\n`;
  cmd += `set cache:enable no\n`;
  cmd += `echo ${REMOTE_LISTING_MARKERS.secondStart}\n`;
  cmd += `find "${escapeRemoteListingPath(opts.remoteDir)}" || echo ${REMOTE_LISTING_MARKERS.secondFailed}\n`;
  cmd += `echo ${REMOTE_LISTING_MARKERS.secondEnd}\n`;
  directories.forEach((directory, index) => {
    cmd += `echo ${REMOTE_LISTING_MARKERS.metadataStart(index)}\n`;
    cmd += `cls -l -a "${escapeRemoteListingPath(directory)}" || echo ${REMOTE_LISTING_MARKERS.metadataFailed(index)}\n`;
    cmd += `echo ${REMOTE_LISTING_MARKERS.metadataEnd(index)}\n`;
  });
  cmd += `quit\n`;
  return cmd;
}

// The after-run script that returns whatever the pull's mirror left in
// <dir>_lftp to <dir> and removes the temp directory. `echo` prints the
// marker so the runner can tell "the directory was there" from a cleanup
// that had nothing to do; `cls -d ... || exit 0` keeps a healthy run with no
// temp directory from logging an error. lftp's `*` never matches dot
// entries, so a second `.[!.]*` pattern returns those too (finding A3): it
// matches dot files and dot directories but never `.` or `..`, and lftp
// leaves the exit code at 0 when a pattern matches nothing. The connect
// program is the tagged ssh for every login, like the sync script (A10).
function cleanupScript(opts) {
  const hasKey = !!opts.key;
  const pass = loginPassword(opts.pass, hasKey);
  const remoteDir = String(opts.remoteDir || '').replace(/\/+$/, '') || '/';
  const dir = escapeLftpArg(remoteDir);

  const keyOpts = hostKeyOptions(opts.knownHosts) +
    (opts.key ? ` -o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -i ${opts.key.keyPath}` : '');
  let cmd = connectLines(opts, pass, `set sftp:connect-program "${opts.sshBin} -a -x${keyOpts}"\n`);
  cmd += `set sftp:auto-confirm yes\n`;
  cmd += `set cache:enable no\n`;
  cmd += `set net:timeout 15\n`;
  cmd += `set net:max-retries 2\n`;
  cmd += `set net:reconnect-interval-base 5\n`;
  cmd += `set net:reconnect-interval-max 5\n`;
  cmd += `cls -d "${dir}_lftp" || exit 0\n`;
  cmd += `echo ${CLEANUP_DIR_PRESENT_MARKER}\n`;
  cmd += `mmv "${dir}_lftp/*" "${dir}/"\n`;
  cmd += `mmv "${dir}_lftp/.[!.]*" "${dir}/"\n`;
  cmd += `rmdir "${dir}_lftp"\n`;
  cmd += `quit\n`;
  return cmd;
}

// The startup reconciliation of a move-mode pull job's remote folder (2.4,
// findings A4 and A36): if a previous run died between renaming <dir> to
// <dir>_lftp and the after-run cleanup, the stranded files have to go back
// before the job may run again - the next pull's mv onto an existing _lftp
// is the misfire of finding A2.
//
// The probe is read-only: two listings separated by markers, plus `cls -d`
// guarded by `|| echo`, so a missing <dir>_lftp is told apart from an empty
// one without creating anything. `cls -1 -B` prints one basename per line
// (a directory still carries a trailing slash, which the parser strips).
// The move script is only built when _lftp is there, and moves back one
// top-level entry at a time - never mmv, which would overwrite a same-name
// file that arrived in <dir> meanwhile; a collision is left in _lftp and
// reported by the caller instead.
const RECONCILE_SOURCE_LISTED = '__LSM_RECON_SOURCE_LISTED__';
const RECONCILE_TEMP_MISSING = '__LSM_RECON_TEMP_MISSING__';
const RECONCILE_TEMP_LISTED = '__LSM_RECON_TEMP_LISTED__';

function reconcileProbeScript(opts) {
  const hasKey = !!opts.key;
  const pass = loginPassword(opts.pass, hasKey);
  const dir = escapeLftpArg(opts.remoteDir);

  const keyOpts = hostKeyOptions(opts.knownHosts) +
    (opts.key ? ` -o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -i ${opts.key.keyPath}` : '');
  let cmd = connectLines(opts, pass, `set sftp:connect-program "${opts.sshBin} -a -x${keyOpts}"\n`);
  cmd += `set sftp:auto-confirm yes\n`;
  cmd += `set cache:enable no\n`;
  cmd += `set net:timeout 15\n`;
  cmd += `set net:max-retries 2\n`;
  cmd += `set net:reconnect-interval-base 5\n`;
  cmd += `set net:reconnect-interval-max 5\n`;
  cmd += `cls -1 -B "${dir}"\n`;
  cmd += `echo ${RECONCILE_SOURCE_LISTED}\n`;
  cmd += `cls -d -B "${dir}_lftp" || echo ${RECONCILE_TEMP_MISSING}\n`;
  cmd += `cls -1 -B "${dir}_lftp"\n`;
  cmd += `echo ${RECONCILE_TEMP_LISTED}\n`;
  cmd += `quit\n`;
  return cmd;
}

// `names` are the top-level entries of <dir>_lftp that go back (a directory
// moves with its subtree). `removeTempDir` rmdir's _lftp once nothing is left
// in it - only set when no collision is being left behind.
function reconcileMoveScript(opts) {
  const hasKey = !!opts.key;
  const pass = loginPassword(opts.pass, hasKey);
  const dir = escapeLftpArg(opts.remoteDir);

  const keyOpts = hostKeyOptions(opts.knownHosts) +
    (opts.key ? ` -o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -i ${opts.key.keyPath}` : '');
  let cmd = connectLines(opts, pass, `set sftp:connect-program "${opts.sshBin} -a -x${keyOpts}"\n`);
  cmd += `set sftp:auto-confirm yes\n`;
  cmd += `set cache:enable no\n`;
  cmd += `set net:timeout 15\n`;
  cmd += `set net:max-retries 2\n`;
  cmd += `set net:reconnect-interval-base 5\n`;
  cmd += `set net:reconnect-interval-max 5\n`;
  for (const name of opts.names || []) {
    cmd += `mv "${dir}_lftp/${escapeLftpArg(name)}" "${dir}/${escapeLftpArg(name)}"\n`;
  }
  if (opts.removeTempDir) cmd += `rmdir "${dir}_lftp"\n`;
  cmd += `quit\n`;
  return cmd;
}

// The script for a File Explorer one-item transfer. Unlike a full sync this
// never deletes the source (no --Remove-source-files, no --Move); put/pget
// have no lftp-native --dry-run equivalent, so the runner skips a single-file
// dry run entirely and only directories reach `mirror --dry-run` here.
//
//   item: { isDirectory, localPath, remotePath, remoteRoot, remoteDest }
//     push: localPath is the local source, remoteRoot the profile's remote
//           pull folder (created first) and remoteDest the joined destination;
//           remotePath is unused.
//     pull: remotePath is the remote source, localPath the local destination
//           (already created by the runner); remoteRoot/remoteDest are unused.
function explorerScript(opts) {
  const hasKey = !!opts.key;
  const pass = loginPassword(opts.pass, hasKey);
  const item = opts.item;

  const explorerKeyOpts = (opts.key ? ` ${opts.sshTransferOpts}` : '') +
    hostKeyOptions(opts.knownHosts) +
    ' -o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=3' +
    (opts.key ? ` -i ${opts.key.keyPath}` : '');
  let cmd = connectLines(opts, pass, `set sftp:connect-program "ssh -a -x${explorerKeyOpts}"\n`);
  cmd += `set sftp:auto-confirm yes\n`;
  // Without these lftp emits no per-file progress for the transfer-output
  // parser to read.
  cmd += `set cmd:interactive yes\n`;
  cmd += `set cmd:show-status yes\n`;
  cmd += `set cmd:status-interval 1s\n`;
  cmd += `set net:timeout 15\n`;
  cmd += `set net:max-retries 2\n`;
  cmd += `set net:reconnect-interval-base 5\n`;
  cmd += `set net:reconnect-interval-max 5\n`;
  cmd += `set pget:min-chunk-size ${opts.tuning.minchunk}M\n`;
  cmd += `${opts.sftpSettings}\n`;

  if (opts.throttle.active) {
    cmd += `set net:limit-total-rate ${opts.throttle.downBytes}:${opts.throttle.upBytes}\n`;
    cmd += `set net:limit-rate ${opts.throttle.downBytes}:${opts.throttle.upBytes}\n`;
  }

  if (opts.direction === 'push' && !opts.flags.syncDryRun) {
    // A dry-run folder preview must not create the profile's remote root.
    cmd += `mkdir -f "${escapeLftpArg(item.remoteRoot)}"\n`;
  }

  if (item.isDirectory) {
    cmd += `set mirror:use-pget-n ${opts.tuning.nsegment}\n`;
    cmd += `set mirror:parallel-transfer-count ${opts.tuning.nfile}\n`;
    cmd += `set mirror:parallel-directories yes\n`;

    const mirrorFlags = (opts.direction === 'push' ? '-R -c -v' : '-c -v') + mirrorFlagOptions(opts.flags);
    if (opts.direction === 'push') {
      cmd += `mirror ${mirrorFlags} "${escapeLftpArg(item.localPath)}/" "${escapeLftpArg(item.remoteDest)}"\n`;
    } else {
      cmd += `mirror ${mirrorFlags} "${escapeLftpArg(item.remotePath)}/" "${escapeLftpArg(item.localPath)}"\n`;
    }
  } else if (opts.direction === 'push') {
    cmd += `put -c "${escapeLftpArg(item.localPath)}" -o "${escapeLftpArg(item.remoteDest)}"\n`;
  } else {
    cmd += `set pget:default-n ${opts.tuning.nsegment}\n`;
    cmd += `pget -n ${opts.tuning.nsegment} -c "${escapeLftpArg(item.remotePath)}" -o "${escapeLftpArg(item.localPath)}"\n`;
  }
  // `quit` while any transfer job is still alive makes lftp fork into the
  // background and the parent exit 0, which the close handler cannot tell
  // apart from a clean finish. `wait all` blocks until every job has really
  // finished, so `quit` runs with none left.
  cmd += `wait all\n`;
  cmd += `quit\n`;
  return cmd;
}

module.exports = {
  LFTP_SSH_TRANSFER_OPTS,
  PROTOCOL_SFTP,
  PROTOCOL_FTPS,
  isFtps,
  connectionProtocol,
  defaultPortFor,
  ftpsSettings,
  connectLines,
  LFTP_SFTP_TRANSFER_SETTINGS,
  CLEANUP_DIR_PRESENT_MARKER,
  RECONCILE_SOURCE_LISTED,
  RECONCILE_TEMP_MISSING,
  RECONCILE_TEMP_LISTED,
  escapeLftpArg,
  sanitizeLftpHost,
  hostKeyOptions,
  throttleLimitBytes,
  isThrottleActive,
  syncScript,
  preCheckScript,
  remoteListingVerifyScript,
  cleanupScript,
  reconcileProbeScript,
  reconcileMoveScript,
  explorerScript
};
