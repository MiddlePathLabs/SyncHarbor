'use strict';
// The File Explorer's remote helpers and one-item transfers, and the
// per-file progress machinery (the transfer maps, their parser and the
// 1-second broadcast) that the Explorer transfers and the sync runner
// share: both feed lftp's output into updateActiveTransfer() through
// attachTransferOutput().
//
// server.js creates the instance, handing in runsOf() (the run records of
// one direction, read by broadcastTransfers and the transfer tick), the
// log/broadcast pair from lib/logs.js, and the connection pieces that stay
// in the entry: sshFor() (the connection's own key and known_hosts, 4.1),
// scriptInputs(), logThrottleIfActive(), sendLftpScriptToPty() and
// LFTP_PTY_ARGS.
//
// The explorer is pointed at a job (2.11): every remote helper and both
// one-item transfers take the job's run config (lib/migrate.js's
// jobRunConfig - the connection's fields with the job's own direction,
// folders and behaviour), so a listing or a transfer runs against the
// connection the job belongs to and lands in the job's folders.

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const {
  escapeLftpArg, explorerScript, hostKeyOptions,
  isFtps, connectionProtocol, defaultPortFor, connectLines
} = require('./lftp-script');
const { trimTrailing, formatBytes, maskSecrets, filterLogText } = require('./logs');
const { readSecret } = require('./secrets');
const { getDescendantPids, signalTree } = require('./proc');
const { fixOwnershipAndPermissions, checkOwnershipCapability } = require('./ownership');
const { localFolderOf } = require('./runs');

// The remote folder of the job a run config was built from: the side the
// direction says is remote (the mirror of runs.js's localFolderOf).
function remoteFolderOf(config) {
  if (!config) return null;
  const p = config.direction === 'pull' ? config.source : config.target;
  return typeof p === 'string' && p.trim() !== '' ? p : null;
}

function createExplorer(deps) {
  const {
    runsOf, logLine, broadcast,
    sshFor,
    scriptInputs, logThrottleIfActive, sendLftpScriptToPty, LFTP_PTY_ARGS,
    detachedToBackground
  } = deps;

  // The password lftp is offered for one Explorer command, escaped, or the
  // placeholder a key login uses (4.2): a `file:<path>` password is read here,
  // at use time, and the value read is also what the log lines mask.
  function loginPasswordValue(config) {
    const secret = readSecret(config.pass).value;
    if (secret) return escapeLftpArg(secret);
    // An FTPS login is password-only, so no key placeholder stands in.
    return !isFtps(config.protocol) && sshFor(config).hasKey ? 'dummy' : '';
  }

  // The ssh side of every Explorer command (4.1): the connection's own key when
  // it has one, and its own known_hosts either way, with the host key pinned so
  // ssh refuses a key that is not the one confirmed for this connection - an
  // unconfirmed one included.
  function explorerConnectProgram(config) {
    const connectionSsh = sshFor(config);
    const keyOpts = `${hostKeyOptions(connectionSsh.knownHosts)} -o ConnectTimeout=10 -o ServerAliveInterval=10 -o ServerAliveCountMax=2` +
      (connectionSsh.hasKey ? ` -i ${connectionSsh.keyPath}` : '');
    return `set sftp:connect-program "ssh -a -x${keyOpts}"\n`;
  }

  // The login lines of every Explorer command, up to and including `open`:
  // the ssh side above and an sftp:// open for SFTP, or the TLS settings and
  // an ftp:// open for FTPS (lib/lftp-script.js's connectLines).
  function explorerConnect(config, port, pass) {
    const protocol = connectionProtocol(config.protocol);
    const sshLine = isFtps(protocol) ? '' : explorerConnectProgram(config);
    return connectLines({
      protocol,
      verifyCertificate: config.ftpsVerifyCertificate !== false,
      host: config.host, port, login: config.login
    }, pass, sshLine);
  }

  function parseProgressLine(line) {
    const cleanLine = line.replace(/[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><]/g, '').trim();
    if (!cleanLine) return null;

    let index = null;
    let remaining = cleanLine;
    const indexMatch = remaining.match(/^\[(\d+)\]\s*/);
    if (indexMatch) {
      index = indexMatch[1];
      remaining = remaining.substring(indexMatch[0].length).trim();
    }

    // 1. Try Quote Pattern (Format A)
    const patternQuote = /^[`'\\]+(.+?)[`']+(?:\s+at\s+|,?\s+got\s+)([\d\w.]+)(?:(?:\/|\s+of\s+)([\d\w.]+))?\s+\((\d+)%\)(?:\s+([\d\w./]+))?(?:\s+eta:(\w+))?/i;
    let match = remaining.match(patternQuote);
    if (match) {
      let transferred = match[2];
      let total = match[3];
      if (/^\d+$/.test(transferred)) transferred = formatBytes(parseInt(transferred, 10));
      if (/^\d+$/.test(total)) total = formatBytes(parseInt(total, 10));
      return {
        index,
        filename: match[1],
        transferred: transferred,
        total: total || 'Unknown',
        percent: parseInt(match[4], 10),
        speed: match[5] || 'Unknown',
        eta: match[6] || 'Unknown'
      };
    }

    // 2. Try Progress Bar with Filename Pattern (Format C)
    const patternProgressWithFilename = /^([^:\s]+?):\s+(\d+)%\s+\|[^|]*\|\s+([\d\w.]+)?\s+([\d\w./]+)?\s+([\d\w.:]+)?/i;
    match = remaining.match(patternProgressWithFilename);
    if (match) {
      return {
        index,
        filename: match[1],
        transferred: match[3] || 'Unknown',
        total: 'Unknown',
        percent: parseInt(match[2], 10),
        speed: match[4] || 'Unknown',
        eta: match[5] || 'Unknown'
      };
    }

    // 3. Try Progress Bar without Filename Pattern (Format D)
    const patternProgressNoFilename = /^(\d+)%\s+\|[^|]*\|\s+([\d\w.]+)?\s+([\d\w./]+)?\s+([\d\w.:]+)?/i;
    match = remaining.match(patternProgressNoFilename);
    if (match) {
      return {
        index,
        filename: null,
        transferred: match[2] || 'Unknown',
        total: 'Unknown',
        percent: parseInt(match[1], 10),
        speed: match[3] || 'Unknown',
        eta: match[4] || 'Unknown'
      };
    }

    // 4. Try Stats Only Pattern (Format B)
    const patternStatsOnly = /^([\d\w.]+)(?:\/([\d\w.]+))?\s+\((\d+)%\)(?:\s+([\d\w./]+))?(?:\s+eta:(\w+))?/i;
    match = remaining.match(patternStatsOnly);
    if (match) {
      return {
        index,
        filename: null,
        transferred: match[1],
        total: match[2] || 'Unknown',
        percent: parseInt(match[3], 10),
        speed: match[4] || 'Unknown',
        eta: match[5] || 'Unknown'
      };
    }

    return null;
  }

  let pushTransfers = {};
  let pullTransfers = {};
  let pushIndexToFilename = {};
  let pullIndexToFilename = {};

  function updateActiveTransfer(workflow, progress) {
    const transfers = workflow === 'push' ? pushTransfers : pullTransfers;
    const indexToFilename = workflow === 'push' ? pushIndexToFilename : pullIndexToFilename;

    let resolvedFilename = progress.filename;

    // 1. Store index mapping if both are present
    if (progress.index && progress.filename) {
      indexToFilename[progress.index] = progress.filename;
    }

    // 2. Resolve filename from index mapping if name is missing but index is present
    if (!resolvedFilename && progress.index) {
      resolvedFilename = indexToFilename[progress.index];
    }

    // 3. Fallback to index or Unknown if we cannot resolve it
    if (!resolvedFilename) {
      if (progress.index) {
        resolvedFilename = progress.index;
      } else {
        resolvedFilename = 'Unknown';
      }
    }

    // Generate a unique key using filename and total size
    const uniqueKey = resolvedFilename + '_' + (progress.total || 'Unknown');

    transfers[uniqueKey] = {
      ...progress,
      filename: resolvedFilename,
      lastUpdate: Date.now()
    };
  }

  function broadcastTransfers(workflow) {
    const transfers = workflow === 'push' ? pushTransfers : pullTransfers;
    // Same reason the sync path skips pruning while paused: a paused transfer
    // stops emitting progress, and without this its entries would age out of the
    // list after 20s and the UI would look like nothing is in flight. Any run
    // of the direction being paused holds its entries the way the one record
    // did before jobs could share a direction.
    const explorerPaused = isExplorerPaused(workflow);
    const syncPaused = runsOf(workflow).some(state => state.status === 'paused');
    if (!syncPaused && !explorerPaused) {
      const now = Date.now();
      for (const [key, val] of Object.entries(transfers)) {
        if (now - val.lastUpdate > 20000) {
          delete transfers[key];
        }
      }
    }
    broadcast({
      type: 'active_transfers',
      workflow,
      transfers: Object.values(transfers),
      // Lets the client show transfer controls only for Explorer jobs - the
      // sync's own Pause/Abort buttons already cover sync-driven transfers.
      explorerActive: explorerJobsFor(workflow).length > 0,
      explorerPaused
    });
  }

  // File Explorer per-item transfers run outside the push/pull sync state
  // machine (no isSyncing, no activeProcess), but they still need their progress
  // broadcast and protected from the cleanup branch below — which otherwise wipes
  // the transfer list a second after it's populated. Counted rather than boolean
  // so concurrent/batch Explorer transfers don't clear each other's entries.
  let explorerActive = { push: 0, pull: 0 };

  // Live Explorer transfer processes, so they can be paused/resumed/aborted the
  // same way a sync can. One map keyed by job ID, each entry naming its
  // direction, because a batch push and a single pull can be in flight at once,
  // and nothing stops a second browser tab starting another.
  const explorerJobs = new Map();
  let explorerJobSeq = 0;

  // The live jobs of one direction.
  function explorerJobsFor(workflow) {
    return [...explorerJobs.values()].filter(job => job.direction === workflow);
  }

  // A workflow counts as paused only when every job in it is paused - a half-
  // paused set would otherwise report a state neither button could act on.
  function isExplorerPaused(workflow) {
    const jobs = explorerJobsFor(workflow);
    if (jobs.length === 0) return false;
    return jobs.every(job => job.paused);
  }

  // Timestamp of the last abort. A batch is a client-side loop issuing one
  // request per item, so killing the in-flight process alone would just let the
  // next item start - the queued requests have to be refused too. Stored as a
  // time rather than a boolean so it self-expires: the client stops its own loop
  // on abort, and this only needs to outlive the requests already in flight,
  // not block transfers the user starts afterwards.
  const EXPLORER_ABORT_GRACE_MS = 10000;
  let explorerAbortRequested = { push: 0, pull: 0 };

  function explorerAbortActive(workflow) {
    return Date.now() - explorerAbortRequested[workflow] < EXPLORER_ABORT_GRACE_MS;
  }

  // The 1-second transfer broadcast, started by the entry as
  // setInterval(explorer.transferTick, 1000).
  function transferTick() {
    if (runsOf('push').some(state => state.isSyncing) || explorerActive.push > 0) {
      broadcastTransfers('push');
    } else if (Object.keys(pushTransfers).length > 0) {
      pushTransfers = {};
      pushIndexToFilename = {};
      broadcastTransfers('push');
    }

    if (runsOf('pull').some(state => state.isSyncing) || explorerActive.pull > 0) {
      broadcastTransfers('pull');
    } else if (Object.keys(pullTransfers).length > 0) {
      pullTransfers = {};
      pullIndexToFilename = {};
      broadcastTransfers('pull');
    }
  }

  // Wires a spawned lftp process's output into the same logging and live
  // per-file progress pipeline the full syncs use. Extracted so File Explorer
  // transfers get identical treatment instead of a parallel implementation.
  // `config` is the job the transfer belongs to: its lines go to that job's
  // log (4.3) and its direction decides which transfer list is updated.
  //
  // Note this only produces progress at all when the process was spawned under
  // the `script` pty wrapper: lftp suppresses its status/progress output
  // entirely when it doesn't believe it's attached to a terminal, so a plain
  // spawn('lftp') yields nothing to parse no matter how it's read.
  function attachTransferOutput(proc, config, secrets) {
    const workflow = config.direction;
    let remainder = '';
    let collected = '';
    const onData = (data) => {
      const text = data.toString();
      const masked = maskSecrets(text, secrets);
      // `script` funnels the child's stderr into stdout, so a caller that only
      // listened on stderr for error detail would get nothing. Keep a bounded
      // copy of everything here and let the caller pull from it instead.
      collected = (collected + masked).slice(-8000);
      logLine(config, masked, filterLogText(masked, 1) || '');

      const lines = (remainder + text).split(/[\r\n]+/);
      remainder = lines.pop();
      for (const line of lines) {
        const progress = parseProgressLine(line);
        if (progress) {
          updateActiveTransfer(workflow, progress);
        }
      }
    };
    if (proc.stdout) {
      proc.stdout.on('error', (err) => console.error(`${workflow} explorer stdout error:`, err));
      proc.stdout.on('data', onData);
    }
    if (proc.stderr) {
      proc.stderr.on('error', (err) => console.error(`${workflow} explorer stderr error:`, err));
      proc.stderr.on('data', onData);
    }
    // Picks the most useful-looking line for an error message: lftp reports the
    // actual cause ("Login failed", "No such file") on an ordinary output line,
    // not necessarily the last one, which is often a bare prompt.
    return {
      lastError() {
        const lines = collected.split(/[\r\n]+/).map(l => l.trim()).filter(Boolean);
        const meaningful = lines.filter(l => /fatal error|login failed|access failed|no such file|permission denied|not connected|error/i.test(l));
        return (meaningful.length ? meaningful[meaningful.length - 1] : '').slice(0, 300);
      },
      // True when lftp forked away to finish the transfer without us - see
      // LFTP_DETACH_MARKER. The exit code is 0 either way, so this is the only
      // signal that the run's real outcome is unknown.
      detached() {
        return detachedToBackground(collected);
      }
    };
  }

  // Confirms resolvedPath is actually inside baseDir. A plain resolvedPath.startsWith(baseDir)
  // check is insufficient: baseDir="/local-push" would incorrectly match a sibling directory
  // like "/local-push-evil" since it shares the same string prefix with no separator between them.
  function isPathWithinBase(resolvedPath, baseDir) {
    return resolvedPath === baseDir || resolvedPath.startsWith(baseDir + path.sep);
  }

  // Best-effort epoch (ms) for a remote directory listing's raw mtime display
  // string, used only for client-side chronological sorting. `ls -l`-style
  // output is ambiguous by design: recent files show a time with no year;
  // files older than ~6 months show a year with no time. Disambiguated the same
  // way most `ls -l` parsers do — assume the current year, then roll back one
  // year if that would place the date in the future.
  function parseRemoteMtimeEpoch(mtimeStr) {
    if (!mtimeStr) return null;

    const isoMatch = mtimeStr.match(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})$/);
    if (isoMatch) {
      const d = new Date(`${isoMatch[1]}T${isoMatch[2]}:00Z`);
      return isNaN(d.getTime()) ? null : d.getTime();
    }

    const months = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
    const classicMatch = mtimeStr.match(/^([A-Za-z]{3})\s+(\d{1,2})\s+(\d{2}:\d{2}|\d{4})$/)
      || mtimeStr.match(/^(\d{1,2})\s+([A-Za-z]{3})\s+(\d{2}:\d{2}|\d{4})$/);
    if (!classicMatch) return null;

    let monthTok, dayTok, rest;
    if (months[classicMatch[1].toLowerCase()] !== undefined) {
      [, monthTok, dayTok, rest] = classicMatch;
    } else {
      [, dayTok, monthTok, rest] = classicMatch;
    }
    const month = months[monthTok.toLowerCase()];
    const day = parseInt(dayTok, 10);
    if (month === undefined || !day) return null;

    if (/^\d{4}$/.test(rest)) {
      const d = new Date(Date.UTC(parseInt(rest, 10), month, day));
      return isNaN(d.getTime()) ? null : d.getTime();
    }

    const [hh, mm] = rest.split(':').map(Number);
    const now = new Date();
    let d = new Date(Date.UTC(now.getUTCFullYear(), month, day, hh, mm));
    if (d.getTime() > now.getTime() + 24 * 60 * 60 * 1000) {
      d = new Date(Date.UTC(now.getUTCFullYear() - 1, month, day, hh, mm));
    }
    return isNaN(d.getTime()) ? null : d.getTime();
  }

  // File Explorer Listing & Deletion Helpers. Each takes the job's run
  // config; the connection it reads is the one the job belongs to.
  function getRemoteListing(config, remotePath, callback) {
    const port = parseInt(config.port, 10) || defaultPortFor(config.protocol);
    const pass = loginPasswordValue(config);
    let pathWithSlash = remotePath;
    if (!pathWithSlash.endsWith('/')) {
      pathWithSlash += '/';
    }
    const escapedPath = escapeLftpArg(pathWithSlash);

    const lftpProcess = spawn('lftp');
    let resolved = false;
    const timeoutId = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        lftpProcess.kill('SIGKILL');
        callback(new Error('Remote listing request timed out after 30s'));
      }
    }, 30000);

    lftpProcess.on('error', (err) => {
      clearTimeout(timeoutId);
      if (!resolved) {
        resolved = true;
        callback(err);
      }
    });

    let cmd = explorerConnect(config, port, pass);
    cmd += `set sftp:auto-confirm yes\n`;
    cmd += `set cache:enable no\n`;
    cmd += `set net:timeout 10\n`;
    cmd += `set net:max-retries 2\n`;
    cmd += `set net:reconnect-interval-base 5\n`;
    cmd += `set net:reconnect-interval-max 5\n`;
    cmd += `cls -l "${escapedPath}"\n`;
    cmd += `quit\n`;

    let stdout = '';
    let stderr = '';

    lftpProcess.stdout.on('data', (data) => {
      stdout += data.toString();
    });
    lftpProcess.stderr.on('data', (data) => {
      stderr += data.toString();
    });

    lftpProcess.on('close', (code) => {
      clearTimeout(timeoutId);
      if (resolved) return;
      resolved = true;

      if (stderr.trim()) {
        // Masked like the error below it (finding A29, 4.2): lftp echoes the
        // commands it runs, and this line reaches the container log.
        console.log('[Explorer] lftp stderr output:', maskSecrets(stderr.trim(), [pass]));
      }

      if (code !== 0) {
        return callback(new Error(maskSecrets(stderr.trim(), [pass]) || `lftp exited with code ${code}`));
      }

      const lines = stdout.split(/[\r\n]+/);
      const files = [];
      const pattern = /^([-d-l][rwx-]{9})\s+.+?\s+(\d+)\s+(\d{4}-\d{2}-\d{2}|[A-Za-z]{3}\s+\d+|\d+\s+[A-Za-z]{3})\s+(\d{2}:\d{2}|\d{4})\s+(.+)$/;

      console.log(`[Explorer] Remote listing stdout lines count: ${lines.length}`);

      for (const line of lines) {
        const cleanLine = line.trim();
        if (!cleanLine) continue;

        let parsed = null;
        const match = cleanLine.match(pattern);
        if (match) {
          const isDirectory = match[1].startsWith('d');
          const size = parseInt(match[2], 10);
          const mtime = `${match[3]} ${match[4]}`;
          let name = match[5];

          parsed = { name, isDirectory, size, mtime };
        } else {
          const parts = cleanLine.split(/\s+/);
          if (parts.length >= 4) {
            const perms = parts[0];
            if (/^[-d-l][rwx-]{9}$/.test(perms)) {
              const isDirectory = perms.startsWith('d');
              const months = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];
              let dateIndex = -1;

              for (let i = 1; i < parts.length - 1; i++) {
                const part = parts[i].toLowerCase();
                if (/^\d{4}-\d{2}-\d{2}$/.test(part) || months.includes(part)) {
                  dateIndex = i;
                  break;
                }
              }

              if (dateIndex !== -1 && dateIndex + 2 < parts.length) {
                const datePart = parts[dateIndex];
                const dayPart = parts[dateIndex + 1];
                const timePart = parts[dateIndex + 2];

                const tokenIndex = cleanLine.indexOf(timePart);
                if (tokenIndex !== -1) {
                  let name = cleanLine.substring(tokenIndex + timePart.length).trim();

                  let size = 0;
                  for (let j = dateIndex - 1; j >= 1; j--) {
                    if (/^\d+$/.test(parts[j])) {
                      size = parseInt(parts[j], 10);
                      break;
                    }
                  }

                  parsed = {
                    name,
                    isDirectory,
                    size,
                    mtime: `${datePart} ${dayPart} ${timePart}`
                  };
                }
              }
            }
          }
        }

        if (parsed) {
          if (parsed.name === '.' || parsed.name === '..') continue;

          if (parsed.name.startsWith('./')) {
            parsed.name = parsed.name.substring(2);
          }

          const normPath = remotePath.endsWith('/') ? remotePath : remotePath + '/';
          if (parsed.name.startsWith(normPath)) {
            parsed.name = parsed.name.substring(normPath.length);
          } else {
            const relNorm = remotePath.replace(/^\/+/, '').endsWith('/')
              ? remotePath.replace(/^\/+/, '')
              : remotePath.replace(/^\/+/, '') + '/';
            if (parsed.name.startsWith(relNorm)) {
              parsed.name = parsed.name.substring(relNorm.length);
            }
          }

          if (parsed.name === '.' || parsed.name === '..') continue;
          if (parsed.isDirectory && parsed.name.endsWith('/')) {
            parsed.name = parsed.name.slice(0, -1);
          }
          parsed.mtimeEpoch = parseRemoteMtimeEpoch(parsed.mtime);
          files.push(parsed);
        } else {
          if (cleanLine.length > 5 && !cleanLine.startsWith('total')) {
            console.log(`[Explorer] Skip unparseable line: "${cleanLine}"`);
          }
        }
      }

      if (lines.length > 0 && files.length === 0) {
        console.log('[Explorer] WARNING: Parse failed to extract any files. Raw listing output:', stdout);
      }

      files.sort((a, b) => {
        if (a.isDirectory && !b.isDirectory) return -1;
        if (!a.isDirectory && b.isDirectory) return 1;
        return a.name.localeCompare(b.name);
      });

      callback(null, files);
    });

    if (lftpProcess.stdin) {
      lftpProcess.stdin.on('error', (err) => {
        console.error('getRemoteListing stdin error:', err);
      });
      try {
        lftpProcess.stdin.write(cmd);
        lftpProcess.stdin.end();
      } catch (e) {
        console.error('Error writing to getRemoteListing stdin:', e);
      }
    }
  }

  function deleteRemoteFile(config, remotePath, callback) {
    const port = parseInt(config.port, 10) || defaultPortFor(config.protocol);
    const pass = loginPasswordValue(config);
    const escapedPath = escapeLftpArg(remotePath);

    const lftpProcess = spawn('lftp');
    let resolved = false;
    const timeoutId = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        lftpProcess.kill('SIGKILL');
        callback(new Error('Remote delete request timed out after 30s'));
      }
    }, 30000);

    lftpProcess.on('error', (err) => {
      clearTimeout(timeoutId);
      if (!resolved) {
        resolved = true;
        callback(err);
      }
    });

    let cmd = explorerConnect(config, port, pass);
    cmd += `set sftp:auto-confirm yes\n`;
    cmd += `set net:timeout 10\n`;
    cmd += `set net:max-retries 2\n`;
    cmd += `set net:reconnect-interval-base 5\n`;
    cmd += `set net:reconnect-interval-max 5\n`;
    cmd += `rm -r "${escapedPath}"\n`;
    cmd += `quit\n`;

    let stderr = '';
    lftpProcess.stderr.on('data', (data) => {
      stderr += data.toString();
    });

    lftpProcess.on('close', (code) => {
      clearTimeout(timeoutId);
      if (resolved) return;
      resolved = true;

      if (code !== 0) {
        return callback(new Error(maskSecrets(stderr.trim(), [pass]) || `lftp exited with code ${code}`));
      }
      callback(null);
    });

    if (lftpProcess.stdin) {
      lftpProcess.stdin.on('error', (err) => {
        console.error('deleteRemoteFile stdin error:', err);
      });
      try {
        lftpProcess.stdin.write(cmd);
        lftpProcess.stdin.end();
      } catch (e) {
        console.error('Error writing to deleteRemoteFile stdin:', e);
      }
    }
  }

  // Renames/moves a remote file or folder via lftp's native `mv` command
  // (already used elsewhere in this codebase for the pull-sync workflow, see
  // runSync's pull path and cleanupRemotePullDir), over the same
  // spawn/stdin/timeout pattern as deleteRemoteFile/createRemoteDir.
  function renameRemoteFile(config, oldPath, newPath, callback) {
    const port = parseInt(config.port, 10) || defaultPortFor(config.protocol);
    const pass = loginPasswordValue(config);
    const escapedOldPath = escapeLftpArg(oldPath);
    const escapedNewPath = escapeLftpArg(newPath);

    const lftpProcess = spawn('lftp');
    let resolved = false;
    const timeoutId = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        lftpProcess.kill('SIGKILL');
        callback(new Error('Remote rename request timed out after 30s'));
      }
    }, 30000);

    lftpProcess.on('error', (err) => {
      clearTimeout(timeoutId);
      if (!resolved) {
        resolved = true;
        callback(err);
      }
    });

    let cmd = explorerConnect(config, port, pass);
    cmd += `set sftp:auto-confirm yes\n`;
    cmd += `set net:timeout 10\n`;
    cmd += `set net:max-retries 2\n`;
    cmd += `set net:reconnect-interval-base 5\n`;
    cmd += `set net:reconnect-interval-max 5\n`;
    cmd += `mv "${escapedOldPath}" "${escapedNewPath}"\n`;
    cmd += `quit\n`;

    let stderr = '';
    lftpProcess.stderr.on('data', (data) => {
      stderr += data.toString();
    });

    lftpProcess.on('close', (code) => {
      clearTimeout(timeoutId);
      if (resolved) return;
      resolved = true;

      if (code !== 0) {
        return callback(new Error(maskSecrets(stderr.trim(), [pass]) || `lftp exited with code ${code}`));
      }
      callback(null);
    });

    if (lftpProcess.stdin) {
      lftpProcess.stdin.on('error', (err) => {
        console.error('renameRemoteFile stdin error:', err);
      });
      try {
        lftpProcess.stdin.write(cmd);
        lftpProcess.stdin.end();
      } catch (e) {
        console.error('Error writing to renameRemoteFile stdin:', e);
      }
    }
  }

  function createRemoteDir(config, remotePath, callback) {
    const port = parseInt(config.port, 10) || defaultPortFor(config.protocol);
    const pass = loginPasswordValue(config);
    const escapedPath = escapeLftpArg(remotePath);

    const lftpProcess = spawn('lftp');
    let resolved = false;
    const timeoutId = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        lftpProcess.kill('SIGKILL');
        callback(new Error('Remote mkdir request timed out after 30s'));
      }
    }, 30000);

    lftpProcess.on('error', (err) => {
      clearTimeout(timeoutId);
      if (!resolved) {
        resolved = true;
        callback(err);
      }
    });

    let cmd = explorerConnect(config, port, pass);
    cmd += `set sftp:auto-confirm yes\n`;
    cmd += `set net:timeout 10\n`;
    cmd += `set net:max-retries 2\n`;
    cmd += `set net:reconnect-interval-base 5\n`;
    cmd += `set net:reconnect-interval-max 5\n`;
    cmd += `mkdir -f "${escapedPath}"\n`;
    cmd += `quit\n`;

    let stderr = '';
    lftpProcess.stderr.on('data', (data) => {
      stderr += data.toString();
    });

    lftpProcess.on('close', (code) => {
      clearTimeout(timeoutId);
      if (resolved) return;
      resolved = true;

      if (code !== 0) {
        return callback(new Error(maskSecrets(stderr.trim(), [pass]) || `lftp exited with code ${code}`));
      }
      callback(null);
    });

    if (lftpProcess.stdin) {
      lftpProcess.stdin.on('error', (err) => {
        console.error('createRemoteDir stdin error:', err);
      });
      try {
        lftpProcess.stdin.write(cmd);
        lftpProcess.stdin.end();
      } catch (e) {
        console.error('Error writing to createRemoteDir stdin:', e);
      }
    }
  }

  // Pushes a single local file or folder (picked from the File Explorer) to
  // the top level of the job's remote folder, without running a full sync.
  // Unlike the sync's mirror, this never deletes the local source — it's a
  // deliberate one-off copy, not the configured "push moves files" sync
  // behavior. `deleteTarget` is the one behaviour a one-off transfer asks
  // about instead of inheriting (A22): with it on, a directory transfer
  // removes remote files that are not in the local source, which is exactly
  // what the job's own delete flag must not do unasked here.
  function pushSingleItem(config, localAbsPath, itemName, isDirectory, deleteTarget, callback) {
    const dryRun = !!config.dryRun;

    // A batch is a client-side loop of one request per item, so an abort has
    // to be refused here as well - killing the running process alone would
    // just let the next item in the batch start.
    if (explorerAbortActive('push')) {
      return callback(new Error('Push cancelled by user'));
    }

    // put has no lftp-native --dry-run equivalent (unlike mirror) - there's
    // nothing meaningful to preview for a single file, so skip the transfer
    // entirely rather than connecting just to no-op.
    if (dryRun && !isDirectory) {
      // Early return: predates both the explorerActive counter and finish()
      // itself, so it must use the raw callback.
      return callback(null, { dryRun: true });
    }

    const pass = loginPasswordValue(config);
    const remotePull = remoteFolderOf(config) || '/remote-pull';
    const remoteDest = `${trimTrailing(remotePull, '/')}/${itemName}`;

    // Spawned through `script` (not a bare lftp) purely so lftp believes it
    // has a terminal and emits the per-file progress output that
    // attachTransferOutput() parses - see the note on that helper.
    const lftpProcess = spawn('script', LFTP_PTY_ARGS, { detached: true });
    explorerActive.push++;
    const jobId = `job_${++explorerJobSeq}`;
    explorerJobs.set(jobId, { direction: 'push', proc: lftpProcess, paused: false, itemName });
    let settled = false;
    const finish = (err, result) => {
      if (settled) return;
      settled = true;
      explorerActive.push = Math.max(0, explorerActive.push - 1);
      explorerJobs.delete(jobId);
      callback(err, result);
    };
    let resolved = false;
    const timeoutId = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        try { signalTree(getDescendantPids(lftpProcess.pid), 'SIGKILL'); } catch (e) { lftpProcess.kill('SIGKILL'); }
        finish(new Error('Push request timed out after 5 minutes'));
      }
    }, 5 * 60 * 1000);
    const transferOutput = attachTransferOutput(lftpProcess, config, [pass]);

    lftpProcess.on('error', (err) => {
      clearTimeout(timeoutId);
      if (!resolved) {
        resolved = true;
        finish(err);
      }
    });

    const inputs = scriptInputs(null, deleteTarget ? { ...config, delete: true } : { ...config, delete: false });
    // The mirror flags explorerScript() applies are the job's own behaviour,
    // with delete taken from the request rather than the job (A22), and
    // deliberately without --Remove-source-files: a one-off Explorer push
    // shouldn't silently delete the user's local copy.
    const cmd = explorerScript({
      ...inputs,
      direction: 'push',
      item: { isDirectory, localPath: localAbsPath, remoteRoot: remotePull, remoteDest }
    });
    logThrottleIfActive(config, config, inputs.throttle);

    let stderr = '';
    lftpProcess.stderr.on('data', (data) => { stderr += data.toString(); });

    lftpProcess.on('close', (code) => {
      clearTimeout(timeoutId);
      if (resolved) return;
      resolved = true;

      const job = explorerJobs.get(jobId);
      if (job && job.aborted) {
        return finish(null, { aborted: true });
      }

      if (code !== 0) {
        return finish(new Error(maskSecrets(stderr.trim(), [pass]) || transferOutput.lastError() || `lftp exited with code ${code}`));
      }

      // Exit code 0 is not proof of completion if lftp forked away mid-transfer.
      if (transferOutput.detached()) {
        return finish(new Error('lftp moved the transfer to the background, so it could not be confirmed as complete. The file may still be transferring on the server.'));
      }
      finish(null, dryRun ? { dryRun: true } : undefined);
    });

    if (lftpProcess.stdin) {
      lftpProcess.stdin.on('error', (err) => {
        console.error('pushSingleItem stdin error:', err);
      });
      try {
        sendLftpScriptToPty(lftpProcess, cmd);
      } catch (e) {
        console.error('Error writing to pushSingleItem stdin:', e);
      }
    }
  }

  // Pulls a single remote file or folder (picked from the File Explorer) down
  // to the top level of the job's local folder, without running a full sync.
  // `deleteTarget` is the one behaviour a one-off transfer asks about instead
  // of inheriting (A22): with it on, a directory transfer removes local files
  // that are not on the remote.
  function pullSingleItem(config, remoteAbsPath, itemName, isDirectory, deleteTarget, callback) {
    const dryRun = !!config.dryRun;

    // A batch is a client-side loop of one request per item, so an abort has
    // to be refused here as well - killing the running process alone would
    // just let the next item in the batch start.
    if (explorerAbortActive('pull')) {
      return callback(new Error('Pull cancelled by user'));
    }

    // pget has no lftp-native --dry-run equivalent (unlike mirror) - there's
    // nothing meaningful to preview for a single file, so skip the transfer
    // entirely rather than connecting just to no-op.
    if (dryRun && !isDirectory) {
      // Early return: predates both the explorerActive counter and finish()
      // itself, so it must use the raw callback.
      return callback(null, { dryRun: true });
    }

    const pass = loginPasswordValue(config);
    const localPull = localFolderOf(config) || '/local-pull';
    const localDest = path.join(localPull, itemName);

    if (!isPathWithinBase(path.resolve(localDest), path.resolve(localPull))) {
      return callback(new Error('Invalid destination path'));
    }

    // A dry run mirrors for preview only and must not create the local root.
    // Otherwise, the destination may sit on an unavailable mount; the
    // asynchronous mkdir keeps this wait out of every other request path.
    if (dryRun) {
      startExplorerPull();
    } else {
      fs.mkdir(localPull, { recursive: true }, (e) => {
        if (e) {
          return callback(new Error('Failed to create local destination directory: ' + e.message));
        }
        startExplorerPull();
      });
    }

    // The transfer itself, once the destination directory is in place.
    function startExplorerPull() {
      // Spawned through `script` (not a bare lftp) purely so lftp believes it
      // has a terminal and emits the per-file progress output that
      // attachTransferOutput() parses - see the note on that helper.
      const lftpProcess = spawn('script', LFTP_PTY_ARGS, { detached: true });
      explorerActive.pull++;
      const jobId = `job_${++explorerJobSeq}`;
      explorerJobs.set(jobId, { direction: 'pull', proc: lftpProcess, paused: false, itemName });
      let settled = false;
      const finish = (err, result) => {
        if (settled) return;
        settled = true;
        explorerActive.pull = Math.max(0, explorerActive.pull - 1);
        explorerJobs.delete(jobId);
        callback(err, result);
      };
      let resolved = false;
      const timeoutId = setTimeout(() => {
        if (!resolved) {
          resolved = true;
          try { signalTree(getDescendantPids(lftpProcess.pid), 'SIGKILL'); } catch (e) { lftpProcess.kill('SIGKILL'); }
          finish(new Error('Pull request timed out after 5 minutes'));
        }
      }, 5 * 60 * 1000);
      const transferOutput = attachTransferOutput(lftpProcess, config, [pass]);

      lftpProcess.on('error', (err) => {
        clearTimeout(timeoutId);
        if (!resolved) {
          resolved = true;
          finish(err);
        }
      });

      // The mirror flags explorerScript() applies are the job's own behaviour,
      // with delete taken from the request rather than the job (A22), and
      // deliberately without --Move: a one-off Explorer pull shouldn't
      // silently delete the remote source.
      const inputs = scriptInputs(null, deleteTarget ? { ...config, delete: true } : { ...config, delete: false });
      const cmd = explorerScript({
        ...inputs,
        direction: 'pull',
        item: { isDirectory, localPath: localDest, remotePath: remoteAbsPath }
      });
      logThrottleIfActive(config, config, inputs.throttle);

      let stderr = '';
      lftpProcess.stderr.on('data', (data) => { stderr += data.toString(); });

      lftpProcess.on('close', (code) => {
        clearTimeout(timeoutId);
        if (resolved) return;
        resolved = true;

        const job = explorerJobs.get(jobId);
        if (job && job.aborted) {
          return finish(null, { aborted: true });
        }

        if (code !== 0) {
          return finish(new Error(maskSecrets(stderr.trim(), [pass]) || transferOutput.lastError() || `lftp exited with code ${code}`));
        }

        // Exit code 0 is not proof of completion if lftp forked away mid-transfer.
        if (transferOutput.detached()) {
          return finish(new Error('lftp moved the transfer to the background, so it could not be confirmed as complete. The file may still be transferring on the server.'));
        }

        // mirror --dry-run never wrote anything to localDest, so there's nothing
        // for fixOwnershipAndPermissions to act on - skip it rather than touching
        // permissions on a path that may not even exist (or pre-existed for an
        // unrelated reason).
        if (dryRun) {
          return finish(null, { dryRun: true });
        }
        if (config.fixOwnership !== true) return finish(null);

        const puid = process.env.PUID || '99';
        const pgid = process.env.PGID || '100';
        checkOwnershipCapability(localDest).then((capability) => {
          if (!capability.available) {
            return finish(null, { ownershipSkipped: capability.reason });
          }
          fixOwnershipAndPermissions(localDest, puid, pgid, () => finish(null));
        }).catch((err) => finish(null, { ownershipSkipped: err.message }));
      });

      if (lftpProcess.stdin) {
        lftpProcess.stdin.on('error', (err) => {
          console.error('pullSingleItem stdin error:', err);
        });
        try {
          sendLftpScriptToPty(lftpProcess, cmd);
        } catch (e) {
          console.error('Error writing to pullSingleItem stdin:', e);
        }
      }
    }
  }

  return {
    parseProgressLine, updateActiveTransfer, broadcastTransfers, transferTick,
    explorerJobsFor, isExplorerPaused, explorerAbortRequested,
    isPathWithinBase,
    getRemoteListing, deleteRemoteFile, renameRemoteFile, createRemoteDir,
    pushSingleItem, pullSingleItem,
    // The live transfer maps, for the WebSocket's init message. Getters,
    // because the tick reassigns them when a workflow's transfers clear.
    get pushTransfers() { return pushTransfers; },
    get pullTransfers() { return pullTransfers; }
  };
}

module.exports = { createExplorer };
