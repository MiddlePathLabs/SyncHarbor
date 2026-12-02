#!/bin/sh
# Exports /export over NFSv4 with root squashed to nobody (65534), which is
# what a default NAS export does. The directory belongs to uid/gid 1000, the
# "share owner", and is world-writable so a root client can still create files
# - they then show up owned by nobody, as they do on a real export.
set -eu

modprobe nfsd 2>/dev/null || true
mount -t nfsd nfsd /proc/fs/nfsd

chown 1000:1000 /export
chmod 0777 /export
printf '/export *(rw,sync,no_subtree_check,fsid=0,root_squash)\n' > /etc/exports

rpcbind
exportfs -ra
rpc.mountd
rpc.nfsd 8

# The kernel does the serving; this only keeps the container alive.
exec tail -f /dev/null
