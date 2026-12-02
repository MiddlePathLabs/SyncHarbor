'use strict';
// Process-tree primitives: the /proc readers and the signals. Everything
// here works on plain pids and process tables, so the runner and the run
// guard (lib/runs.js) and the routes in server.js share one implementation
// of "find a process tree" and "signal a process tree".
//
// Only /proc/<pid>/stat is read, never a mount: unlike cmdline or environ it
// never waits on the target's memory lock, so it returns even for a process
// stuck in uninterruptible I/O (state D) - which is what lets the guard see
// a wedged sync at all.

const fs = require('fs');

// Returns [rootPid, ...allDescendantPids] by walking /proc directly (no
// dependency on `ps` being installed, or on its output format — Alpine's
// busybox `ps` doesn't support the GNU -eo syntax that GNU/procps does).
// This is necessary because `script` (the pty wrapper we spawn lftp inside)
// starts its child in a NEW session/process group rather than its own, so
// signaling just `activeProcess`'s pid/group misses lftp and its ssh workers
// entirely — the actual transfer would keep running right through a "pause".
function getDescendantPids(rootPid) {
  const childrenOf = {};
  let entries;
  try {
    entries = fs.readdirSync('/proc');
  } catch (e) {
    return [rootPid];
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    let stat;
    try {
      stat = fs.readFileSync(`/proc/${entry}/stat`, 'utf8');
    } catch (e) {
      continue; // process exited between readdir and read
    }
    // comm (2nd field) can contain spaces/parens, so split after the last ')'
    const closeParen = stat.lastIndexOf(')');
    const rest = stat.slice(closeParen + 2).split(' ');
    const ppid = parseInt(rest[1], 10);
    const pid = parseInt(entry, 10);
    if (!childrenOf[ppid]) childrenOf[ppid] = [];
    childrenOf[ppid].push(pid);
  }
  const result = [];
  const stack = [rootPid];
  while (stack.length) {
    const pid = stack.pop();
    result.push(pid);
    (childrenOf[pid] || []).forEach(c => stack.push(c));
  }
  return result;
}

function signalTree(pids, signal) {
  for (const pid of pids) {
    try {
      process.kill(pid, signal);
    } catch (e) {
      // Process already gone — fine.
    }
  }
}

function signalProcs(procs, signal) {
  signalTree(procs.map(p => p.pid), signal);
}

// Resumes a paused sync process tree. `script` (the pty wrapper) mirrors its
// child's stop/continue state for correct terminal job-control semantics, and
// was observed in testing to occasionally re-enter a stopped state right after
// being continued (a brief self-correction as it notices its child's state
// changing) — sending SIGCONT a second time shortly after reliably settles it
// so log/progress output resumes flowing rather than appearing to hang.
function resumeSyncProcessTree(rootPid) {
  const tree = getDescendantPids(rootPid);
  signalTree(tree, 'SIGCONT');
  setTimeout(() => signalTree(tree, 'SIGCONT'), 300);
}

// One pass over /proc/<pid>/stat. Only `stat` is read: unlike cmdline or
// environ it never waits on the target's memory lock, so it returns even for
// a process stuck in D state.
function readProcTable() {
  const table = new Map();
  let entries;
  try {
    entries = fs.readdirSync('/proc');
  } catch (e) {
    return table;
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    let stat;
    try {
      stat = fs.readFileSync(`/proc/${entry}/stat`, 'utf8');
    } catch (e) {
      continue;
    }
    const open = stat.indexOf('(');
    const close = stat.lastIndexOf(')');
    const fields = stat.slice(close + 2).split(' ');
    const pid = parseInt(entry, 10);
    table.set(pid, {
      pid,
      comm: stat.slice(open + 1, close),
      state: fields[0],
      ppid: parseInt(fields[1], 10),
      start: fields[19]
    });
  }
  return table;
}

// The mount points the container's namespaces hold, from /proc/mounts. A
// proc file, never the mounted filesystem, so reading it returns even while
// a mount is hung (A38) - which is what lets the wedge scope say which jobs
// stand on the same storage as a wedged run without touching any of them.
// Octal escapes (\040 and friends) are decoded; sorted longest-first so the
// covering lookup can take the first prefix that fits.
function readMountPoints() {
  let data;
  try {
    data = fs.readFileSync('/proc/mounts', 'utf8');
  } catch (e) {
    return [];
  }
  const points = [];
  for (const line of data.split('\n')) {
    const fields = line.split(' ');
    if (fields.length < 2 || !fields[1]) continue;
    points.push(fields[1].replace(/\\040/g, ' ').replace(/\\011/g, '\t').replace(/\\134/g, '\\'));
  }
  return points.sort((a, b) => b.length - a.length);
}

// The mount point a path sits on: the longest mount-point prefix, compared
// segment-wise, so /local-pullx is not under /local-pull. Every absolute
// path is on some mount, so this falls back to /. Pure when the caller
// supplies the list; the wrapper reads /proc/mounts.
function coveringMountPoint(p, mountPoints = readMountPoints()) {
  const path = typeof p === 'string' ? p : '';
  for (const point of mountPoints) {
    if (point === '/') continue;
    if (path === point || path.startsWith(`${point}/`)) return point;
  }
  return '/';
}

// Whole-container network counters, from /proc/net/dev. This is what the
// speed ticker reads while a sync runs (A30: the figure is the container's,
// not one job's).
function getNetworkBytes() {
  try {
    const data = fs.readFileSync('/proc/net/dev', 'utf8');
    const lines = data.split('\n');
    let rxBytes = 0;
    let txBytes = 0;
    for (let i = 2; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      const parts = line.split(':');
      if (parts.length < 2) continue;
      const iface = parts[0].trim();
      if (iface === 'lo') continue;
      const stats = parts[1].trim().split(/\s+/);
      if (stats.length >= 9) {
        rxBytes += parseInt(stats[0], 10) || 0;
        txBytes += parseInt(stats[8], 10) || 0;
      }
    }
    return { rxBytes, txBytes };
  } catch (err) {
    return { rxBytes: 0, txBytes: 0 };
  }
}

module.exports = { getDescendantPids, signalTree, signalProcs, resumeSyncProcessTree, readProcTable, getNetworkBytes, readMountPoints, coveringMountPoint };
