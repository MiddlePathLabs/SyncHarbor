# NFS server for the integration tests, standing in for the owner's NAS
# export: root is squashed. Needs --privileged and the host's kernel modules
# (run.js mounts /lib/modules read-only) because nfsd lives in the kernel.
FROM alpine:3.22

RUN apk add --no-cache nfs-utils keyutils && mkdir -p /export

COPY entrypoint.sh /entrypoint.sh
RUN chmod 755 /entrypoint.sh

EXPOSE 2049
ENTRYPOINT ["/entrypoint.sh"]
