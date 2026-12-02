#!/bin/sh
# Starts sshd for the integration tests. Every container gets a fresh host
# key, so each run exercises the app's first-connection path.
set -eu

ssh-keygen -A >/dev/null

# One account per "name:password" line; lines starting with # are comments.
# chpasswd reads the pair from stdin, so nothing in a password is ever seen by
# a shell.
while IFS= read -r line || [ -n "$line" ]; do
  case "$line" in ''|'#'*) continue ;; esac
  name=${line%%:*}
  pass=${line#*:}
  if ! id -u "$name" >/dev/null 2>&1; then
    adduser -D -s /bin/sh "$name"
  fi
  printf '%s:%s\n' "$name" "$pass" | chpasswd
done < /etc/lsm-test-users

# /downloads is where the tests put the remote side of a job; the tester
# account owns it so the app can rename and delete under it.
mkdir -p /downloads
chown tester:tester /downloads

exec /usr/sbin/sshd -D -e
