#!/bin/sh
set -eu

fail() {
  printf '%s\n' "$*" >&2
  exit 1
}

PUID=${PUID:-99}
PGID=${PGID:-100}
UMASK=${UMASK:-002}
CONFIG_DIR=${CONFIG_DIR:-/config}
SSH_RUNTIME_DIR=${SSH_RUNTIME_DIR:-/tmp/lftp}
export PUID PGID UMASK CONFIG_DIR SSH_RUNTIME_DIR

case "$PUID" in
  ''|*[!0-9]*) fail 'PUID must be a non-negative numeric ID.' ;;
esac
case "$PGID" in
  ''|*[!0-9]*) fail 'PGID must be a non-negative numeric ID.' ;;
esac
PUID=$(printf '%s' "$PUID" | sed 's/^0*//')
PGID=$(printf '%s' "$PGID" | sed 's/^0*//')
PUID=${PUID:-0}
PGID=${PGID:-0}

case "$UMASK" in
  [0-7][0-7][0-7]|0[0-7][0-7][0-7]) ;;
  *) fail 'UMASK must be three or four octal digits.' ;;
esac
umask "$UMASK" || fail "Invalid UMASK: $UMASK"

case "$CONFIG_DIR" in
  /*) ;;
  *) fail 'CONFIG_DIR must be an absolute path.' ;;
esac
case "$SSH_RUNTIME_DIR" in
  /*) ;;
  *) fail 'SSH_RUNTIME_DIR must be an absolute path.' ;;
esac
case "$SSH_RUNTIME_DIR" in
  *:*) fail 'SSH_RUNTIME_DIR cannot contain a colon.' ;;
esac

CONFIG_DIR=$(node -e 'process.stdout.write(require("path").resolve(process.env.CONFIG_DIR))') ||
  fail 'Cannot normalize CONFIG_DIR.'
SSH_RUNTIME_DIR=$(node -e 'process.stdout.write(require("path").resolve(process.env.SSH_RUNTIME_DIR))') ||
  fail 'Cannot normalize SSH_RUNTIME_DIR.'

case "$CONFIG_DIR" in
  /) fail 'CONFIG_DIR may not be the filesystem root.' ;;
esac
case "$SSH_RUNTIME_DIR" in
  /|/tmp|/config|/run|/etc|/root|/home|/app)
    fail 'SSH_RUNTIME_DIR must name a dedicated directory.' ;;
esac

if ! node -e '
  const fs = require("fs");
  const path = require("path");
  const config = process.env.CONFIG_DIR;
  const runtime = process.env.SSH_RUNTIME_DIR;
  const contains = (parent, child) => parent === path.parse(parent).root
    ? child.startsWith(parent)
    : child.startsWith(parent + path.sep);
  if (config === runtime || contains(config, runtime) || contains(runtime, config)) process.exit(1);
  for (const target of [config, runtime]) {
    let current = path.parse(target).root;
    for (const part of target.slice(current.length).split(path.sep).filter(Boolean)) {
      current = path.join(current, part);
      try {
        if (fs.lstatSync(current).isSymbolicLink()) process.exit(2);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
  }
'; then
  fail 'CONFIG_DIR and SSH_RUNTIME_DIR must be separate paths without symlink components.'
fi

check_config_access() {
  check_uid=$(id -u)
  check_gid=$(id -g)
  if [ ! -d "$CONFIG_DIR" ]; then
    printf 'Cannot use %s: it is not a directory.\n' "$CONFIG_DIR" >&2
    return 1
  fi

  for name in config.json history.json history.jsonl runs-in-flight.json \
    push-sync.log pull-sync.log id_rsa id_rsa.pub known_hosts; do
    file="$CONFIG_DIR/$name"
    if [ -L "$file" ]; then
      printf 'Refusing to use %s because it is a symlink.\n' "$file" >&2
      return 1
    fi
    if [ -e "$file" ] || [ -L "$file" ]; then
      if [ ! -r "$file" ]; then
        printf 'Cannot read %s as %s:%s.\n' "$file" "$check_uid" "$check_gid" >&2
        return 1
      fi
    fi
  done

  for name in config.json history.jsonl runs-in-flight.json push-sync.log pull-sync.log; do
    file="$CONFIG_DIR/$name"
    if [ -e "$file" ] && [ ! -w "$file" ]; then
      printf 'Cannot write %s as %s:%s.\n' "$file" "$check_uid" "$check_gid" >&2
      return 1
    fi
  done

  if ! probe=$(mktemp "$CONFIG_DIR/.syncharbor-write-test.XXXXXX"); then
    printf 'Cannot write to %s as %s:%s.\n' "$CONFIG_DIR" "$check_uid" "$check_gid" >&2
    return 1
  fi
  if ! rm -f "$probe"; then
    printf 'Cannot remove the startup check file from %s as %s:%s.\n' \
      "$CONFIG_DIR" "$check_uid" "$check_gid" >&2
    return 1
  fi
}

if [ "${1-}" = '--check-config' ]; then
  check_config_access
  exit $?
fi

if [ "$(id -u)" -eq 0 ]; then
  ROOT_START=1
  TARGET_UID=$PUID
  TARGET_GID=$PGID
else
  ROOT_START=0
  TARGET_UID=$(id -u)
  TARGET_GID=$(id -g)
fi

if [ ! -d "$CONFIG_DIR" ]; then
  mkdir -p "$CONFIG_DIR" || fail "Cannot create $CONFIG_DIR."
fi
if [ -L "$CONFIG_DIR" ]; then
  fail "Refusing to prepare $CONFIG_DIR because it is a symlink."
fi

if [ ! -d "$SSH_RUNTIME_DIR" ]; then
  mkdir -p "$SSH_RUNTIME_DIR" || fail "Cannot create $SSH_RUNTIME_DIR."
fi
if [ -L "$SSH_RUNTIME_DIR" ]; then
  fail "Refusing to prepare $SSH_RUNTIME_DIR because it is a symlink."
fi
if ! node -e '
  const fs = require("fs");
  const path = require("path");
  for (const name of ["CONFIG_DIR", "SSH_RUNTIME_DIR"]) {
    const resolved = path.resolve(process.env[name]);
    if (fs.realpathSync(resolved) !== resolved) process.exit(1);
  }
'; then
  fail 'CONFIG_DIR and SSH_RUNTIME_DIR may not pass through symlinks.'
fi
if [ "$ROOT_START" -eq 1 ]; then
  chown -h "$PUID:$PGID" "$SSH_RUNTIME_DIR" || fail "Cannot hand off $SSH_RUNTIME_DIR to $PUID:$PGID."
fi

SSH_HOME=$(awk -F: -v uid="$TARGET_UID" '$3 == uid { print $6; exit }' /etc/passwd)
if [ -z "$SSH_HOME" ]; then
  if [ "$ROOT_START" -ne 1 ]; then
    fail "No passwd entry for UID $TARGET_UID; OpenSSH needs one when the container runs as a non-root user."
  fi
  SSH_HOME="$SSH_RUNTIME_DIR/home-$TARGET_UID"
  printf 'lsm-%s:x:%s:%s:SyncHarbor:%s:/bin/sh\n' \
    "$TARGET_UID" "$TARGET_UID" "$TARGET_GID" "$SSH_HOME" >> /etc/passwd ||
    fail "Cannot add a passwd entry for UID $TARGET_UID."
  setpriv --reuid "$PUID" --regid "$PGID" --clear-groups mkdir "$SSH_HOME" ||
    fail "Cannot create SSH home $SSH_HOME as $PUID:$PGID."
fi
if [ -L "$SSH_HOME" ]; then
  fail "Refusing to prepare SSH home $SSH_HOME because it is a symlink."
fi
if [ ! -d "$SSH_HOME" ]; then
  if [ "$ROOT_START" -ne 1 ]; then
    fail "SSH home $SSH_HOME for UID $TARGET_UID does not exist."
  fi
  setpriv --reuid "$PUID" --regid "$PGID" --clear-groups mkdir "$SSH_HOME" ||
    fail "Cannot create SSH home $SSH_HOME as $PUID:$PGID."
fi
if [ -L "$SSH_HOME/.ssh" ]; then
  fail "Refusing to prepare $SSH_HOME/.ssh because it is a symlink."
fi
SSH_DIR_CREATED=0
if [ ! -d "$SSH_HOME/.ssh" ]; then
  if [ "$ROOT_START" -eq 1 ]; then
    setpriv --reuid "$PUID" --regid "$PGID" --clear-groups mkdir "$SSH_HOME/.ssh" ||
      fail "Cannot create $SSH_HOME/.ssh as $PUID:$PGID."
  else
    mkdir "$SSH_HOME/.ssh" || fail "Cannot create $SSH_HOME/.ssh."
  fi
  SSH_DIR_CREATED=1
fi
if [ -L "$SSH_HOME/.ssh" ]; then
  fail "Refusing to prepare $SSH_HOME/.ssh because it is a symlink."
fi
if [ "$ROOT_START" -eq 1 ]; then
  chown -h "$PUID:$PGID" "$CONFIG_DIR" || fail "Cannot hand off $CONFIG_DIR to $PUID:$PGID."
  for name in config.json history.json history.jsonl runs-in-flight.json \
    push-sync.log pull-sync.log id_rsa id_rsa.pub known_hosts; do
    file="$CONFIG_DIR/$name"
    if [ -L "$file" ]; then
      fail "Refusing to prepare $file because it is a symlink."
    fi
    if [ -e "$file" ]; then
      chown -h "$PUID:$PGID" "$file" || fail "Cannot hand off $file to $PUID:$PGID."
    fi
  done
  if [ "$SSH_DIR_CREATED" -eq 0 ]; then
    chown -h "$PUID:$PGID" "$SSH_HOME/.ssh" || fail "Cannot hand off $SSH_HOME/.ssh to $PUID:$PGID."
  fi
  if [ -L "$SSH_HOME/.ssh/known_hosts" ]; then
    fail "Refusing to prepare $SSH_HOME/.ssh/known_hosts because it is a symlink."
  fi
  if [ -e "$SSH_HOME/.ssh/known_hosts" ] && [ ! -L "$SSH_HOME/.ssh/known_hosts" ]; then
    chown -h "$PUID:$PGID" "$SSH_HOME/.ssh/known_hosts" ||
      fail "Cannot hand off $SSH_HOME/.ssh/known_hosts to $PUID:$PGID."
  fi
fi

export HOME="$SSH_HOME"

if [ "$ROOT_START" -eq 1 ]; then
  if ! setpriv --reuid "$PUID" --regid "$PGID" --clear-groups \
    chmod 700 "$SSH_RUNTIME_DIR" "$SSH_HOME/.ssh"; then
    fail "Cannot secure the runtime or SSH directory as $PUID:$PGID."
  fi
  if [ "$SSH_HOME" = "$SSH_RUNTIME_DIR/home-$TARGET_UID" ]; then
    if ! setpriv --reuid "$PUID" --regid "$PGID" --clear-groups \
      chmod 700 "$SSH_HOME"; then
      fail "Cannot secure SSH home $SSH_HOME as $PUID:$PGID."
    fi
  fi
  if ! setpriv --reuid "$PUID" --regid "$PGID" --clear-groups \
    /usr/local/bin/syncharbor-entrypoint --check-config; then
    exit 1
  fi
  exec setpriv --reuid "$PUID" --regid "$PGID" --clear-groups "$@"
fi

chmod 700 "$SSH_RUNTIME_DIR" "$SSH_HOME/.ssh" ||
  fail "Cannot secure the runtime or SSH directory as $TARGET_UID:$TARGET_GID."
check_config_access
exec "$@"
