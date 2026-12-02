# SFTP server for the integration tests. Plain OpenSSH with password login and
# no chroot, so the remote paths the app is given are real paths in this
# container and the tests can inspect them with `docker exec`.
FROM alpine:3.22

RUN apk add --no-cache openssh-server && mkdir -p /var/empty /srv

COPY sshd_config /etc/ssh/sshd_config
COPY users.txt /etc/lsm-test-users
COPY entrypoint.sh /entrypoint.sh
RUN chmod 755 /entrypoint.sh

# `docker exec` needs a shell; sshd itself is the only network service.
ENTRYPOINT ["/entrypoint.sh"]
