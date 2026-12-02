'use strict';
// Each connection's SSH material: its own private key and its own
// known_hosts, under /config/ssh/<connection>/ (finding A27). The global key
// and global known_hosts this replaces meant one identity for every server a
// user had, `StrictHostKeyChecking=accept-new` trusting whoever answered
// first, and - for a password login, which ran lftp's default `ssh -a -x`
// with ssh's own defaults - a host key accepted on sight into
// /root/.ssh/known_hosts, inside the container's writable layer, so a changed
// key was accepted again after every container restart.
//
// What replaces it:
//
// - A host key is confirmed once. `probe` asks the server what it presents
//   (ssh-keyscan) and compares it with the connection's known_hosts: nothing
//   stored is `unknown`, and a key of the same type with a different value is
//   `changed`. `confirm` writes the presented keys the user was shown into
//   /config/ssh/<connection>/known_hosts.
// - Every script pins the connection's known_hosts with
//   `StrictHostKeyChecking=yes` (lib/lftp-script.js's hostKeyOptions), key and
//   password logins alike, so ssh itself refuses an unconfirmed or changed key
//   even if the app's own check were bypassed - and `sftp:auto-confirm` has no
//   host-key question left to answer.
// - The copies ssh actually reads stay off the /config share on the hot path
//   (the reason the global key was copied to /tmp in the first place): the
//   files under <runtime dir>/conn/<connection>/ are refreshed here, at boot,
//   after a key is generated and after a host key is confirmed.
//
// The pure half (parsing known_hosts, matching an endpoint, computing a
// fingerprint) is exported so the unit tests can pin it without a server.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

// The directory a connection's material lives in. A connection id comes from
// the client, so it is never used as a path component as it stands: anything
// outside [A-Za-z0-9._-] becomes '_', a name that had to be changed (or one
// that is empty, '.' or '..') gets a short hash of the original appended, so
// two ids cannot land on one directory.
function connectionDirName(connectionId) {
  const id = connectionId === undefined || connectionId === null ? '' : String(connectionId);
  const safe = id.replace(/[^A-Za-z0-9._-]/g, '_');
  const usable = safe !== '' && safe !== '.' && safe !== '..' && !/^\.+$/.test(safe);
  if (usable && safe === id) return safe;
  const suffix = crypto.createHash('sha256').update(id).digest('hex').slice(0, 8);
  return `${safe.slice(0, 40) || 'connection'}-${suffix}`;
}

// OpenSSH's SHA256 fingerprint: base64 of the SHA256 of the key blob, without
// the trailing padding.
function fingerprintOf(keyB64) {
  const digest = crypto.createHash('sha256').update(Buffer.from(String(keyB64), 'base64')).digest('base64');
  return `SHA256:${digest.replace(/=+$/, '')}`;
}

// The host field ssh looks a host up under in known_hosts: the bare name on
// the default port, [host]:port otherwise - the same form ssh-keyscan writes.
function hostFieldFor(host, port) {
  const p = parseInt(port, 10) || 22;
  const h = String(host === undefined || host === null ? '' : host);
  return p === 22 ? h : `[${h}]:${p}`;
}

const KEY_TYPES = /^(ssh-|ecdsa-|sk-|rsa-|webauthn-)/;
const KEY_BLOB = /^[A-Za-z0-9+/]+={0,2}$/;

// The entries of a known_hosts file: one per line, its host field (a comma
// list), its key type and its key. Comment and blank lines are skipped, and so
// is anything that is not a plain "host type key" line - hashed host names
// (which this app never writes) and marker lines included.
function parseKnownHosts(text) {
  const entries = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('@')) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 3) continue;
    const [hostsField, keyType, keyB64] = parts;
    if (!KEY_TYPES.test(keyType) || !KEY_BLOB.test(keyB64)) continue;
    entries.push({ hosts: hostsField.split(','), hostField: hostsField, keyType, keyB64, line });
  }
  return entries;
}

// The stored entries that answer for one endpoint.
function entriesForEndpoint(entries, host, port) {
  const field = hostFieldFor(host, port);
  return entries.filter((entry) => entry.hosts.includes(field));
}

// Compares what a server presents with what is stored for that endpoint.
// `changed` when a stored key of a type the server still offers differs;
// `confirmed` when the server's keys were all stored and match (a key type
// stored but no longer offered is no verdict - the server may have retired
// it); `unknown` otherwise, which is the first contact.
function evaluateKnownHosts({ storedText, host, port, presented }) {
  const stored = entriesForEndpoint(parseKnownHosts(storedText), host, port);
  const presentedEntries = presented || [];
  const storedByType = new Map(stored.map((entry) => [entry.keyType, entry]));
  const presentedByType = new Map(presentedEntries.map((entry) => [entry.keyType, entry]));
  const changedTypes = [];
  const unknownTypes = [];
  let matched = 0;
  for (const [keyType, entry] of presentedByType) {
    const known = storedByType.get(keyType);
    if (!known) {
      unknownTypes.push(keyType);
    } else if (known.keyB64 !== entry.keyB64) {
      changedTypes.push(keyType);
    } else {
      matched++;
    }
  }
  const withFingerprints = (list) => list.map((entry) => ({
    keyType: entry.keyType,
    fingerprint: fingerprintOf(entry.keyB64),
    hostField: entry.hosts[0]
  }));
  const state = changedTypes.length ? 'changed' : (matched > 0 ? 'confirmed' : 'unknown');
  return {
    state,
    host,
    port: parseInt(port, 10) || 22,
    hostField: hostFieldFor(host, port),
    stored: withFingerprints(stored),
    presented: withFingerprints(presentedEntries),
    // For the one test and the UI that want to say what differs, not the keys.
    changedTypes,
    unknownTypes
  };
}

// Writes a file only its owner may read, replacing it atomically so ssh never
// reads a half-written key.
function writePrivateFile(file, content) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return '';
    throw err;
  }
}

function createSsh(options = {}) {
  const configDir = options.configDir;
  const runtimeDir = options.runtimeDir;
  const scanTimeoutMs = options.scanTimeoutMs || 10000;
  const log = options.log || console;
  const connectionsRoot = path.join(configDir, 'ssh');
  const runtimeRoot = path.join(runtimeDir, 'conn');
  const states = new Map();

  function configPathsFor(connectionId) {
    const dir = path.join(connectionsRoot, connectionDirName(connectionId));
    return {
      dir,
      key: path.join(dir, 'id_rsa'),
      publicKey: path.join(dir, 'id_rsa.pub'),
      knownHosts: path.join(dir, 'known_hosts')
    };
  }

  function runtimePathsFor(connectionId) {
    const dir = path.join(runtimeRoot, connectionDirName(connectionId));
    return {
      dir,
      key: path.join(dir, 'id_rsa'),
      knownHosts: path.join(dir, 'known_hosts')
    };
  }

  // Copies the connection's own files into the container's filesystem and
  // returns what the scripts read: the runtime key (when there is one) and the
  // runtime known_hosts. A failure leaves the /config paths in place, which is
  // slower but still correct.
  function refresh(connectionId) {
    const configPaths = configPathsFor(connectionId);
    const runtimePaths = runtimePathsFor(connectionId);
    let hasKey = false;
    let keyPath = configPaths.key;
    let knownHosts = configPaths.knownHosts;
    try {
      fs.mkdirSync(runtimeRoot, { recursive: true, mode: 0o700 });
      fs.mkdirSync(runtimePaths.dir, { recursive: true, mode: 0o700 });
      fs.chmodSync(runtimePaths.dir, 0o700);
      if (fs.existsSync(configPaths.key)) {
        writePrivateFile(runtimePaths.key, fs.readFileSync(configPaths.key));
        hasKey = true;
        keyPath = runtimePaths.key;
      } else {
        fs.rmSync(runtimePaths.key, { force: true });
      }
      // Always written, empty included: ssh wants the file it is told to read
      // to exist, and an empty one is a connection that has confirmed nothing.
      writePrivateFile(runtimePaths.knownHosts, readText(configPaths.knownHosts));
      knownHosts = runtimePaths.knownHosts;
    } catch (err) {
      hasKey = fs.existsSync(configPaths.key);
      log.error(`[SSH] Could not copy the SSH files of connection ${connectionId} to ${runtimeDir} (${err.message}); ssh will read them from /config.`);
    }
    const state = { connectionId, configPaths, hasKey, keyPath, knownHosts };
    states.set(connectionId, state);
    return state;
  }

  // The connection's state, refreshed the first time it is asked for and
  // whenever the files behind it change.
  function stateFor(connectionId) {
    const cached = states.get(connectionId);
    if (cached) return cached;
    return refresh(connectionId);
  }

  function refreshAll(connections) {
    for (const connection of connections || []) {
      if (connection && connection.id !== undefined && connection.id !== null) refresh(connection.id);
    }
  }

  // The one-time carrying over of the single key and known_hosts an install
  // had before 4.1: every connection made from a profile gets its own copy, so
  // nothing has to be authorized again and no host has to be confirmed again.
  // A connection whose files already exist is left alone, and a marker file
  // records that the hand-out has happened, so a connection added later starts
  // with no key and no trusted host - a new connection does not inherit the
  // trust another one earned.
  function migrateGlobalMaterial(connections) {
    const globalKey = path.join(configDir, 'id_rsa');
    const globalPublicKey = path.join(configDir, 'id_rsa.pub');
    const globalKnownHosts = path.join(configDir, 'known_hosts');
    const marker = path.join(connectionsRoot, '.global-migrated');
    const sources = [globalKey, globalPublicKey, globalKnownHosts];
    if (!sources.some((file) => fs.existsSync(file))) return 0;
    if (fs.existsSync(marker)) return 0;
    let copied = 0;
    for (const connection of connections || []) {
      if (!connection || connection.id === undefined || connection.id === null) continue;
      const paths = configPathsFor(connection.id);
      try {
        fs.mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
        fs.chmodSync(paths.dir, 0o700);
        let copy = false;
        for (const [source, target, mode] of [[globalKey, paths.key, 0o600], [globalPublicKey, paths.publicKey, 0o644], [globalKnownHosts, paths.knownHosts, 0o600]]) {
          if (!fs.existsSync(source) || fs.existsSync(target)) continue;
          fs.copyFileSync(source, target);
          fs.chmodSync(target, mode);
          copy = true;
        }
        if (copy) copied++;
      } catch (err) {
        log.error(`[SSH] Could not copy the global SSH material to connection ${connection.id}: ${err.message}`);
      }
    }
    if (copied) {
      try {
        fs.writeFileSync(marker, `Copied to ${copied} connection(s) at ${new Date().toISOString()}.\n`, { mode: 0o600 });
      } catch (err) {
        log.error(`[SSH] Could not record the global SSH material hand-out: ${err.message}`);
      }
      log.log(`[SSH] Copied the global SSH key and known_hosts to ${copied} connection(s); each connection now keeps its own.`);
    }
    return copied;
  }

  // What the server presents. ssh-keyscan connects without authenticating, so
  // this says nothing about the password or the key - only about the host.
  function scanHostKeys(host, port) {
    return new Promise((resolve, reject) => {
      if (!host) return reject(new Error('the connection has no host to ask for a host key'));
      const args = ['-T', '5', '-p', String(parseInt(port, 10) || 22), '-t', 'rsa,ecdsa,ed25519', String(host)];
      execFile('ssh-keyscan', args, { timeout: scanTimeoutMs }, (err, stdout, stderr) => {
        // ssh-keyscan exits 1 when it reached some but not all of the asked-for
        // key types, so what it printed decides, not its status.
        const entries = parseKnownHosts(stdout).filter((entry) => entry.hosts.includes(hostFieldFor(host, port)));
        if (entries.length) return resolve(entries);
        const detail = (stderr || '').trim() || (err && err.message) || 'no host key was offered';
        reject(new Error(`could not read the host key of ${hostFieldFor(host, port)}: ${detail}`));
      });
    });
  }

  // Nothing stored (unknown), a key that differs (changed), or the stored key.
  // A server that cannot be reached at all is `error`: the caller decides
  // whether that is a refused run (a definite answer) or a connection problem
  // the run's own attempt should report.
  async function checkHostKey(connectionId, host, port) {
    const paths = configPathsFor(connectionId);
    let presented;
    try {
      presented = await scanHostKeys(host, port);
    } catch (err) {
      return {
        state: 'error',
        host,
        port: parseInt(port, 10) || 22,
        hostField: hostFieldFor(host, port),
        stored: [],
        presented: [],
        error: err.message
      };
    }
    return evaluateKnownHosts({ storedText: readText(paths.knownHosts), host, port, presented });
  }

  // Writes what the user confirmed. `fingerprints` are the ones the user was
  // shown: when the server now presents something else, nothing is written and
  // the answer says so - a confirmation cannot outlive the key it was given
  // for. Other endpoints' entries in the same file are kept.
  async function confirmHostKey(connectionId, host, port, fingerprints) {
    const paths = configPathsFor(connectionId);
    let presented;
    try {
      presented = await scanHostKeys(host, port);
    } catch (err) {
      return { ok: false, error: err.message };
    }
    if (Array.isArray(fingerprints) && fingerprints.length) {
      const shown = [...new Set(fingerprints)].sort();
      const now = [...new Set(presented.map((entry) => fingerprintOf(entry.keyB64)))].sort();
      if (shown.join(',') !== now.join(',')) {
        return { ok: false, state: 'changed', error: 'the host key changed while it was being confirmed; check the fingerprint again', presented: now };
      }
    }
    const field = hostFieldFor(host, port);
    const kept = parseKnownHosts(readText(paths.knownHosts))
      .filter((entry) => !entry.hosts.includes(field))
      .map((entry) => entry.line);
    const lines = [...kept, ...presented.map((entry) => `${entry.hostField} ${entry.keyType} ${entry.keyB64}`)];
    try {
      fs.mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
      fs.chmodSync(paths.dir, 0o700);
      writePrivateFile(paths.knownHosts, `${lines.join('\n')}\n`);
    } catch (err) {
      return { ok: false, error: `could not write the host key to ${paths.knownHosts}: ${err.message}` };
    }
    refresh(connectionId);
    return {
      ok: true,
      state: 'confirmed',
      hostField: field,
      stored: presented.map((entry) => ({ keyType: entry.keyType, fingerprint: fingerprintOf(entry.keyB64) }))
    };
  }

  function publicKeyOf(connectionId) {
    const paths = configPathsFor(connectionId);
    if (!fs.existsSync(paths.key) || !fs.existsSync(paths.publicKey)) return null;
    try {
      return fs.readFileSync(paths.publicKey, 'utf8').trim();
    } catch (err) {
      log.error(`[SSH] Could not read the public key of connection ${connectionId}: ${err.message}`);
      return null;
    }
  }

  // Generates the connection's own key-pair. Ed25519: smaller and faster than
  // RSA at equal or better strength, and supported by every OpenSSH since 6.5.
  // Still saved as id_rsa so the paths a user mounts and a backup script looks
  // for keep working; ssh reads the key type from the file.
  function generateKey(connectionId) {
    const paths = configPathsFor(connectionId);
    return new Promise((resolve, reject) => {
      try {
        fs.mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
        fs.chmodSync(paths.dir, 0o700);
      } catch (err) {
        return reject(err);
      }
      execFile('ssh-keygen', ['-t', 'ed25519', '-f', paths.key, '-N', '', '-C', 'syncharbor'], (err, stdout, stderr) => {
        if (err) return reject(new Error(err.message || stderr));
        try {
          fs.chmodSync(paths.key, 0o600);
          fs.chmodSync(paths.publicKey, 0o644);
        } catch (chmodErr) {
          log.error(`[SSH] Could not set the key permissions of connection ${connectionId}: ${chmodErr.message}`);
        }
        refresh(connectionId);
        resolve(publicKeyOf(connectionId) || '');
      });
    });
  }

  // What this connection has stored for its endpoint, without asking the
  // server: what the settings drawer shows before a check is run.
  function hostKeySummary(connectionId, host, port) {
    const paths = configPathsFor(connectionId);
    const field = hostFieldFor(host, port);
    const stored = entriesForEndpoint(parseKnownHosts(readText(paths.knownHosts)), host, port);
    return {
      host: host || '',
      port: parseInt(port, 10) || 22,
      hostField: host ? field : '',
      stored: stored.map((entry) => ({ keyType: entry.keyType, fingerprint: fingerprintOf(entry.keyB64) })),
      confirmed: !!host && stored.length > 0
    };
  }

  // ssh's own words for a host-key refusal, turned into something that says
  // what to do about it. Anything else is returned unchanged.
  function describeSshError(text, host, port) {
    const message = String(text || '');
    if (!/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|no .* host key is known/i.test(message)) {
      return message;
    }
    return `${message.trim()}\nThe host key of ${hostFieldFor(host, port)} is not confirmed, or it has changed. Check its fingerprint in the connection's settings and confirm it there.`;
  }

  return {
    connectionDirName,
    configPathsFor,
    runtimePathsFor,
    stateFor,
    refresh,
    refreshAll,
    migrateGlobalMaterial,
    scanHostKeys,
    checkHostKey,
    confirmHostKey,
    hostKeySummary,
    publicKeyOf,
    generateKey,
    describeSshError
  };
}

module.exports = {
  connectionDirName,
  fingerprintOf,
  hostFieldFor,
  parseKnownHosts,
  entriesForEndpoint,
  evaluateKnownHosts,
  createSsh
};
