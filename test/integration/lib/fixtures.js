'use strict';
// Fixtures that more than one case file needs.
const path = require('path');

const SNAPSHOTS = path.join(__dirname, '..', 'snapshots');

// A throttle that is active all week, so a sync takes long enough to be
// observed (or interrupted) while it runs.
const SLOW = {
  throttleEnabled: true,
  throttleDownloadLimit: 8,   // KB/s
  throttleUploadLimit: 8,
  throttleScheduleStart: '00:00',
  throttleScheduleEnd: '23:59',
  throttleScheduleDays: [0, 1, 2, 3, 4, 5, 6]
};

// A schedule node-cron accepts but the UI's minute picker cannot express:
// every N seconds. Used only to make scheduler tests fast.
const EVERY_SECONDS = (n) => `*/${n} * * * * *`;

// The remote side of a pull job: one file big enough to take a few seconds
// under SLOW, one in a subdirectory, and a dotfile.
async function seedPullRemote(h) {
  await h.sftp.remove('/downloads/A', '/downloads/A_lftp', '/downloads/inbox');
  await h.sftp.write('/downloads/A/one.bin', h.blob('one', 40000));
  await h.sftp.write('/downloads/A/sub/two.txt', h.blob('two', 2048));
  await h.sftp.write('/downloads/A/.hidden', 'hidden file\n');
}

// "hash path" lines from the sftp/app helpers, keyed by path relative to `root`.
function hashTable(lines, root) {
  const out = {};
  for (const line of lines) {
    const m = /^([0-9a-f]{64})\s+(.*)$/.exec(line);
    if (m) out[m[2].slice(root.length)] = m[1];
  }
  return out;
}

// The seed's hashes as they must appear under /downloads/A (or its _lftp twin).
function seedHashes(h, dir) {
  return [
    `${h.sha256('hidden file\n')}  ${dir}/.hidden`,
    `${h.sha256(h.blob('one', 40000))}  ${dir}/one.bin`,
    `${h.sha256(h.blob('two', 2048))}  ${dir}/sub/two.txt`
  ];
}

// Starts a throttled pull of the default pull job and resolves once the
// remote folder has been renamed to <dir>_lftp, i.e. the transfer is under
// way. Returns the lastCompleted timestamp from before, for app.waitSync().
async function startSlowPull(h, app, jobId = 'p1-pull', dir = '/downloads/A') {
  const before = (await app.jobStatus(jobId) || {}).lastCompleted;
  const started = await app.request('POST', `/api/sync/start/${encodeURIComponent(jobId)}`);
  if (!started.json || !started.json.success) throw new Error(`pull of ${jobId} refused: ${started.text}`);
  await h.until(() => h.sftp.exists(`${dir}_lftp`), { label: `${dir}_lftp to appear` });
  return before && before.timestamp;
}

module.exports = { SNAPSHOTS, SLOW, EVERY_SECONDS, seedPullRemote, hashTable, seedHashes, startSlowPull };
