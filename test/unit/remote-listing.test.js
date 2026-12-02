'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  REMOTE_LISTING_MARKERS: M,
  parseRemoteListingProbe,
  parseFindEntries,
  remoteListingDirectories,
  inspectRemoteListing,
  preCheckProgress,
  describePreCheckTimeout
} = require('../../lib/remote-listing.js');

const remoteDir = '/downloads/A';

const firstOutput = (paths, { failed = false } = {}) => [
  M.firstStart,
  ...(paths.length ? [paths[0]] : []),
  ...(failed ? [M.firstFailed] : []),
  M.firstEnd,
  ...paths.slice(1),
  ''
].join('\n');

const secondOutput = (paths, listings, { failed = false, failedMetadata = [] } = {}) => {
  const lines = [
    M.secondStart,
    ...(paths.length ? [paths[0]] : []),
    ...(failed ? [M.secondFailed] : []),
    M.secondEnd
  ];
  listings.forEach((listing, index) => {
    lines.push(M.metadataStart(index), ...listing);
    if (failedMetadata.includes(index)) lines.push(M.metadataFailed(index));
    lines.push(M.metadataEnd(index));
  });
  lines.push(...paths.slice(1));
  return `${lines.join('\n')}\n`;
};

const probe = (paths, options = {}) => parseRemoteListingProbe({
  stdout: firstOutput(paths, options),
  stderr: options.stderr || '',
  code: options.code === undefined ? 0 : options.code,
  direction: options.direction || 'pull',
  remoteDir
});

const inspect = (first, paths, listings, options = {}) => inspectRemoteListing({
  first,
  stdout: secondOutput(paths, listings, options),
  stderr: options.stderr || '',
  code: options.code === undefined ? 0 : options.code,
  direction: options.direction || 'pull',
  remoteDir,
  directories: options.directories || remoteListingDirectories(first.entries || [], remoteDir)
});

const row = (mode, name, size = 42, directory = remoteDir) => {
  const entry = name.startsWith('/') ? name : `${directory}/${name}`;
  const withTypeSlash = mode[0] === 'd' && !entry.endsWith('/') ? `${entry}/` : entry;
  return `${mode}    1 tester   tester       ${size} Dec  1 16:35 ${withTypeSlash}`;
};

test('captured integration-image find and cls output identifies nested regular files', () => {
  const paths = [
    '/downloads/A/',
    '/downloads/A/.hidden',
    '/downloads/A/elsewhere',
    '/downloads/A/one.bin',
    '/downloads/A/sub/',
    '/downloads/A/sub/two.txt'
  ];
  const first = probe(paths);
  const directories = remoteListingDirectories(first.entries, remoteDir);

  assert.deepEqual(directories, ['/downloads/A', '/downloads/A/sub']);
  assert.deepEqual(inspect(first, paths, [
    [
      'drwxr-xr-x    3 tester   tester       4096 Dec  1 16:35 /downloads/A/./',
      'drwxr-xr-x    3 tester   tester       4096 Dec  1 16:35 /downloads/A/../',
      'drwxr-xr-x    2 tester   tester       4096 Dec  1 16:35 /downloads/A/sub/',
      '-rw-r--r--    1 tester   tester         12 Dec  1 16:35 /downloads/A/.hidden',
      'lrwxrwxrwx    1 root     root            4 Dec  1 17:12 /downloads/A/elsewhere@ -> /srv',
      '-rw-r--r--    1 tester   tester      40000 Dec  1 16:35 /downloads/A/one.bin'
    ],
    [
      'drwxr-xr-x    2 tester   tester       4096 Dec  1 16:35 /downloads/A/sub/./',
      'drwxr-xr-x    3 tester   tester       4096 Dec  1 16:35 /downloads/A/sub/../',
      '-rw-r--r--    1 tester   tester       2048 Dec  1 16:35 /downloads/A/sub/two.txt'
    ]
  ]), { state: 'nonempty', regularFiles: 2 });
});

test('a configured trailing slash is normalized for both listing reads and metadata parents', () => {
  const configured = '/downloads/A/';
  const paths = ['/downloads/A/', '/downloads/A/one.bin'];
  const first = parseRemoteListingProbe({
    stdout: firstOutput(paths), stderr: '', code: 0, direction: 'pull', remoteDir: configured
  });
  const directories = remoteListingDirectories(first.entries, configured);

  assert.equal(first.remoteDir, remoteDir);
  assert.deepEqual(directories, [remoteDir]);
  assert.deepEqual(inspectRemoteListing({
    first,
    stdout: secondOutput(paths, [[row('-rw-r--r--', 'one.bin')]]),
    stderr: '', code: 0, direction: 'pull', remoteDir: configured, directories
  }), { state: 'nonempty', regularFiles: 1 });
});

test('captured relative find and cls output stays anchored to its configured remote root', () => {
  const relativeRoot = '../../downloads/A';
  const paths = [
    '../../downloads/A/',
    '../../downloads/A/.hidden',
    '../../downloads/A/one.bin',
    '../../downloads/A/sub/',
    '../../downloads/A/sub/two.txt'
  ];
  const first = parseRemoteListingProbe({
    stdout: firstOutput(paths), stderr: '', code: 0, direction: 'pull', remoteDir: relativeRoot
  });
  const directories = remoteListingDirectories(first.entries, relativeRoot);

  assert.deepEqual(directories, [relativeRoot, `${relativeRoot}/sub`]);
  assert.deepEqual(inspectRemoteListing({
    first,
    stdout: secondOutput(paths, [
      [
        'drwxr-xr-x    3 tester   tester       4096 Dec  1 17:42 ../../downloads/A/./',
        'drwxr-xr-x    3 tester   tester       4096 Dec  1 17:42 ../../downloads/A/../',
        '-rw-r--r--    1 tester   tester         12 Dec  1 17:42 ../../downloads/A/.hidden',
        '-rw-r--r--    1 tester   tester      40000 Dec  1 17:42 ../../downloads/A/one.bin',
        'drwxr-xr-x    2 tester   tester       4096 Dec  1 17:42 ../../downloads/A/sub/'
      ],
      [
        'drwxr-xr-x    2 tester   tester       4096 Dec  1 17:42 ../../downloads/A/sub/./',
        'drwxr-xr-x    3 tester   tester       4096 Dec  1 17:42 ../../downloads/A/sub/../',
        '-rw-r--r--    1 tester   tester       2048 Dec  1 17:42 ../../downloads/A/sub/two.txt'
      ]
    ]),
    stderr: '', code: 0, direction: 'pull', remoteDir: relativeRoot, directories
  }), { state: 'nonempty', regularFiles: 2 });
  assert.equal(parseFindEntries([
    `${relativeRoot}/`, `${relativeRoot}/../outside.txt`
  ], relativeRoot).state, 'ambiguous');
});

test('dotfiles, symlinks and empty directories alone make a stable listing empty', () => {
  const paths = ['/downloads/A/', '/downloads/A/.hidden', '/downloads/A/empty/', '/downloads/A/link'];
  const first = probe(paths);

  assert.deepEqual(inspect(first, paths, [
    [row('-rw-r--r--', '.hidden'), row('drwxr-xr-x', 'empty'), row('lrwxrwxrwx', 'link@ -> /somewhere')]
  ]), { state: 'empty', regularFiles: 0 });
});

test('a recursive find cannot count files below a symlink as remote regular files', () => {
  const paths = ['/downloads/A/', '/downloads/A/link', '/downloads/A/link/inside.txt'];
  const first = probe(paths);
  const result = inspect(first, paths, [
    [row('lrwxrwxrwx', 'link@ -> /outside')],
    [row('-rw-r--r--', 'inside.txt', 10, '/downloads/A/link')]
  ]);

  assert.deepEqual(result, {
    state: 'ambiguous', error: 'The remote listing contained a child under a non-directory entry.'
  });
});

test('a path listing that becomes empty on the second read is ambiguous', () => {
  const first = probe(['/downloads/A/', '/downloads/A/one.bin']);
  const result = inspect(first, ['/downloads/A/', '/downloads/A/empty/'], [
    [row('-rw-r--r--', 'one.bin'), row('drwxr-xr-x', 'empty')]
  ]);

  assert.deepEqual(result, { state: 'ambiguous', error: 'The remote listing changed between reads.' });
});

test('a stable path that changes from file to directory between reads is ambiguous', () => {
  const first = probe(['/downloads/A/', '/downloads/A/same-name']);
  const result = inspect(first, ['/downloads/A/', '/downloads/A/same-name/'], [
    [row('drwxr-xr-x', 'same-name')]
  ]);

  assert.deepEqual(result, { state: 'ambiguous', error: 'The remote listing changed between reads.' });
});

test('the final metadata type must agree with the verified directory signal', () => {
  const paths = ['/downloads/A/', '/downloads/A/same-name'];
  const first = probe(paths);
  const result = inspect(first, paths, [[row('drwxr-xr-x', 'same-name')]]);

  assert.deepEqual(result, { state: 'ambiguous', error: 'The remote metadata type did not match the verified path.' });
});

test('an unrecognized long-listing line fails closed', () => {
  const paths = ['/downloads/A/', '/downloads/A/one.bin'];
  const first = probe(paths);

  assert.equal(inspect(first, paths, [['unexpected listing format']]).state, 'ambiguous');
});

test('metadata must cover every path found by the recursive scan', () => {
  const paths = ['/downloads/A/', '/downloads/A/one.bin'];
  const first = probe(paths);

  assert.equal(inspect(first, paths, [[]]).state, 'ambiguous');
});

test('a failed first listing is not treated as empty', () => {
  const result = probe([], { failed: true, stderr: 'Access failed: Permission denied' });

  assert.equal(result.state, 'failed');
  assert.match(result.error, /Permission denied/);
});

test('a probe without a numeric zero exit code cannot authorize a destructive run', () => {
  const paths = ['/downloads/A/', '/downloads/A/one.bin'];
  const result = probe(paths, { code: null });

  assert.equal(result.state, 'failed');
  assert.match(result.error, /exited with code null/);
});

test('a listing error on stderr blocks even when both markers and exit status look successful', () => {
  const paths = ['/downloads/A/', '/downloads/A/one.bin'];
  const first = probe(paths, { stderr: 'find: Access failed: Permission denied (/downloads/A/hidden)' });

  assert.equal(first.state, 'failed');
  assert.match(first.error, /Permission denied/);

  const healthyFirst = probe(paths);
  const verified = inspect(healthyFirst, paths, [[row('-rw-r--r--', 'one.bin')]], {
    stderr: 'find: Access failed: Permission denied (/downloads/A/hidden)'
  });
  assert.equal(verified.state, 'failed');
});

test('only a push destination missing on both uncached reads is accepted as empty', () => {
  const first = probe([], {
    failed: true,
    direction: 'push',
    stderr: 'find: Access failed: No such file (/downloads/A)'
  });
  const result = inspect(first, [], [], {
    direction: 'push',
    failed: true,
    stderr: 'find: Access failed: No such file (/downloads/A)'
  });

  assert.deepEqual(first, {
    state: 'missing',
    entries: [],
    remoteDir,
    stderr: 'find: Access failed: No such file (/downloads/A)'
  });
  assert.deepEqual(result, { state: 'empty', missing: true, regularFiles: 0 });
  assert.equal(inspect(first, [], [], { direction: 'pull', failed: true, stderr: 'No such file or directory' }).state, 'failed');
});

test('a missing push exception requires an exact configured path on both reads', () => {
  const wrongFirstPath = parseRemoteListingProbe({
    stdout: firstOutput([], { failed: true }),
    stderr: 'find: Access failed: No such file (/downloads/A-extra)',
    code: 0,
    direction: 'push',
    remoteDir
  });
  assert.equal(wrongFirstPath.state, 'failed');

  const exactFirst = probe([], {
    failed: true,
    direction: 'push',
    stderr: 'find: Access failed: No such file (/downloads/A)'
  });
  const wrongSecondPath = inspect(exactFirst, [], [], {
    direction: 'push',
    failed: true,
    stderr: 'find: Access failed: No such file (/downloads/A-extra)'
  });
  assert.equal(wrongSecondPath.state, 'failed');
});

test('a missing push destination is not accepted when output contains a partial listing', () => {
  const stdout = firstOutput(['/downloads/A/'], { failed: true });
  const result = parseRemoteListingProbe({
    stdout,
    stderr: 'find: Access failed: No such file (/downloads/A)',
    code: 0,
    direction: 'push',
    remoteDir
  });

  assert.equal(result.state, 'failed');
});

test('a missing push destination still requires a numeric zero exit on both reads', () => {
  const first = probe([], {
    failed: true,
    direction: 'push',
    stderr: 'find: Access failed: No such file (/downloads/A)'
  });
  const result = inspect(first, [], [], {
    direction: 'push',
    failed: true,
    stderr: 'find: Access failed: No such file (/downloads/A)',
    code: null
  });

  assert.equal(result.state, 'failed');
});

test('a missing first read followed by an existing destination is ambiguous', () => {
  const first = probe([], {
    failed: true,
    direction: 'push',
    stderr: 'No such file or directory'
  });
  const result = inspect(first, ['/downloads/A/', '/downloads/A/one.bin'], [
    [row('-rw-r--r--', 'one.bin')]
  ], { direction: 'push' });

  assert.equal(result.state, 'ambiguous');
});

test('a failed directory metadata listing blocks the destructive run', () => {
  const paths = ['/downloads/A/', '/downloads/A/one.bin'];
  const first = probe(paths);
  const result = inspect(first, paths, [[]], {
    failedMetadata: [0],
    stderr: 'Access failed: Permission denied'
  });

  assert.equal(result.state, 'failed');
});

// A timed-out pre-check says how far it got, so a hung login and a large tree
// that needed more time no longer read the same.
test('pre-check progress with nothing listed reads as a login that never answered', () => {
  const progress = preCheckProgress({ probe: 'first', stdout: `${M.firstStart}\n` });
  assert.equal(progress.entries, 0);
  assert.equal(progress.loggedIn, false);
  assert.equal(
    describePreCheckTimeout({ reason: 'idle', idleMs: 60000, totalMs: 61000, progress, stderr: '' }),
    'Remote listing pre-check timed out: no response for 60s during the first listing; nothing listed yet, so the login or the first folder never answered.'
  );
});

test('pre-check progress counts entries and folder details in the verification probe', () => {
  const stdout = [
    M.secondStart, '/data/a/', '/data/a/1.mkv', '/data/b/', '/data/b/2.mkv', M.secondEnd,
    M.metadataStart(0), '-rw-r--r-- 1 u g 1 Jan 1 00:00 1.mkv', M.metadataEnd(0),
    M.metadataStart(1)
  ].join('\n');
  const progress = preCheckProgress({ probe: 'verify', stdout, directoryCount: 3 });
  assert.equal(progress.entries, 5);
  assert.equal(progress.loggedIn, true);
  assert.equal(progress.stage, 'reading folder details (1 of 3 folders done)');
  assert.equal(
    describePreCheckTimeout({ reason: 'total', idleMs: 60000, totalMs: 15 * 60 * 1000, progress, stderr: 'line one\nmirror: Fatal error: max-retries exceeded\n' }),
    'Remote listing pre-check timed out: still listing after 15 min during reading folder details (1 of 3 folders done); 5 entries listed so far. lftp said: line one / mirror: Fatal error: max-retries exceeded'
  );
});

test('pre-check progress before any folder details is the verification listing', () => {
  const progress = preCheckProgress({ probe: 'verify', stdout: `${M.secondStart}\n/data/\n`, directoryCount: 1 });
  assert.equal(progress.stage, 'the verification listing');
  assert.equal(progress.entries, 1);
});
