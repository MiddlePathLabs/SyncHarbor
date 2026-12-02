'use strict';

const REMOTE_LISTING_MARKERS = Object.freeze({
  firstStart: '__LSM_REMOTE_LISTING_FIRST_START__',
  firstFailed: '__LSM_REMOTE_LISTING_FIRST_FAILED__',
  firstEnd: '__LSM_REMOTE_LISTING_FIRST_END__',
  secondStart: '__LSM_REMOTE_LISTING_SECOND_START__',
  secondFailed: '__LSM_REMOTE_LISTING_SECOND_FAILED__',
  secondEnd: '__LSM_REMOTE_LISTING_SECOND_END__',
  metadataStart: (index) => `__LSM_REMOTE_LISTING_METADATA_${index}_START__`,
  metadataFailed: (index) => `__LSM_REMOTE_LISTING_METADATA_${index}_FAILED__`,
  metadataEnd: (index) => `__LSM_REMOTE_LISTING_METADATA_${index}_END__`
});

function listingSection(lines, startMarker, failedMarker, endMarker) {
  const start = lines.indexOf(startMarker);
  const end = start < 0 ? -1 : lines.indexOf(endMarker, start + 1);
  if (start < 0 || end < 0) return null;
  const section = lines.slice(start + 1, end).map((line) => line.trim()).filter(Boolean);
  const failed = section.includes(failedMarker);
  return { failed, lines: section.filter((line) => line !== failedMarker) };
}

function markedFindOutput(stdout, markers, metadataCount = 0) {
  const lines = String(stdout || '').split(/\r?\n/).map((line) => line.trim());
  const start = lines.indexOf(markers.start);
  const end = start < 0 ? -1 : lines.indexOf(markers.end, start + 1);
  if (start < 0 || end < 0) return null;

  const metadataStarts = new Map();
  const metadataEnds = new Map();
  for (let index = 0; index < metadataCount; index++) {
    metadataStarts.set(REMOTE_LISTING_MARKERS.metadataStart(index), index);
    metadataEnds.set(REMOTE_LISTING_MARKERS.metadataEnd(index), index);
  }

  const dataLines = [];
  let activeMetadata = -1;
  for (const line of lines) {
    if (metadataStarts.has(line)) {
      activeMetadata = metadataStarts.get(line);
      continue;
    }
    if (metadataEnds.has(line)) {
      if (activeMetadata !== metadataEnds.get(line)) return null;
      activeMetadata = -1;
      continue;
    }
    if (activeMetadata >= 0) continue;
    if (line === markers.start || line === markers.end || line === markers.failed || !line) continue;
    dataLines.push(line);
  }
  if (activeMetadata >= 0) return null;
  return { failed: lines.includes(markers.failed), lines: dataLines };
}

function isMissingRequestedPath(stderr, remoteDir) {
  const root = normalizePath(String(remoteDir || ''));
  const errorLines = String(stderr || '').split(/\r?\n/).map((line) => line.trim()).filter((line) =>
    /(?:access failed|error|failure|not connected|permission denied|no such file|failed|cannot)/i.test(line));
  const escapedRoot = root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const exactMissing = new RegExp(`No such file(?: or directory)?\\s*\\(${escapedRoot}\\)\\s*$`, 'i');
  return errorLines.length > 0 && errorLines.every((line) => exactMissing.test(line));
}

function hasListingErrors(stderr) {
  return String(stderr || '').split(/\r?\n/).some((line) =>
    /(?:access failed|\berror\b|\bfailure\b|not connected|permission denied|no such file|failed|cannot|timed out|connection refused|broken pipe)/i.test(line));
}

function normalizePath(value) {
  const noTrailingSlash = value.replace(/\/+$/, '');
  return noTrailingSlash || '/';
}

function isWithinRoot(pathValue, root) {
  return pathValue === root || root === '/' || pathValue.startsWith(`${root}/`);
}

function parseRemoteListingProbe({ stdout, stderr, code, direction, remoteDir }) {
  const root = normalizePath(String(remoteDir || ''));
  const section = markedFindOutput(stdout, {
    start: REMOTE_LISTING_MARKERS.firstStart,
    failed: REMOTE_LISTING_MARKERS.firstFailed,
    end: REMOTE_LISTING_MARKERS.firstEnd
  });
  if (!section) return { state: 'failed', error: 'The remote listing did not complete.' };
  if (code !== 0) {
    return { state: 'failed', error: String(stderr || '').trim() || `The lftp listing exited with code ${code}.` };
  }
  if (section.failed) {
    if (direction === 'push' && section.lines.length === 0 && isMissingRequestedPath(stderr, root)) {
      return { state: 'missing', entries: [], remoteDir: root, stderr: String(stderr || '') };
    }
    return { state: 'failed', error: String(stderr || '').trim() || 'The remote listing failed.' };
  }
  if (hasListingErrors(stderr)) {
    return { state: 'failed', error: String(stderr || '').trim() || 'The remote listing reported an error.' };
  }

  const parsed = parseFindEntries(section.lines, root);
  return parsed.state === 'listed' ? { ...parsed, remoteDir: root } : parsed;
}

function parseFindEntries(rawLines, remoteDir) {
  const entries = [];
  const seen = new Set();
  for (const rawLine of rawLines) {
    const isDirectory = rawLine.endsWith('/');
    const path = normalizePath(rawLine);
    const absolute = path.startsWith('/');
    const rootAbsolute = remoteDir.startsWith('/');
    const suffix = path === remoteDir ? '' : path.slice(remoteDir.length + 1);
    if (absolute !== rootAbsolute || !isWithinRoot(path, remoteDir) ||
        (suffix && suffix.split('/').some((part) => part === '.' || part === '..' || part === ''))) {
      return { state: 'ambiguous', error: 'The remote listing contained an unexpected path.' };
    }
    if (seen.has(path)) return { state: 'ambiguous', error: 'The remote listing contained a duplicate path.' };
    seen.add(path);
    entries.push({ path, isDirectory });
  }
  if (!seen.has(remoteDir)) {
    return { state: 'ambiguous', error: 'The remote listing did not include its requested directory.' };
  }
  return { state: 'listed', entries };
}

function parseLongListingLine(line) {
  if (/^total\s+\d+$/i.test(line) || line.endsWith(':') || line === '.' || line === '..') {
    return { known: true, name: null, type: null };
  }
  const match = /^([bcdlps-][rwxstST-]{9})\s+\d+\s+\S+\s+\S+\s+\d+\s+(?:[A-Za-z]{3}\s+\d{1,2}\s+(?:\d{1,2}:\d{2}|\d{4})|\d{4}-\d{2}-\d{2})\s+(.+)$/.exec(line);
  if (!match) return { known: false, name: null, type: null };
  const rawName = match[2];
  const rawEntry = match[1][0] === 'l' ? rawName.split(/\s+->\s+/, 1)[0] : rawName;
  const name = rawEntry.replace(/\/+$/, '');
  const nameCandidates = [name];
  // lftp's long listing appends `@` to symlink names. The path-only `find`
  // output is authoritative for the actual name, so keep both spellings and
  // require exactly one to match the verified path set below.
  if (match[1][0] === 'l' && name.endsWith('@')) nameCandidates.push(name.slice(0, -1));
  return { known: true, nameCandidates: [...new Set(nameCandidates)], type: match[1][0] };
}

function remoteListingDirectories(entries, remoteDir) {
  remoteDir = normalizePath(String(remoteDir || ''));
  const dirs = new Set([remoteDir]);
  for (const { path } of entries) {
    if (path === remoteDir) continue;
    const slash = path.lastIndexOf('/');
    dirs.add(slash <= 0 ? '/' : path.slice(0, slash));
  }
  return [...dirs].sort();
}

function inspectRemoteListing({ first, stdout, stderr, code, direction, remoteDir, directories }) {
  remoteDir = normalizePath(String(remoteDir || first.remoteDir || ''));
  directories = directories.map((directory) => normalizePath(String(directory || '')));
  const lines = String(stdout || '').split(/\r?\n/).map((line) => line.trim());
  const second = markedFindOutput(stdout, {
    start: REMOTE_LISTING_MARKERS.secondStart,
    failed: REMOTE_LISTING_MARKERS.secondFailed,
    end: REMOTE_LISTING_MARKERS.secondEnd
  }, directories.length);
  if (!second) return { state: 'failed', error: 'The verification listing did not complete.' };

  if (code !== 0) {
    return { state: 'failed', error: String(stderr || '').trim() || `The lftp verification exited with code ${code}.` };
  }
  if (first.state === 'missing' && second.failed && second.lines.length === 0 && direction === 'push' &&
      isMissingRequestedPath(first.stderr, remoteDir) && isMissingRequestedPath(stderr, remoteDir)) {
    return { state: 'empty', missing: true, regularFiles: 0 };
  }
  if (second.failed) {
    if (first.state === 'listed' && isMissingRequestedPath(stderr, remoteDir)) {
      return { state: 'ambiguous', error: 'The remote listing changed between reads.' };
    }
    return { state: 'failed', error: String(stderr || '').trim() || 'The verification listing failed.' };
  }
  if (hasListingErrors(stderr)) {
    return { state: 'failed', error: String(stderr || '').trim() || 'The verification listing reported an error.' };
  }
  if (first.state !== 'listed') {
    return { state: 'ambiguous', error: 'The remote listing changed between reads.' };
  }

  const secondPaths = parseFindEntries(second.lines, remoteDir);
  if (secondPaths.state !== 'listed') return secondPaths;
  const firstEntries = [...first.entries].sort((a, b) => a.path.localeCompare(b.path));
  const verifiedEntries = [...secondPaths.entries].sort((a, b) => a.path.localeCompare(b.path));
  if (firstEntries.length !== verifiedEntries.length || firstEntries.some((entry, index) =>
    entry.path !== verifiedEntries[index].path || entry.isDirectory !== verifiedEntries[index].isDirectory)) {
    return { state: 'ambiguous', error: 'The remote listing changed between reads.' };
  }

  const entryByPath = new Map(first.entries.map((entry) => [entry.path, entry]));
  for (const entry of first.entries) {
    if (entry.path === remoteDir) continue;
    let parent = entry.path.slice(0, entry.path.lastIndexOf('/')) || '/';
    while (parent !== remoteDir && parent !== '/') {
      const ancestor = entryByPath.get(parent);
      if (!ancestor || !ancestor.isDirectory) {
        return { state: 'ambiguous', error: 'The remote listing contained a child under a non-directory entry.' };
      }
      parent = parent.slice(0, parent.lastIndexOf('/')) || '/';
    }
  }

  const expectedByParent = new Map();
  const expectedDirectoryByPath = new Map();
  for (const entry of first.entries) {
    if (entry.path === remoteDir) continue;
    expectedDirectoryByPath.set(entry.path, entry.isDirectory);
    const slash = entry.path.lastIndexOf('/');
    const parent = slash <= 0 ? '/' : entry.path.slice(0, slash);
    const basename = entry.path.slice(slash + 1);
    if (!expectedByParent.has(parent)) expectedByParent.set(parent, new Set());
    expectedByParent.get(parent).add(basename);
  }

  const regularPaths = new Set();
  const allExpectedPaths = new Set(first.entries.filter((entry) => entry.path !== remoteDir).map((entry) => entry.path));
  for (let index = 0; index < directories.length; index++) {
    const directory = directories[index];
    const metadata = listingSection(lines, REMOTE_LISTING_MARKERS.metadataStart(index),
      REMOTE_LISTING_MARKERS.metadataFailed(index), REMOTE_LISTING_MARKERS.metadataEnd(index));
    if (!metadata || metadata.failed) {
      return { state: 'failed', error: String(stderr || '').trim() || 'A remote directory listing failed.' };
    }

    const foundNames = new Set();
    for (const line of metadata.lines) {
      const row = parseLongListingLine(line);
      if (!row.known) return { state: 'ambiguous', error: 'The remote listing contained an unrecognized entry.' };
      if (!row.nameCandidates) continue;
      const candidatePaths = row.nameCandidates.map((name) => normalizePath(name.startsWith('/') ||
        name === directory || name.startsWith(`${directory}/`)
        ? name
        : (directory === '/' ? `/${name}` : `${directory}/${name}`)));
      const namedPaths = candidatePaths.filter((candidate) => {
        const basename = candidate.slice(candidate.lastIndexOf('/') + 1);
        return basename !== '.' && basename !== '..';
      });
      if (namedPaths.length === 0) continue;
      const matchingPaths = namedPaths.filter((candidate) => expectedDirectoryByPath.has(candidate));
      if (matchingPaths.length !== 1) {
        return { state: 'ambiguous', error: 'The remote metadata listing did not match the verified paths.' };
      }
      const fullPath = matchingPaths[0];
      const slash = fullPath.lastIndexOf('/');
      const parent = slash <= 0 ? '/' : fullPath.slice(0, slash);
      const basename = fullPath.slice(slash + 1);
      if (parent !== directory) return { state: 'ambiguous', error: 'The remote metadata listing contained an unexpected path.' };
      if (!expectedDirectoryByPath.has(fullPath) || expectedDirectoryByPath.get(fullPath) !== (row.type === 'd')) {
        return { state: 'ambiguous', error: 'The remote metadata type did not match the verified path.' };
      }
      if (foundNames.has(basename)) return { state: 'ambiguous', error: 'The remote listing contained a duplicate entry.' };
      foundNames.add(basename);
      if (row.type === '-' && !basename.startsWith('.')) regularPaths.add(fullPath);
      allExpectedPaths.delete(fullPath);
    }

    const expectedNames = expectedByParent.get(directory) || new Set();
    if (foundNames.size !== expectedNames.size || [...expectedNames].some((name) => !foundNames.has(name))) {
      return { state: 'ambiguous', error: 'The remote metadata listing did not match the verified paths.' };
    }
  }

  if (allExpectedPaths.size !== 0) {
    return { state: 'ambiguous', error: 'The remote metadata listing did not cover every verified path.' };
  }

  return { state: regularPaths.size > 0 ? 'nonempty' : 'empty', regularFiles: regularPaths.size };
}

// How far a pre-check probe got, read from what it printed so far: which
// listing it was in, how many entries it had listed and, in the verification
// probe, how many directories' details it had read. The pre-check's timeout
// reports this, so "timed out" can be told apart: nothing listed means the
// login or the first folder never answered; thousands listed means a large
// tree that needed more time.
function preCheckProgress({ probe, stdout, directoryCount = 0 }) {
  const lines = String(stdout || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const isMarker = (line) => /^__LSM_REMOTE_LISTING_[A-Z0-9_]+__$/.test(line);
  const entries = lines.filter((line) => !isMarker(line)).length;
  let stage;
  let detailsRead = 0;
  if (probe === 'first') {
    stage = 'the first listing';
  } else {
    const metadataStarted = lines.filter((line) => /^__LSM_REMOTE_LISTING_METADATA_\d+_START__$/.test(line)).length;
    detailsRead = lines.filter((line) => /^__LSM_REMOTE_LISTING_METADATA_\d+_END__$/.test(line)).length;
    stage = metadataStarted > 0
      ? `reading folder details (${detailsRead} of ${directoryCount} folders done)`
      : 'the verification listing';
  }
  return { stage, entries, detailsRead, loggedIn: entries > 0 };
}

function formatDuration(ms) {
  const seconds = Math.round(ms / 1000);
  if (seconds < 120) return `${seconds}s`;
  return `${Math.round(seconds / 60)} min`;
}

// The one sentence a timed-out pre-check reports.
function describePreCheckTimeout({ reason, idleMs, totalMs, progress, stderr }) {
  const why = reason === 'idle'
    ? `no response for ${formatDuration(idleMs)}`
    : `still listing after ${formatDuration(totalMs)}`;
  const listed = progress.entries === 0
    ? 'nothing listed yet, so the login or the first folder never answered'
    : `${progress.entries.toLocaleString('en-US')} entries listed so far`;
  const tail = String(stderr || '').trim().split(/\r?\n/).filter(Boolean).slice(-2).join(' / ');
  return `Remote listing pre-check timed out: ${why} during ${progress.stage}; ${listed}.${tail ? ` lftp said: ${tail}` : ''}`;
}

module.exports = {
  REMOTE_LISTING_MARKERS,
  preCheckProgress,
  describePreCheckTimeout,
  parseRemoteListingProbe,
  parseFindEntries,
  remoteListingDirectories,
  inspectRemoteListing
};
