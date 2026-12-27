#!/bin/sh
set -eu
: "${SSH_PASSWORD:?}"
echo "opsdemo:${SSH_PASSWORD}" | chpasswd
if [ ! -s /etc/ssh/hostkeys/ssh_host_ed25519_key ]; then ssh-keygen -q -t ed25519 -N '' -f /etc/ssh/hostkeys/ssh_host_ed25519_key; fi
cat > /etc/ssh/sshd_config <<'CONFIG'
Port 22
ListenAddress 0.0.0.0
HostKey /etc/ssh/hostkeys/ssh_host_ed25519_key
PasswordAuthentication yes
KbdInteractiveAuthentication no
PermitRootLogin no
AllowUsers opsdemo
Subsystem sftp internal-sftp
CONFIG
cp /etc/ssh/hostkeys/ssh_host_ed25519_key.pub /etc/ssh/ssh_host_ed25519_key.pub
nginx -g 'daemon on;' || true
exec /usr/sbin/sshd -D -e
