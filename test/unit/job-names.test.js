'use strict';
// Job names (optional display labels): how the store normalizes one, how a
// run config keeps the job's name apart from its connection's, and how a
// notification names the job.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { normalizeJobName, jobRunConfig, JOB_NAME_MAX } = require('../../lib/migrate.js');
const { createNotify } = require('../../lib/notify.js');

test('normalizeJobName trims, flattens control characters and caps the length', () => {
  assert.equal(normalizeJobName('  Movies to NAS  '), 'Movies to NAS');
  assert.equal(normalizeJobName('two\nlines\r\tand  gaps'), 'two lines and gaps');
  assert.equal(normalizeJobName('   '), '');
  assert.equal(normalizeJobName(undefined), '');
  assert.equal(normalizeJobName(42), '');
  assert.equal(normalizeJobName('x'.repeat(200)).length, JOB_NAME_MAX);
});

test('a run config carries the job name and keeps the connection name under its own key', () => {
  const stored = {
    connections: [{ id: 'c1', name: 'Seedbox', host: 'h' }],
    jobs: [{ id: 'job_a', name: 'Movies', connectionId: 'c1' }, { id: 'job_b', connectionId: 'c1' }]
  };
  const named = jobRunConfig(stored, stored.jobs[0]);
  assert.equal(named.name, 'Movies');
  assert.equal(named.connectionName, 'Seedbox');
  const unnamed = jobRunConfig(stored, stored.jobs[1]);
  assert.equal(unnamed.name, '', 'a job without a name does not borrow the connection name');
  assert.equal(unnamed.connectionName, 'Seedbox');
});

test('a notification names a named job by its name and ID, and an unnamed one by its ID', () => {
  const config = { jobs: [{ id: 'job_a', name: 'Movies [4K]' }, { id: 'job_b' }] };
  const { buildEventContent } = createNotify({ getConfig: () => config, logLine: () => {} });
  assert.equal(buildEventContent('syncFailure', { workflow: 'pull', jobId: 'job_a' }).title,
    '❌ Download Sync Failed (job Movies 4K, job_a)');
  assert.equal(buildEventContent('syncSuccess', { workflow: 'push', jobId: 'job_b', durationSeconds: 1 }).title,
    '✅ Upload Sync Succeeded (job job_b)');
  assert.equal(buildEventContent('syncStuck', { workflow: 'pull', jobId: 'gone' }).title,
    '🛑 Download Sync Stuck (job gone)');
});
