'use strict';
// What a dry run would have done, read from lftp's own mirror output.
//
// `mirror --dry-run -v` prints one line per action it skips performing
// ("Transferring file `a'", "Making directory `sub'", "Removing old file
// `x'", "Removing source file `y'") and the usual totals at the end ("Total:",
// "New:", "Modified:", "To be removed:" or "Removed:"). Read as they stream
// past, those add up to a plan: how many files each side holds, what would be
// transferred, what would be created and what would be deleted on either
// side. The run log ends with that plan in plain words instead of "No files
// were transferred", and the job list shows its one-line form.
//
// Pure: fed one line at a time, no I/O.

const NAMES_SHOWN = 20;

// "1 directory, 3 files, 0 symlinks" -> { directories: 1, files: 3, symlinks: 0 }
function parseCounts(text) {
  const counts = { directories: 0, files: 0, symlinks: 0 };
  const re = /(\d+)\s+(director(?:y|ies)|files?|symlinks?)/g;
  let match;
  while ((match = re.exec(text)) !== null) {
    const n = Number(match[1]);
    if (match[2].startsWith('director')) counts.directories = n;
    else if (match[2].startsWith('file')) counts.files = n;
    else counts.symlinks = n;
  }
  return counts;
}

function addCounts(a, b) {
  return {
    directories: a.directories + b.directories,
    files: a.files + b.files,
    symlinks: a.symlinks + b.symlinks
  };
}

function quotedName(line, prefix) {
  const re = new RegExp(`^${prefix}\\s+\`(.*)'\\s*$`);
  const match = re.exec(line);
  return match ? match[1] : null;
}

function createDryRunPlan() {
  const actions = {
    transfer: [],
    mkdir: [],
    removeTargetFile: [],
    removeTargetDir: [],
    removeSourceFile: [],
    removeSourceDir: []
  };
  const empty = () => ({ directories: 0, files: 0, symlinks: 0 });
  // Summed over every mirror the script runs (a pull also mirrors its
  // leftover _lftp folder).
  const totals = { total: empty(), added: empty(), modified: empty(), extra: empty() };
  let sawSummary = false;

  const patterns = [
    ['Transferring file', actions.transfer],
    ['Making directory', actions.mkdir],
    ['Removing old file', actions.removeTargetFile],
    ['Removing old directory', actions.removeTargetDir],
    ['Removing source file', actions.removeSourceFile],
    ['Removing source directory', actions.removeSourceDir]
  ];

  function feed(rawLine) {
    const line = String(rawLine || '').trim();
    if (!line) return;
    for (const [prefix, list] of patterns) {
      const name = quotedName(line, prefix);
      if (name !== null) {
        list.push(name);
        return;
      }
    }
    let match;
    if ((match = /^Total:\s*(.+)$/.exec(line))) {
      totals.total = addCounts(totals.total, parseCounts(match[1]));
      sawSummary = true;
    } else if ((match = /^New:\s*(.+)$/.exec(line))) {
      totals.added = addCounts(totals.added, parseCounts(match[1]));
    } else if ((match = /^Modified:\s*(.+)$/.exec(line))) {
      totals.modified = addCounts(totals.modified, parseCounts(match[1]));
    } else if ((match = /^(?:To be removed|Removed):\s*(.+)$/.exec(line))) {
      totals.extra = addCounts(totals.extra, parseCounts(match[1]));
    }
  }

  function hasData() {
    return sawSummary || Object.values(actions).some((list) => list.length > 0);
  }

  return { feed, hasData, actions, totals };
}

function plural(n, one, many = `${one}s`) {
  return `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
}

function nameList(names) {
  if (names.length === 0) return '';
  const shown = names.slice(0, NAMES_SHOWN).join(', ');
  const more = names.length - NAMES_SHOWN;
  return more > 0 ? `: ${shown} and ${more.toLocaleString('en-US')} more` : `: ${shown}`;
}

// The plan in words. `direction` names the sides: a pull copies remote to
// local, a push local to remote. `moveSource` is a job that removes what it
// transferred from the source (a pull's --Move, a push's
// --Remove-source-files): lftp's dry run prints a "Removing source file" line
// only for the files it would not transfer, because a real run removes the
// transferred ones as part of the transfer itself, so those are counted here.
function describeDryRunPlan(plan, { direction, deleteEnabled = false, moveSource = false } = {}) {
  const pull = direction !== 'push';
  const source = pull ? 'remote' : 'local';
  const target = pull ? 'local' : 'remote';
  const onSource = pull ? 'on the remote' : 'in the local folder';
  const onTarget = pull ? 'in the local folder' : 'on the remote';
  const verb = pull ? 'download' : 'upload';
  const afterVerb = pull ? 'downloading' : 'uploading';
  const { actions, totals } = plan;

  const sourceFiles = totals.total.files;
  const upToDate = Math.max(0, sourceFiles - totals.added.files - totals.modified.files);
  const targetFiles = Math.max(0, sourceFiles - totals.added.files) + totals.extra.files;
  const extraFiles = totals.extra.files;

  const lines = ['[DryRun] Dry run: nothing was transferred, created or deleted. A real run would do the following.'];
  lines.push(`[DryRun] Found ${plural(sourceFiles, 'file')} ${onSource} (in ${plural(totals.total.directories, 'folder')}) and ${plural(targetFiles, 'file')} ${onTarget}.`);

  const transferParts = [];
  if (totals.added.files) transferParts.push(`${plural(totals.added.files, 'new file')}`);
  if (totals.modified.files) transferParts.push(`${plural(totals.modified.files, 'changed file')}`);
  if (actions.transfer.length) {
    lines.push(`[DryRun] Would ${verb} ${plural(actions.transfer.length, 'file')}${transferParts.length ? ` (${transferParts.join(', ')})` : ''}${nameList(actions.transfer)}.`);
  } else {
    lines.push(`[DryRun] Would ${verb} nothing.`);
  }
  if (upToDate) lines.push(`[DryRun] ${plural(upToDate, 'file')} ${upToDate === 1 ? 'is' : 'are'} already up to date ${onTarget}.`);
  if (actions.mkdir.length) lines.push(`[DryRun] Would create ${plural(actions.mkdir.length, `${target} folder`)}${nameList(actions.mkdir)}.`);

  const movedAway = moveSource ? actions.transfer.length : 0;
  const sourceFilesDeleted = movedAway + actions.removeSourceFile.length;
  if (sourceFilesDeleted || actions.removeSourceDir.length) {
    const what = [
      sourceFilesDeleted ? plural(sourceFilesDeleted, 'file') : null,
      actions.removeSourceDir.length ? plural(actions.removeSourceDir.length, 'folder') : null
    ].filter(Boolean).join(' and ');
    const parts = [];
    if (movedAway) parts.push(`the ${plural(movedAway, 'file')} it ${pull ? 'downloads' : 'uploads'}`);
    if (actions.removeSourceFile.length) {
      parts.push(`${plural(actions.removeSourceFile.length, 'file')} already up to date ${onTarget}${nameList(actions.removeSourceFile).replace(/^: /, ' (').replace(/$/, actions.removeSourceFile.length ? ')' : '')}`);
    }
    lines.push(`[DryRun] Would delete ${what} ${pull ? 'from the remote' : 'from the local folder'} after ${afterVerb}, because this job moves files instead of copying them${parts.length ? `: ${parts.join(', and ')}` : ''}.`);
  }

  if (actions.removeTargetFile.length || actions.removeTargetDir.length) {
    const what = [
      actions.removeTargetFile.length ? plural(actions.removeTargetFile.length, `${target} file`) : null,
      actions.removeTargetDir.length ? plural(actions.removeTargetDir.length, `${target} folder`) : null
    ].filter(Boolean).join(' and ');
    lines.push(`[DryRun] Would delete ${what} that ${actions.removeTargetFile.length + actions.removeTargetDir.length === 1 ? 'is' : 'are'} not ${onSource} ("Delete target files" is on)${nameList(actions.removeTargetFile)}.`);
  } else if (extraFiles && !deleteEnabled) {
    lines.push(`[DryRun] Would keep ${plural(extraFiles, `${target} file`)} that ${extraFiles === 1 ? 'is' : 'are'} not ${onSource} ("Delete target files" is off).`);
  }

  // The job list's one line.
  const short = [
    `${verb} ${actions.transfer.length.toLocaleString('en-US')}`,
    sourceFilesDeleted ? `delete ${sourceFilesDeleted.toLocaleString('en-US')} ${source}` : null,
    actions.removeTargetFile.length ? `delete ${actions.removeTargetFile.length.toLocaleString('en-US')} ${target}` : null,
    !actions.removeTargetFile.length && extraFiles && !deleteEnabled ? `keep ${extraFiles.toLocaleString('en-US')} extra ${target}` : null
  ].filter(Boolean).join(', ');

  return { lines, short: `Dry run: would ${short}.` };
}

module.exports = { createDryRunPlan, describeDryRunPlan, parseCounts };
