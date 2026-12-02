'use strict';
// Unit tests for lib/dry-run.js: the plan a dry run's mirror output adds up
// to. The fixtures are lftp 4.9.3's own output for `mirror -c -v --Move
// --dry-run`, captured from a source with two new files (a, sub/b), one file
// already up to date (same) and a target with two files the source lacks.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createDryRunPlan, describeDryRunPlan, parseCounts } = require('../../lib/dry-run.js');

const PULL_DRY_RUN = `cd ok, cwd=/
Transferring file \`a'
get -E -O /tmp/dst file:/tmp/src/a
Making directory \`sub'
mkdir file:/tmp/dst/sub
Transferring file \`sub/b'
get -E -O /tmp/dst/sub file:/tmp/src/sub/b
rmdir file:/tmp/src/sub
Removing source directory \`sub'
rm file:/tmp/src/same
Removing source file \`same'
rmdir file:/tmp/src
Total: 1 directory, 3 files, 0 symlinks
New: 2 files, 0 symlinks
To be removed: 0 directories, 2 files, 0 symlinks`;

const PULL_DRY_RUN_DELETE = `Transferring file \`a'
Making directory \`sub'
Transferring file \`sub/b'
Removing source directory \`sub'
  Removing old file \`old1'
  Removing old file \`old2'
Removing source file \`same'
Total: 1 directory, 3 files, 0 symlinks
New: 2 files, 0 symlinks
Removed: 0 directories, 2 files, 0 symlinks`;

function planOf(text) {
  const plan = createDryRunPlan();
  for (const line of text.split(/\r?\n/)) plan.feed(line);
  return plan;
}

test('counts are read from lftp\'s summary wording, singular and plural', () => {
  assert.deepEqual(parseCounts('1 directory, 3 files, 0 symlinks'), { directories: 1, files: 3, symlinks: 0 });
  assert.deepEqual(parseCounts('2 files, 1 symlink'), { directories: 0, files: 2, symlinks: 1 });
});

test('a pull dry run reads as what a real run would download, delete and keep', () => {
  const report = describeDryRunPlan(planOf(PULL_DRY_RUN), { direction: 'pull', deleteEnabled: false, moveSource: true });
  assert.deepEqual(report.lines, [
    '[DryRun] Dry run: nothing was transferred, created or deleted. A real run would do the following.',
    '[DryRun] Found 3 files on the remote (in 1 folder) and 3 files in the local folder.',
    '[DryRun] Would download 2 files (2 new files): a, sub/b.',
    '[DryRun] 1 file is already up to date in the local folder.',
    '[DryRun] Would create 1 local folder: sub.',
    '[DryRun] Would delete 3 files and 1 folder from the remote after downloading, because this job moves files instead of copying them: the 2 files it downloads, and 1 file already up to date in the local folder (same).',
    '[DryRun] Would keep 2 local files that are not on the remote ("Delete target files" is off).'
  ]);
  assert.equal(report.short, 'Dry run: would download 2, delete 3 remote, keep 2 extra local.');
});

test('with "Delete target files" on, the dry run names the local files it would delete', () => {
  const report = describeDryRunPlan(planOf(PULL_DRY_RUN_DELETE), { direction: 'pull', deleteEnabled: true, moveSource: true });
  assert.ok(report.lines.includes('[DryRun] Would delete 2 local files that are not on the remote ("Delete target files" is on): old1, old2.'));
  assert.ok(!report.lines.some((line) => /Would keep/.test(line)));
  assert.equal(report.short, 'Dry run: would download 2, delete 3 remote, delete 2 local.');
});

test('a push dry run names the sides the other way round', () => {
  const report = describeDryRunPlan(planOf(PULL_DRY_RUN), { direction: 'push' });
  assert.ok(report.lines.includes('[DryRun] Would upload 2 files (2 new files): a, sub/b.'));
  assert.ok(report.lines.includes('[DryRun] Found 3 files in the local folder (in 1 folder) and 3 files on the remote.'));
});

test('a long list of names is cut after twenty', () => {
  const plan = createDryRunPlan();
  for (let i = 1; i <= 25; i++) plan.feed(`Transferring file \`f${i}'`);
  plan.feed('Total: 0 directories, 25 files, 0 symlinks');
  plan.feed('New: 25 files, 0 symlinks');
  const line = describeDryRunPlan(plan, { direction: 'pull' }).lines.find((l) => l.startsWith('[DryRun] Would download'));
  assert.match(line, /f20 and 5 more\.$/);
});

test('a dry run with nothing to do says so, and an empty feed has no data', () => {
  assert.equal(createDryRunPlan().hasData(), false);
  const plan = planOf('Total: 0 directories, 4 files, 0 symlinks');
  const report = describeDryRunPlan(plan, { direction: 'pull' });
  assert.ok(report.lines.includes('[DryRun] Would download nothing.'));
  assert.ok(report.lines.includes('[DryRun] 4 files are already up to date in the local folder.'));
  assert.equal(report.short, 'Dry run: would download 0.');
});

test('a job that copies rather than moves deletes nothing on the source side', () => {
  const plan = planOf("Transferring file `a'\nTotal: 0 directories, 1 file, 0 symlinks\nNew: 1 file, 0 symlinks");
  const report = describeDryRunPlan(plan, { direction: 'push', moveSource: false });
  assert.ok(!report.lines.some((line) => /Would delete/.test(line)));
  assert.equal(report.short, 'Dry run: would upload 1.');
});
