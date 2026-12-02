'use strict';
// The smallest test runner that does the job: tests register themselves as
// the case files load, run one after another, and report TAP-style lines that
// CI can read. `pnpm test` is the only consumer, so there is no filtering
// machinery beyond LSM_TEST_ONLY=<substring of the name> and LSM_TEST_FAST=1,
// which leaves out the tests marked slow.
const registry = [];
let prefix = '';

// A test that uses the NFS export. Every worker's NFS server runs in the
// docker host's one kernel, and on a Linux host a second one does not come
// up while another is serving, so the parallel runner never runs two suites
// with NFS tests at once. Read from the test's own code (h.nfs, nfsOrSkip)
// so a new NFS test cannot forget to say so; `{ nfs: true }` also works.
const usesNfs = (fn) => /\bh\.nfs\b|\bnfsOrSkip\b/.test(String(fn));

function test(name, fn, opts = {}) {
  registry.push({
    name: prefix ? `${prefix} ${name}` : name, fn, suite: prefix,
    slow: !!opts.slow, nfs: opts.nfs !== undefined ? !!opts.nfs : usesNfs(fn)
  });
}

// Groups tests under a heading. Purely for the report's readability.
function describe(title, define) {
  const outer = prefix;
  prefix = outer ? `${outer} / ${title}` : title;
  define();
  prefix = outer;
}

module.exports = { test, describe, registry };
