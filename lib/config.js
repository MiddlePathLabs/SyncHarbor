'use strict';
// The config store (finding A34): config.json is read once, at start,
// migrated once and kept in memory for the process's lifetime. getConfig()
// used to re-read and re-parse the file on every call - one /api/status
// request did it about seven times - and could rewrite it from inside a
// getter whenever it decided a migration was due. getConfig() now returns
// the cached object deep-frozen, so under strict mode a caller that tries to
// change it in place throws instead of quietly corrupting the cache; the
// endpoints that edit the config clone it first and save the clone.
//
// saveConfig() is atomic: a private temp file in the same directory, an
// fsync, a rename over the old file and an fsync of the directory, so a
// failure between the write and the rename leaves the previous file intact.
//
// A config.json that does not parse is a startup error naming the path and
// the parse message. The old code fell back to defaultConfig, which has no
// sessionSecret, so sign-in threw on an HMAC with an undefined key and the
// next call read the file again - a broken config was invisible.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Freezes value and everything under it. The config is plain JSON data, so
// the recursion bottoms out; the isFrozen check makes revisiting an already
// frozen object (a shared reference, or a cycle should one ever appear) a
// no-op instead of infinite recursion.
function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

// The durable half of an atomic save. mode 0600 twice - at creation and by
// chmod - because the mode option is masked by the process umask and this
// file holds every password and secret (see the 0600 rationale in
// server.js). The directory fsync is what persists the rename itself; where
// a filesystem refuses it (Windows cannot fsync a directory) it stays best
// effort.
function writeConfigFile(configFile, config) {
  const data = JSON.stringify(config, null, 2);
  const tmp = `${configFile}.tmp-${process.pid}`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, configFile);
  let dirFd = null;
  try {
    dirFd = fs.openSync(path.dirname(configFile), 'r');
    fs.fsyncSync(dirFd);
  } catch (err) {
    // Best effort: some platforms and filesystems cannot fsync a directory.
  } finally {
    if (dirFd !== null) {
      try { fs.closeSync(dirFd); } catch (err) { /* nothing left to do */ }
    }
  }
}

// Reads the file, applies the legacy-to-profiles migration once and freezes
// the result. `defaults` is merged under what the file holds, exactly as the
// old getConfig() did on every call; the clone detaches the defaults' nested
// objects (throttleScheduleDays and friends) so freezing the cache cannot
// freeze the caller's template with it.
//
// `initialConfig`, when given, is cached and persisted instead of the file's
// content: it is what server.js hands the store when the boot migration
// (lib/migrate.js) has translated an old config.json to connections and jobs,
// so the translated shape reaches the disk through this store's one atomic
// write path rather than a second one beside it.
function createConfigStore({ configFile, defaults, initialConfig }) {
  let cached = null;

  function load() {
    const fromInitial = initialConfig != null;
    let parsed;

    if (fromInitial) {
      parsed = initialConfig;
    } else {
      let data;
      try {
        data = fs.readFileSync(configFile, 'utf8');
      } catch (err) {
        if (err.code === 'ENOENT') {
          // The app creates the file before the store is made, so this only
          // covers a store built over a missing file: serve the defaults, the
          // way the old per-call getConfig() did for the requests until the
          // file appeared.
          cached = deepFreeze(structuredClone(defaults));
          return;
        }
        throw new Error(`Could not read the config file ${configFile}: ${err.message}`);
      }

      try {
        parsed = JSON.parse(data);
      } catch (err) {
        throw new Error(`Could not parse the config file ${configFile}: ${err.message}`);
      }
    }

    // An initialConfig always needs one write to become the file, whatever
    // else below flags as migrated.
    let migrated = fromInitial;
    const merged = structuredClone({ ...defaults, ...parsed });

    if (parsed.remoteDir) {
      if (!parsed.remotePushDir) {
        merged.remotePushDir = parsed.remoteDir;
        migrated = true;
      }
      if (!parsed.remotePullDir) {
        merged.remotePullDir = parsed.remoteDir;
        migrated = true;
      }
    }
    if (parsed.localDir) {
      if (!parsed.localPushDir) {
        merged.localPushDir = parsed.localDir;
        migrated = true;
      }
      if (!parsed.localPullDir) {
        merged.localPullDir = parsed.localDir;
        migrated = true;
      }
    }
    if (!parsed.sessionSecret) {
      merged.sessionSecret = crypto.randomBytes(32).toString('hex');
      migrated = true;
    }

    // A config that already holds connections is in the schema of 2.1 and is
    // not touched here; the profiles branch below is the older layout's step.
    if (!Array.isArray(parsed.connections) &&
        (!merged.profiles || !Array.isArray(merged.profiles) || merged.profiles.length === 0)) {
      const defaultProfile = {
        id: 'default',
        name: 'Default Connection',
        host: parsed.host || '',
        port: parsed.port || '22',
        login: parsed.login || '',
        pass: parsed.pass || '',
        localPushDir: parsed.localPushDir || '/local-push',
        remotePullDir: parsed.remotePullDir || '/remote-pull',
        remotePushDir: parsed.remotePushDir || '/remote-push',
        localPullDir: parsed.localPullDir || '/local-pull',
        nfile: parsed.nfile || '2',
        nsegment: parsed.nsegment || '16',
        minchunk: parsed.minchunk || '1',
        pushEnabled: parsed.pushEnabled !== undefined ? parsed.pushEnabled : true,
        pushCronEnabled: !!parsed.pushCronEnabled,
        pushCronSchedule: parsed.pushCronSchedule || '0 * * * *',
        pushWatchEnabled: !!parsed.pushWatchEnabled,
        pullEnabled: parsed.pullEnabled !== undefined ? parsed.pullEnabled : true,
        pullCronEnabled: !!parsed.pullCronEnabled,
        pullCronSchedule: parsed.pullCronSchedule || '0 * * * *',
        throttleEnabled: !!parsed.throttleEnabled,
        throttleDownloadLimit: parsed.throttleDownloadLimit || 1024,
        throttleUploadLimit: parsed.throttleUploadLimit || 512,
        throttleScheduleStart: parsed.throttleScheduleStart || '09:00',
        throttleScheduleEnd: parsed.throttleScheduleEnd || '17:00',
        throttleScheduleDays: parsed.throttleScheduleDays || [1, 2, 3, 4, 5],
        excludePatterns: parsed.excludePatterns || '',
        includePatterns: parsed.includePatterns || '',
        syncDelete: !!parsed.syncDelete,
        syncDryRun: !!parsed.syncDryRun,
        syncOnlyMissing: !!parsed.syncOnlyMissing
      };
      merged.profiles = [defaultProfile];
      merged.activeProfileId = 'default';

      // Clean up old flat fields from root level of config file
      const cleanRootFields = [
        'host', 'port', 'login', 'pass', 'localPushDir', 'remotePullDir',
        'remotePushDir', 'localPullDir', 'nfile', 'nsegment', 'minchunk',
        'pushEnabled', 'pushCronEnabled', 'pushCronSchedule', 'pushWatchEnabled',
        'pullEnabled', 'pullCronEnabled', 'pullCronSchedule', 'throttleEnabled',
        'throttleDownloadLimit', 'throttleUploadLimit', 'throttleScheduleStart',
        'throttleScheduleEnd', 'throttleScheduleDays', 'excludePatterns',
        'includePatterns', 'syncDelete', 'syncDryRun', 'syncOnlyMissing',
        'remoteDir', 'localDir', 'cronSchedule', 'cronEnabled', 'subdirs',
        'syncMode', 'activeSubdirs'
      ];
      cleanRootFields.forEach(f => {
        delete merged[f];
      });

      migrated = true;
    }

    if (migrated) {
      try {
        writeConfigFile(configFile, merged);
        console.log(fromInitial
          ? '[Migration] Saved the migrated connections and jobs config.json'
          : '[Migration] Migrated config.json successfully to multi-profile schema');
      } catch (saveErr) {
        console.error('[Migration] Failed to save migrated config:', saveErr);
      }
    }

    cached = deepFreeze(merged);
  }

  load();

  return {
    // The frozen cache. Callers read it; the two endpoints that edit the
    // config clone it, change the clone and saveConfig() it.
    getConfig() {
      return cached;
    },
    saveConfig(config) {
      try {
        writeConfigFile(configFile, config);
      } catch (err) {
        console.error('Error saving config file:', err);
        return false;
      }
      // A private frozen copy: the object the caller handed in stays theirs.
      cached = deepFreeze(structuredClone(config));
      return true;
    }
  };
}

module.exports = { createConfigStore, deepFreeze };
