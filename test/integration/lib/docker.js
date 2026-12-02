'use strict';
// Thin promise wrapper over the docker CLI. No socket library and no
// dependencies: the CLI is what every developer machine and CI runner already
// has, and it behaves the same on Windows, macOS and Linux.
const { spawn } = require('child_process');

// Runs `docker <args>` and resolves { code, stdout, stderr }. It does not throw
// on a non-zero exit; callers decide what a code means. `input` is piped to
// stdin, which is also how files reach containers without bind mounts, so the
// ownership and modes they get inside the container are the real ones.
function docker(args, { input, timeoutMs = 300000 } = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn('docker', args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const stdout = [];
    const stderr = [];
    let done = false;
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      proc.kill();
      finish(reject, new Error(`docker ${args.join(' ')}: no result after ${timeoutMs} ms`));
    }, timeoutMs);
    proc.stdout.on('data', (d) => stdout.push(d));
    proc.stderr.on('data', (d) => stderr.push(d));
    proc.on('error', (err) => finish(reject, err));
    proc.on('close', (code) => finish(resolve, {
      code,
      stdout: Buffer.concat(stdout).toString('utf8'),
      stderr: Buffer.concat(stderr).toString('utf8')
    }));
    proc.stdin.on('error', () => { /* process exited before reading all input */ });
    if (input !== undefined) proc.stdin.end(input);
    else proc.stdin.end();
  });
}

// docker() for calls that must succeed; anything else is a harness bug or an
// environment problem, so it throws with the CLI's own stderr attached.
async function dockerOk(args, opts) {
  const r = await docker(args, opts);
  if (r.code !== 0) {
    throw new Error(`docker ${args.join(' ')} exited ${r.code}\n${r.stderr.trim()}`);
  }
  return r.stdout;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

module.exports = { docker, dockerOk, sleep };
