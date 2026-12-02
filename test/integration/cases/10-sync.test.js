'use strict';
// Characterization tests for the two syncs as they behave today. They pin
// down what the app does to the remote and local folders so the refactor can
// prove it changed nothing: where each file ends up, what gets deleted, what
// a dry run touches, and the exact lftp scripts the app generates.
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const { test, describe } = require('../lib/runner');
const { SNAPSHOTS, SLOW, seedPullRemote, hashTable } = require('../lib/fixtures');

// Waits until the app's after-run remote cleanup has removed <dir>_lftp.
function waitNoLftp(h, dir, timeoutMs = 45000) {
  return h.until(() => h.sftp.exists(`${dir}_lftp`).then((yes) => !yes),
    { timeoutMs, label: `${dir}_lftp to be removed by the cleanup` });
}

describe('pull', () => {
  test('a relative remote source with a trailing slash remains usable through the listing preflight', async (h) => {
    await seedPullRemote(h);
    const expected = hashTable(await h.sftp.hashes('/downloads/A'), '/downloads/A');
    const app = await h.startApp();
    const pull = app.job({ source: '../../downloads/A/', target: '/local-pull/A' });
    await app.configureJobs([app.connection()], [pull, app.pushJob()]);

    const result = await app.run('p1-pull');

    assert.equal(result.refused, null);
    assert.equal(result.lastCompleted.status, 'success', result.log);
    assert.deepEqual(hashTable(await app.hashes('/local-pull/A'), '/local-pull/A'), expected);
    assert.deepEqual(await h.sftp.entries('/downloads/A'), []);
  });

  test('a copying pull downloads everything and leaves the remote folder as it was', async (h) => {
    await seedPullRemote(h);
    const remoteBefore = await h.sftp.hashes('/downloads/A');
    const expected = hashTable(remoteBefore, '/downloads/A');
    const app = await h.startApp();
    await app.configure({ transferMode: 'copy', logLevel: 3 });

    const result = await app.run('p1-pull');

    assert.equal(result.refused, null, 'the pull was refused');
    assert.equal(result.lastCompleted.status, 'success', result.log);
    assert.deepEqual(hashTable(await app.hashes('/local-pull/A'), '/local-pull/A'), expected);
    assert.deepEqual(await h.sftp.hashes('/downloads/A'), remoteBefore, 'the copying pull changed the remote folder');
    assert.equal(await h.sftp.exists('/downloads/A_lftp'), false, 'the copying pull renamed the remote folder');
    const script = h.scriptFromLog(result.log);
    assert.doesNotMatch(script, /--Move|_lftp/);
  });

  test('moves files to the local folder and leaves the remote folder empty', async (h) => {
    await seedPullRemote(h);
    const expected = hashTable(await h.sftp.hashes('/downloads/A'), '/downloads/A');
    const app = await h.startApp();
    await app.configure(SLOW);

    const seen = { lftp: 0, emptySource: 0, localNames: new Set(), partialUnderFinalName: [] };
    const result = await app.run('p1-pull', {
      onTick: async () => {
        if (!(await h.sftp.exists('/downloads/A_lftp'))) return;
        seen.lftp++;
        if ((await h.sftp.entries('/downloads/A')).length === 0) seen.emptySource++;
        // Anything already under its final name must be complete.
        const LOCAL = '/local-pull/A';
        for (const [file, hash] of Object.entries(hashTable(await app.hashes(LOCAL), LOCAL))) {
          seen.localNames.add(file);
          if (!file.endsWith('.lftp') && expected[file] !== hash) seen.partialUnderFinalName.push(file);
        }
      }
    });

    assert.equal(result.refused, null, 'the pull was refused');
    assert.equal(result.lastCompleted.status, 'success');
    // The rename happens inside the run, and the re-created source is empty.
    assert.ok(seen.lftp > 0, 'expected to see /downloads/A_lftp while the pull ran');
    assert.ok(seen.emptySource > 0, 'expected /downloads/A to exist and be empty while the pull ran');
    assert.deepEqual(seen.partialUnderFinalName, [], 'a file was readable under its final name before it was complete');

    // Local: everything arrived, byte for byte.
    assert.deepEqual(hashTable(await app.hashes('/local-pull/A'), '/local-pull/A'), expected);
    // Remote: the folder is still there, empty, and the _lftp sibling is gone.
    await waitNoLftp(h, '/downloads/A');
    assert.deepEqual(await h.sftp.entries('/downloads/A'), []);
    assert.ok(await h.sftp.exists('/downloads/A'), '/downloads/A no longer exists');
    assert.match(result.log, /Pull Sync finished at: .* — Completed successfully \(Runtime: \d+s\)/);

    const history = await app.history();
    assert.equal(history[0].workflow, 'pull');
    assert.equal(history[0].status, 'success');
    assert.ok(history[0].bytesTransferred > 0, 'history recorded no bytes');
  });

  test('dry run: moves no file, renames nothing on the remote and touches no local file', async (h) => {
    await seedPullRemote(h);
    const before = await h.sftp.hashes('/downloads/A');
    const app = await h.startApp({ env: { PUID: '0', PGID: '0' } });
    await app.configure({ ...SLOW, dryRun: true, fixOwnership: true });
    // Something the permissions step must leave alone.
    await app.write('/local-pull/A/untouched.bin', 'already here\n');
    await app.exec('chmod 600 /local-pull/A/untouched.bin');

    // A dry run transfers nothing, so there is no window to observe; the end
    // state is the proof. No _lftp sibling may even appear briefly.
    let seen = 0;
    const result = await app.run('p1-pull', {
      onTick: async () => { if (await h.sftp.exists('/downloads/A_lftp')) seen++; }
    });

    assert.equal(result.lastCompleted.status, 'success');
    // Nothing was pulled and nothing re-owned: the one local file is exactly
    // the one put there beforehand.
    assert.deepEqual(await app.files('/local-pull'), ['600 0:0 /local-pull/A/untouched.bin']);
    assert.doesNotMatch(result.log, /\[Permissions\]/);

    // The run log ends with what a real run would have done, in words, and
    // the job list gets its one-line form.
    assert.match(result.log, /\[DryRun\] Dry run: nothing was transferred, created or deleted\./);
    assert.match(result.log, /\[DryRun\] Would download [1-9]\d* files?/);
    assert.match(result.log, /\[DryRun\] Would keep 1 local file that is not on the remote/);
    assert.match(result.lastCompleted.detail || '', /^Dry run: would download [1-9]/);

    // The remote folder is exactly as it was, dotfiles included, and no _lftp
    // sibling was ever created.
    assert.equal(seen, 0, 'a poll saw /downloads/A_lftp during the dry run');
    assert.equal(await h.sftp.exists('/downloads/A_lftp'), false);
    assert.deepEqual(await h.sftp.hashes('/downloads/A'), before);
    const script = fs.readFileSync(path.join(SNAPSHOTS, 'pull-all-options.txt'), 'utf8');
    assert.doesNotMatch(script, /^mv "/m);
    assert.match(script, /^mirror .*--dry-run .*"\/downloads\/A" "\/local-pull\/A"$/m);
  });

  test('with an excluded dotfile in the source, later runs still pull the new files', async (h) => {
    await seedPullRemote(h);
    await h.sftp.write('/downloads/A/.partial', 'half a file\n');
    const app = await h.startApp();
    await app.configure({ excludePatterns: '.partial' });
    await app.run('p1-pull');   // the first run moves everything except the excluded file

    // mirror leaves the excluded .partial in _lftp; the cleanup moves
    // dotfiles back too now, so _lftp empties and each later run is an
    // ordinary pull of what arrived, not a mirror of the stale folder.
    const outcomes = [];
    for (const name of ['new-1.bin', 'new-2.bin']) {
      await h.sftp.write(`/downloads/A/${name}`, name);
      outcomes.push((await app.run('p1-pull')).lastCompleted.status);
    }

    assert.deepEqual(outcomes, ['success', 'success']);
    assert.deepEqual(await app.files('/local-pull/A'), [
      '644 99:100 /local-pull/A/.hidden',
      '644 99:100 /local-pull/A/new-1.bin',
      '644 99:100 /local-pull/A/new-2.bin',
      '644 99:100 /local-pull/A/one.bin',
      '644 99:100 /local-pull/A/sub/two.txt'
    ]);
    // The excluded dotfile went back to the source folder, and no _lftp
    // sibling is left behind.
    assert.deepEqual(await h.sftp.entries('/downloads/A'), ['.partial']);
    assert.equal(await h.sftp.exists('/downloads/A_lftp'), false);
  });

  test('with Delete Target Files on, an emptied remote folder preserves the local one', async (h) => {
    await seedPullRemote(h);
    await h.sftp.write('/downloads/A/keep-me.bin', h.blob('keep', 5000));
    const app = await h.startApp();
    await app.configure();
    const first = await app.run('p1-pull');   // fills the local folder
    const filled = await app.files('/local-pull/A');
    assert.ok(filled.length === 4, `the first pull should leave 4 local files (status ${JSON.stringify(first.lastCompleted)}):\n${filled.join('\n')}\n${first.log}`);

    // Something else empties the remote folder but leaves an empty directory.
    // The stable listing has no non-dot regular files, so the destructive
    // pull must skip rather than infer that every local file should be deleted.
    await h.sftp.remove('/downloads/A', '/downloads/A_lftp');
    await h.sftp.mkdir('/downloads/A/leftover');
    await app.configure({ delete: true });

    const result = await app.run('p1-pull');

    assert.equal(result.lastCompleted.status, 'success (skipped - empty)');
    assert.match(result.log, /local files were preserved/);
    assert.deepEqual(await app.files('/local-pull/A'), filled);
    assert.deepEqual(await h.sftp.entries('/downloads/A'), ['leftover']);
    assert.equal(await h.sftp.exists('/downloads/A_lftp'), false);
  });
});

describe('push', () => {
  test('a copying push uploads to a nonempty destination and keeps every local file', async (h) => {
    await h.sftp.remove('/downloads/A', '/downloads/A_lftp', '/downloads/inbox');
    await h.sftp.write('/downloads/inbox/already-there.txt', 'remote\n');
    const app = await h.startApp();
    const a = h.blob('copy-push-a', 30000);
    await app.write('/local-push/up/a.bin', a);
    await app.configure({ transferMode: 'copy', logLevel: 3 });

    const result = await app.run('p1-push');

    assert.equal(result.refused, null, 'the push was refused');
    assert.equal(result.lastCompleted.status, 'success', result.log);
    assert.equal((await app.files('/local-push/up')).length, 1, 'the copying push removed a local source file');
    assert.equal(hashTable(await h.sftp.hashes('/downloads/inbox'), '/downloads/inbox')['/a.bin'], h.sha256(a));
    assert.doesNotMatch(h.scriptFromLog(result.log), /--Remove-source-files/);
  });

  test('a push-move copies to a missing destination first, then moves after it is stably nonempty', async (h) => {
    await h.sftp.remove('/downloads/A', '/downloads/A_lftp', '/downloads/inbox');
    const app = await h.startApp();
    const a = h.blob('push-a', 30000);
    const b = h.blob('push-b', 1500);
    await app.write('/local-push/up/a.bin', a);
    await app.write('/local-push/up/nested/b.txt', b);
    await app.configure({ delete: true, logLevel: 3 });

    const first = await app.run('p1-push');

    assert.equal(first.refused, null, 'the push was refused');
    assert.equal(first.lastCompleted.status, 'success');
    assert.equal((await app.files('/local-push/up')).length, 2, 'the first copy removed local source files');
    assert.deepEqual(hashTable(await h.sftp.hashes('/downloads/inbox'), '/downloads/inbox'), {
      '/a.bin': h.sha256(a),
      '/nested/b.txt': h.sha256(b)
    });
    const firstScript = h.scriptFromLog(first.log);
    assert.match(firstScript, /^mirror -R -c -v /m);
    assert.doesNotMatch(firstScript, /--Remove-source-files|--delete/);

    await h.sftp.write('/downloads/inbox/stale.txt', 'stale\n');
    const movedA = h.blob('push-a-updated', 31000);
    const movedB = h.blob('push-b-updated', 1700);
    await app.write('/local-push/up/a.bin', movedA);
    await app.write('/local-push/up/nested/b.txt', movedB);
    const second = await app.run('p1-push');

    assert.equal(second.lastCompleted.status, 'success');
    assert.deepEqual(await app.files('/local-push/up'), []);
    assert.deepEqual(hashTable(await h.sftp.hashes('/downloads/inbox'), '/downloads/inbox'), {
      '/a.bin': h.sha256(movedA),
      '/nested/b.txt': h.sha256(movedB)
    });
    const secondScript = h.scriptFromLog(second.log);
    assert.match(secondScript, /--Remove-source-files/);
    assert.match(secondScript, /--delete/);
    assert.deepEqual(await h.sftp.entries('/downloads'), ['inbox']);
    const history = await app.history();
    assert.equal(history[0].workflow, 'push');
    assert.ok(history.some((entry) => entry.workflow === 'push' && entry.bytesTransferred > 0), 'history recorded no bytes');
  });

  test('a push-move to an existing empty destination keeps its source on the first copy', async (h) => {
    await h.sftp.remove('/downloads/A', '/downloads/A_lftp', '/downloads/inbox');
    await h.sftp.mkdir('/downloads/inbox');
    const app = await h.startApp();
    await app.write('/local-push/up/first.txt', 'first upload\n');
    await app.configure({ delete: true, logLevel: 3 });

    const result = await app.run('p1-push');

    assert.equal(result.lastCompleted.status, 'success');
    assert.deepEqual(await h.sftp.entries('/downloads/inbox'), ['first.txt']);
    assert.deepEqual((await app.files('/local-push/up')).map((line) => line.split(' ').at(-1)), [
      '/local-push/up/first.txt'
    ]);
    const script = h.scriptFromLog(result.log);
    assert.doesNotMatch(script, /--Remove-source-files|--delete/);
  });

  test('a failed push-destination listing blocks source removal and delete', async (h) => {
    await h.sftp.remove('/downloads/A', '/downloads/A_lftp', '/downloads/inbox', '/downloads/no-list');
    await h.sftp.mkdir('/downloads/no-list');
    await h.sftp.write('/downloads/no-list/stale.txt', 'keep this file\n');
    await h.sftp.exec('chmod 000 /downloads/no-list');
    const app = await h.startApp();
    try {
      await app.write('/local-push/up/fresh.txt', 'keep the local source\n');
      await app.configureJobs([app.connection()], [app.pushJob({ target: '/downloads/no-list', delete: true })]);

      const result = await app.run('p1-push');

      assert.equal(result.lastCompleted.status, 'failed (check error)');
      assert.match(result.log, /Remote listing pre-check failed/);
      assert.deepEqual((await app.files('/local-push/up')).map((line) => line.split(' ').at(-1)), [
        '/local-push/up/fresh.txt'
      ]);
      assert.doesNotMatch(result.log, /mirror -R/);
    } finally {
      await h.sftp.exec('chmod 755 /downloads/no-list');
    }
    assert.deepEqual(await h.sftp.hashes('/downloads/no-list'), [
      `${h.sha256('keep this file\n')}  /downloads/no-list/stale.txt`
    ]);
  });

  test('dry run: moves nothing on either side', async (h) => {
    await h.sftp.remove('/downloads/A', '/downloads/A_lftp', '/downloads/inbox');
    const app = await h.startApp({ env: { PUID: '0', PGID: '0' } });
    const a = h.blob('push-a', 30000);
    await app.write('/local-push/up/a.bin', a);
    await app.exec('chmod 600 /local-push/up/a.bin');
    await app.configure({ dryRun: true, fixOwnership: true });

    const result = await app.run('p1-push');

    assert.equal(result.lastCompleted.status, 'success');
    // The transfer leaves the source alone, and so does the permissions step
    // that follows it.
    assert.deepEqual(await app.files('/local-push/up'), ['600 0:0 /local-push/up/a.bin']);
    assert.doesNotMatch(result.log, /\[Permissions\]/);
    assert.deepEqual(await h.sftp.entries('/downloads/inbox'), []);
  });

  test('dry run with Delete Target Files on changes nothing in either direction', async (h) => {
    await h.sftp.remove('/downloads/A', '/downloads/A_lftp', '/downloads/inbox');
    assert.equal(await h.sftp.exists('/downloads/inbox'), false, 'test setup left a push destination behind');
    await h.sftp.write('/downloads/A/remote-source.txt', 'pull source\n');
    const app = await h.startApp({ env: { PUID: '0', PGID: '0' } });
    await app.write('/local-pull/A/local-only.txt', 'pull destination only\n');
    await app.write('/local-push/up/push-source.txt', 'push source\n');
    await app.exec('chown 1000:1001 /local-pull/A/local-only.txt /local-push/up/push-source.txt && chmod 600 /local-pull/A/local-only.txt /local-push/up/push-source.txt');
    assert.deepEqual(await app.runtimeIdentity(), { uid: 0, gid: 0, umask: '0002' });
    await app.configure({ delete: true, dryRun: true, fixOwnership: true, logLevel: 3 });

    const localSnapshot = async (dir) => {
      const entries = (await app.exec(`find ${dir} -mindepth 1 -exec stat -c '%n' {} + 2>/dev/null | sort`)).trim();
      const directories = (await app.exec(`find ${dir} -type d -exec stat -c '%a %u:%g %n' {} + 2>/dev/null | sort`)).trim();
      return {
        entries: entries ? entries.split('\n') : [],
        directories: directories ? directories.split('\n') : [],
        files: await app.files(dir),
        hashes: await app.hashes(dir)
      };
    };
    const remoteSnapshot = async (dir) => {
      const entries = (await h.sftp.exec(`find ${dir} -mindepth 1 -exec stat -c '%n' {} + 2>/dev/null | sort`)).trim();
      const directories = (await h.sftp.exec(`find ${dir} -type d -exec stat -c '%a %u:%g %n' {} + 2>/dev/null | sort`)).trim();
      return {
        entries: entries ? entries.split('\n') : [],
        directories: directories ? directories.split('\n') : [],
        files: await h.sftp.files(dir),
        hashes: await h.sftp.hashes(dir)
      };
    };

    // A push dry run previews directly without the listing pre-check. It
    // must not create a missing remote target just to do that preview.
    const beforeMissingTarget = await localSnapshot('/local-push/up');
    const missingTargetRun = await app.run('p1-push');
    assert.equal(missingTargetRun.lastCompleted.status, 'success', missingTargetRun.log);
    const missingTargetScript = h.scriptFromLog(missingTargetRun.log);
    assert.match(missingTargetScript, /^mirror -R -c -v --Remove-source-files --delete --dry-run /m);
    assert.match(missingTargetRun.log, /New:\s+1 files?/i, 'the push dry run did not preview its nonempty source');
    assert.equal(await h.sftp.exists('/downloads/inbox'), false, 'the push dry run created its missing destination');
    assert.deepEqual(await localSnapshot('/local-push/up'), beforeMissingTarget, 'the push dry run changed a local source file');

    // Give each direction a nonempty source and a destination-only file. A
    // storage/empty guard cannot satisfy the script and mirror-summary checks.
    await h.sftp.write('/downloads/inbox/remote-only.txt', 'push destination only\n');
    const before = {
      pullSource: await remoteSnapshot('/downloads/A'),
      pullTarget: await localSnapshot('/local-pull/A'),
      pushSource: await localSnapshot('/local-push/up'),
      pushTarget: await remoteSnapshot('/downloads/inbox')
    };

    const pushResult = await app.run('p1-push');
    assert.equal(pushResult.lastCompleted.status, 'success', pushResult.log);
    const pushScript = h.scriptFromLog(pushResult.log);
    assert.match(pushScript, /^mirror -R -c -v --Remove-source-files --delete --dry-run /m);
    assert.match(pushResult.log, /New:\s+1 files?/i, 'the push dry run did not preview its nonempty source');

    let stagedPullRename = 0;
    const pullResult = await app.run('p1-pull', {
      onTick: async () => { if (await h.sftp.exists('/downloads/A_lftp')) stagedPullRename++; }
    });
    assert.equal(pullResult.lastCompleted.status, 'success', pullResult.log);
    assert.equal(stagedPullRename, 0, 'the pull dry run staged the remote source under _lftp');
    const pullScript = h.scriptFromLog(pullResult.log);
    assert.match(pullScript, /^mirror -c -v --Move --delete --dry-run /m);
    assert.doesNotMatch(pullScript, /^mv /m, 'the pull dry-run script stages a remote rename');
    assert.match(pullResult.log, /New:\s+1 files?/i, 'the pull dry run did not preview its nonempty source');
    assert.equal(await h.sftp.exists('/downloads/A_lftp'), false);
    assert.doesNotMatch(`${pushResult.log}\n${pullResult.log}`, /\[Permissions\]/);

    assert.deepEqual({
      pullSource: await remoteSnapshot('/downloads/A'),
      pullTarget: await localSnapshot('/local-pull/A'),
      pushSource: await localSnapshot('/local-push/up'),
      pushTarget: await remoteSnapshot('/downloads/inbox')
    }, before, 'a dry run changed directory entries, file contents, modes, or owners');
  });

  test('with Delete Target Files on, removes remote files that are not local', async (h) => {
    await h.sftp.remove('/downloads/A', '/downloads/A_lftp', '/downloads/inbox');
    await h.sftp.write('/downloads/inbox/stale.txt', 'no longer local\n');
    const app = await h.startApp();
    await app.write('/local-push/up/fresh.txt', 'fresh\n');
    await app.configure({ delete: true });

    const result = await app.run('p1-push');

    assert.equal(result.lastCompleted.status, 'success');
    assert.deepEqual(await h.sftp.entries('/downloads/inbox'), ['fresh.txt']);
  });
});

describe('ownership step', () => {
  test('with ownership enabled as root, fixes owner and permissions after a pull', async (h) => {
    await seedPullRemote(h);
    const app = await h.startApp({ env: { PUID: '0', PGID: '0' } });
    assert.deepEqual(await app.runtimeIdentity(), { uid: 0, gid: 0, umask: '0002' });
    await app.write('/local-pull/A/previous.txt', 'written by another container\n');
    await app.exec('chown 1000:1001 /local-pull/A/previous.txt && chmod 600 /local-pull/A/previous.txt');
    await app.configure({ fixOwnership: true });

    const capability = await app.request('GET', `/api/ownership-capability?path=${encodeURIComponent('/local-pull/A')}`);
    assert.deepEqual(capability.json, { available: true });

    const result = await app.run('p1-pull');

    assert.equal(result.lastCompleted.status, 'success');
    await app.waitForLog('pull', /Successfully set owner to 0:0/);
    assert.match(result.log, /\[Permissions\] Fixing ownership and permissions in \/local-pull\/A\.\.\./);
    assert.deepEqual(await app.files('/local-pull/A'), [
      '664 0:0 /local-pull/A/.hidden',
      '664 0:0 /local-pull/A/one.bin',
      '664 0:0 /local-pull/A/previous.txt',
      '664 0:0 /local-pull/A/sub/two.txt'
    ]);
    assert.equal((await app.exec('stat -c %a:%u:%g /local-pull/A /local-pull/A/sub')).trim().split('\n').join(' '), '775:0:0 775:0:0');
  });

  test('runs after a push too, on the now-emptied local push folder', async (h) => {
    await h.sftp.remove('/downloads/A', '/downloads/A_lftp', '/downloads/inbox');
    const app = await h.startApp({ env: { PUID: '0', PGID: '0' } });
    await app.write('/local-push/up/gone.txt', 'x\n');
    await app.configure({ fixOwnership: true });

    await app.run('p1-push');
    await app.waitForLog('push', /Successfully set owner to 0:0/);
    assert.equal((await app.exec('stat -c %a:%u:%g /local-push/up')).trim(), '775:0:0');
  });

  test('leaves the ownership option off for fresh starter jobs', async (h) => {
    const app = await h.startApp();
    const config = (await app.request('GET', '/api/config')).json;

    assert.deepEqual(config.jobs.map((job) => job.fixOwnership), [false, false]);
  });

  test('skips ownership changes for a non-root job and reports why', async (h) => {
    await seedPullRemote(h);
    const app = await h.startApp({ env: { PUID: '1000', PGID: '1001' } });
    assert.deepEqual(await app.runtimeIdentity(), { uid: 1000, gid: 1001, umask: '0002' });
    await app.configure({ fixOwnership: true });

    const capability = await app.request('GET', `/api/ownership-capability?path=${encodeURIComponent('/local-pull/A')}`);
    assert.equal(capability.json.available, false);
    assert.match(capability.json.reason, /non-root/);

    const result = await app.run('p1-pull');
    assert.equal(result.lastCompleted.status, 'success');
    await app.waitForLog('pull', /Skipping ownership fix: The app is running as a non-root user/);
    assert.doesNotMatch(await app.log('pull'), /Error fixing permissions/);
    assert.deepEqual((await app.files('/local-pull/A')).map((line) => line.split(' ').slice(1).join(' ')), [
      '1000:1001 /local-pull/A/.hidden',
      '1000:1001 /local-pull/A/one.bin',
      '1000:1001 /local-pull/A/sub/two.txt'
    ]);
  });

  test('respects the ownership option during an Explorer pull', async (h) => {
    await seedPullRemote(h);
    const app = await h.startApp({ env: { PUID: '0', PGID: '0', UMASK: '077' } });
    await app.configure({ fixOwnership: false });

    const response = await app.request('POST', '/api/explorer/remote/pull', {
      jobId: 'p1-pull', path: '/downloads/A/one.bin', isDirectory: false
    });

    assert.equal(response.status, 200, response.text);
    assert.equal((await app.exec('stat -c %a:%u:%g /local-pull/A/one.bin')).trim(), '600:0:0');
    assert.doesNotMatch(await app.log('pull'), /\[Permissions\]/);
  });

});

describe('runtime identity', () => {
  test('without PUID or PGID overrides, the image default user can pull over SFTP', async (h) => {
    await seedPullRemote(h);
    const app = await h.startApp({ env: { PUID: null, PGID: null, UMASK: null } });

    assert.deepEqual(await app.runtimeIdentity(), { uid: 99, gid: 100, umask: '0002' });
    await app.configure();
    const result = await app.run('p1-pull');

    assert.equal(result.lastCompleted.status, 'success', result.log);
    assert.deepEqual((await app.files('/local-pull/A')).map((line) => line.split(' ').slice(1).join(' ')), [
      '99:100 /local-pull/A/.hidden',
      '99:100 /local-pull/A/one.bin',
      '99:100 /local-pull/A/sub/two.txt'
    ]);
  });

  test('with --user and writable /config, the app starts without root setup', async (h) => {
    const app = await h.startApp({
      user: '1000:1001',
      configOwner: '1000:1001',
      env: { PUID: null, PGID: null }
    });

    assert.deepEqual(await app.runtimeIdentity(), { uid: 1000, gid: 1001, umask: '0002' });
  });

  test('with --user and unwritable /config, startup names the path', async (h) => {
    const app = await h.startApp({
      user: '1000:1001',
      configOwner: '0:0',
      configMode: '0555',
      env: { PUID: null, PGID: null },
      createLocalJobDirs: false,
      waitHealthy: false
    });

    await h.until(async () => (await app.state()) === 'exited', {
      timeoutMs: 10000,
      label: 'the app to reject an unwritable config directory'
    });
    assert.match(await app.containerLogs(), /Cannot write to \/config as 1000:1001/);
  });

  test('rejects identical config and SSH runtime directories', async (h) => {
    const app = await h.startApp({
      env: { CONFIG_DIR: '/tmp/lftp', SSH_RUNTIME_DIR: '/tmp/lftp', PUID: null, PGID: null },
      createLocalJobDirs: false,
      waitHealthy: false
    });

    await h.until(async () => (await app.state()) === 'exited', {
      timeoutMs: 10000,
      label: 'the app to reject identical config and runtime directories'
    });
    assert.match(await app.containerLogs(), /CONFIG_DIR and SSH_RUNTIME_DIR must be separate paths/);
  });
});

// ----------------------------------------------------------- lftp script snapshots

// The app only reveals the script it runs at log level 3, with the password
// masked. That block is the snapshot: Phase 1 moves script building into pure
// functions, and these files are what their output has to match exactly.
//
// The script names its run's tagged binaries (lftp-r12, ssh-r12, and the
// directory they live in), so the run that is logged names itself. The
// snapshot records whichever run wrote it; both sides are normalised to rX
// before comparing, so a snapshot taken as r1 matches a run that logged
// itself as r7.
const normaliseRunTag = (s) => s.replace(/\br\d+\b/g, 'rX');

async function snapshot(h, name, app, dir) {
  const result = await app.run(dir);
  assert.equal(result.refused, null, `${dir} was refused`);
  const script = h.scriptFromLog(result.log);
  assert.doesNotMatch(script, /testing-password/, 'the password is not masked in the log');
  const file = path.join(SNAPSHOTS, `${name}.txt`);
  if (process.env.LSM_TEST_UPDATE_SNAPSHOTS) {
    fs.writeFileSync(file, script);
    return script;
  }
  // .gitattributes keeps the snapshots LF; this guards against a checkout
  // that converted them anyway.
  const actual = normaliseRunTag(script);
  const expected = normaliseRunTag(fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n'));
  if (actual !== expected) {
    const a = expected.split('\n');
    const b = actual.split('\n');
    const diffs = [];
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      if (a[i] !== b[i]) diffs.push(`line ${i + 1}\n  snapshot: ${a[i]}\n  actual:   ${b[i]}`);
    }
    assert.fail(`${name}: the generated lftp script differs from the snapshot\n${diffs.join('\n')}`);
  }
  return script;
}

describe('lftp scripts', () => {
  const ALL_OPTIONS = {
    ...SLOW,
    delete: true,
    dryRun: true,
    syncIgnoreTime: true,
    syncOnlyMissing: true,
    excludePatterns: '*.tmp, .DS_Store',
    includePatterns: '*.bin',
    nfile: '3',
    nsegment: '8',
    minchunk: '4'
  };

  test('push and pull (password login, defaults) match the snapshots', async (h) => {
    await seedPullRemote(h);
    await h.sftp.remove('/downloads/inbox');
    await h.sftp.write('/downloads/inbox/existing.bin', 'stable destination\n');
    const app = await h.startApp();
    await app.configure({ logLevel: 3 });
    const push = await snapshot(h, 'push-default', app, 'p1-push');
    assert.match(push, /^mirror -R -c -v --Remove-source-files "\/local-push\/up\/" "\/downloads\/inbox"$/m);
    const pull = await snapshot(h, 'pull-default', app, 'p1-pull');
    assert.match(pull, /^mirror -c -v --Move "\/downloads\/A_lftp" "\/local-pull\/A"$/m);
  });

  test('push and pull with every option set match the snapshots', async (h) => {
    await seedPullRemote(h);
    const app = await h.startApp();
    await app.configure({ ...ALL_OPTIONS, logLevel: 3 });
    const push = await snapshot(h, 'push-all-options', app, 'p1-push');
    assert.match(push, /^set net:limit-total-rate 8192:8192$/m);
    const pull = await snapshot(h, 'pull-all-options', app, 'p1-pull');
    // A dry run mirrors the source folder itself: no mkdir/mv claim of the
    // remote folder, so the snapshot's mirror names /downloads/A directly.
    assert.match(pull, /^mirror -c -v --Move --delete --dry-run --ignore-time --only-missing -X "\*\.tmp" -X "\.DS_Store" -I "\*\.bin" "\/downloads\/A" "\/local-pull\/A"$/m);
  });

  test('push and pull with an SSH key match the snapshots', async (h) => {
    await seedPullRemote(h);
    await h.sftp.remove('/downloads/inbox');
    await h.sftp.write('/downloads/inbox/existing.bin', 'stable destination\n');
    const app = await h.startApp();
    const generated = await app.request('POST', '/api/ssh/generate', { connectionId: 'p1' });
    assert.equal(generated.json && generated.json.success, true, `key generation failed: ${generated.text}`);
    await app.configure({ logLevel: 3 });
    // The key is not authorized on the test server, so the syncs fail to log
    // in; the script is written to the log before any connection is made.
    const push = await snapshot(h, 'push-key', app, 'p1-push');
    assert.match(push, /^set sftp:connect-program "\/tmp\/lftp\/bin\/r\d+\/ssh-r\d+ .*-i \/tmp\/lftp\/conn\/p1\/id_rsa"$/m);
    const pull = await snapshot(h, 'pull-key', app, 'p1-pull');
    assert.match(pull, /-u "tester,\*\*\*"/);
  });
});
