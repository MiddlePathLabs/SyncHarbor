'use strict';
// The app builds lftp scripts by hand. This test checks that the escaping it
// applies to whatever a user typed survives a real lftp parser, with
// cmd:interactive on, under the same pty the syncs use.
//
// The pure cases for the two helpers (escapeLftpArg, sanitizeLftpHost) moved
// to test/unit/lftp-script.test.js in 1.2, when the helpers moved into
// lib/lftp-script.js and became requirable; this file keeps the case that
// needs the real lftp binary and the real SFTP server.
const assert = require('assert/strict');
const { test, describe } = require('../lib/runner');
const { docker } = require('../lib/docker');
const { escapeLftpArg, sanitizeLftpHost } = require('../../../lib/lftp-script');

// Runs one lftp script inside a throwaway app container, delivered exactly as
// sendLftpScriptToPty delivers it: written to a file and `source`d, under
// `script`. Returns the output and the names of any /tmp/pwned-* files.
async function runLftp(h, script) {
  const r = await docker(['run', '--rm', '-i', '--network', h.network, '--entrypoint', 'sh', h.IMAGES.app, '-c',
    'cat > /tmp/s.lftp; printf \'source "/tmp/s.lftp"\\n\' | script -q -e -f /dev/null -c ' +
    '"stty cols 1000 2>/dev/null; exec lftp" > /tmp/out 2>&1; ' +
    'echo "---OUT---"; cat /tmp/out; echo "---PWNED---"; ls /tmp | grep pwned || echo none'], { input: script });
  return { out: r.stdout.replace(new RegExp('testing-password', 'g'), '***'), pwned: /---PWNED---\n(.*)/s.exec(r.stdout)[1].trim() };
}

// The preamble startMainPullSync uses, pared down to what parsing depends on.
function pullPreamble(login, pass, host) {
  return `set sftp:auto-confirm yes
open -p "22" -u "${escapeLftpArg(login)},${escapeLftpArg(pass)}" sftp://"${sanitizeLftpHost(host)}"
set cmd:interactive yes
set cmd:show-status yes
set net:timeout 10
set net:max-retries 0
`;
}

describe('lftp quoting', () => {
  test('signing in with passwords full of metacharacters works and injects nothing', async (h) => {
    await h.sftp.write('/downloads/hello.txt', 'hello\n');

    // One account per row of sftp/users.txt that starts with q_.
    const users = (await h.sftp.exec("grep '^q_' /etc/lsm-test-users | cut -d: -f1")).trim().split('\n');
    assert.equal(users.length, 15, 'expected the 15 quoting accounts in sftp/users.txt');

    for (const user of users) {
      const pass = (await h.sftp.exec(`grep '^${user}:' /etc/lsm-test-users | cut -d: -f2-`)).replace(/\n$/, '');
      const r = await runLftp(h, pullPreamble(user, pass, h.SFTP.host) + 'cls -1 "/downloads"\nquit\n');

      assert.match(r.out, /hello\.txt/, `${user}: login failed or the command did not run`);
      assert.equal(r.pwned, 'none', `${user}: the password ran a command: ${r.pwned}`);
    }
  });
});
