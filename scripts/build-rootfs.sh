#!/usr/bin/env bash
# Bakes the guest agent into the rootfs. The counter server is NOT baked in -
# the demo writes it through the API, as the task README intends.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ASSETS="$ROOT/assets"

[ "$EUID" -eq 0 ] || { echo "must run as root (unsquashfs preserves ownership)" >&2; exit 1; }

cd "$ASSETS"
rm -rf squashfs-root rootfs.ext4
unsquashfs -q -d squashfs-root rootfs.squashfs

[ -e squashfs-root/usr/bin/python3 ] || { echo "python3 missing from rootfs" >&2; exit 1; }

mkdir -p squashfs-root/opt/demo
cp "$ROOT/guest/agent.py" squashfs-root/opt/demo/agent.py
chmod +x squashfs-root/opt/demo/agent.py

cat > squashfs-root/etc/systemd/system/guest-agent.service <<'UNIT'
[Unit]
Description=Sandbox guest agent
After=network.target

[Service]
ExecStart=/usr/bin/python3 /opt/demo/agent.py
Restart=always

[Install]
WantedBy=multi-user.target
UNIT

mkdir -p squashfs-root/etc/systemd/system/multi-user.target.wants
ln -sf /etc/systemd/system/guest-agent.service \
  squashfs-root/etc/systemd/system/multi-user.target.wants/guest-agent.service

chown -R root:root squashfs-root
truncate -s 1G rootfs.ext4
mkfs.ext4 -q -F -d squashfs-root rootfs.ext4
rm -rf squashfs-root
chown "${SUDO_USER:-root}:${SUDO_USER:-root}" rootfs.ext4
ls -lh rootfs.ext4
