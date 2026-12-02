'use strict';
// Acceptance 14's notification half: an event a job produces is delivered
// to a channel of the connection that job runs on (decision 4), and the
// delivery reaches a real local receiver. The receiver is a plain HTTP
// server run as a container on the harness's own network, from the app
// image's own Node - no new image, no host port.
const assert = require('assert/strict');
const { test, describe } = require('../lib/runner');
const { docker } = require('../lib/docker');
const { seedPullRemote } = require('../lib/fixtures');

// One line per request the receiver got: "RECV <method> <url> <body>".
const RECEIVER_SCRIPT = [
  "require('http').createServer(function (req, res) {",
  "  var body = '';",
  "  req.on('data', function (c) { body += c; });",
  "  req.on('end', function () {",
  "    console.log('RECV ' + req.method + ' ' + req.url + ' ' + body);",
  "    res.writeHead(200); res.end('ok');",
  "  });",
  "}).listen(8099);"
].join(' ');

describe('notifications', () => {
  test('a sync event is delivered to a local receiver, naming the job and its connection', async (h) => {
    await seedPullRemote(h);
    const receiver = h.named('receiver');
    await docker(['run', '-d', '--name', receiver, '--network', h.network, '--network-alias', 'receiver',
      '--label', `lsm-test=${h.RUN_ID}`, h.IMAGES.app, 'node', '-e', RECEIVER_SCRIPT]);
    await h.until(async () => (await docker(['exec', receiver, 'sh', '-c', 'nc -z 127.0.0.1 8099'])).code === 0,
      { timeoutMs: 30000, label: 'the notification receiver to listen' });
    const receiverLogs = async () => (await docker(['logs', receiver])).stdout;

    try {
      const app = await h.startApp();
      // A webhook channel on the job's connection, subscribed to successes.
      await app.configureJobs([app.connection({
        notifications: { channels: [{
          id: 'hook1', name: 'Local receiver', type: 'webhook', enabled: true,
          url: `http://receiver:8099/hook`, events: { syncSuccess: true }
        }] }
      })], undefined);

      const result = await app.run('p1-pull');
      assert.equal(result.lastCompleted.status, 'success');

      // The custom webhook posts {event, timestamp, ...payload}; the payload
      // names the job the run belonged to and the connection whose channel
      // carried it (decision 4).
      const line = await h.until(async () =>
        (/RECV POST \/hook (\{.*\})/.exec(await receiverLogs()) || [])[1],
      { timeoutMs: 30000, label: 'the notification to reach the local receiver' });
      const delivered = JSON.parse(line);
      assert.equal(delivered.event, 'syncSuccess');
      assert.equal(delivered.jobId, 'p1-pull');
      assert.equal(delivered.connectionId, 'p1');
      assert.equal(delivered.workflow, 'pull');
      assert.ok(delivered.bytesTransferred > 0);
      assert.ok(typeof delivered.timestamp === 'string');

      // The delivery is logged where the user reads it. Dispatch is
      // fire-and-forget, so the log line is waited for rather than expected
      // in the run's already-fetched log.
      await app.waitForLog('pull', /\[Notifications\] Sent "syncSuccess" to "Local receiver"\./);
    } finally {
      await docker(['rm', '-f', receiver]);
    }
  });

  test('the channel of another connection is not used for a job it does not run', async (h) => {
    await seedPullRemote(h);
    const receiver = h.named('receiver2');
    await docker(['run', '-d', '--name', receiver, '--network', h.network, '--network-alias', 'receiver2',
      '--label', `lsm-test=${h.RUN_ID}`, h.IMAGES.app, 'node', '-e', RECEIVER_SCRIPT]);
    await h.until(async () => (await docker(['exec', receiver, 'sh', '-c', 'nc -z 127.0.0.1 8099'])).code === 0,
      { timeoutMs: 30000, label: 'the notification receiver to listen' });
    const receiverLogs = async () => (await docker(['logs', receiver])).stdout;

    try {
      const app = await h.startApp();
      // The subscribed channel belongs to a second connection the run is not
      // on, so nothing may be delivered through it (decision 4's point:
      // dispatch used to read whichever connection was selected). The run's
      // own connection carries a channel that is not subscribed to
      // successes, so the event has somewhere not to go.
      await app.configureJobs([
        app.connection({
          notifications: { channels: [{
            id: 'quiet', name: 'Failures only', type: 'webhook', enabled: true,
            url: `http://receiver2:8099/never`, events: { syncFailure: true }
          }] }
        }),
        app.connection({
          id: 'p2', name: 'Second',
          notifications: { channels: [{
            id: 'hook2', name: 'Other connection hook', type: 'webhook', enabled: true,
            url: `http://receiver2:8099/hook`, events: { syncSuccess: true }
          }] }
        })
      ], undefined);

      const result = await app.run('p1-pull');
      assert.equal(result.lastCompleted.status, 'success');

      await h.sleep(2000);
      assert.equal((await receiverLogs()).includes('RECV POST'), false,
        'a run of connection p1 was delivered through connection p2\'s channel');
      await app.waitForLog('pull', /\[Notifications\] Event "syncSuccess" fired, but no enabled channel is subscribed to it\./);
    } finally {
      await docker(['rm', '-f', receiver]);
    }
  });
});
