#!/usr/bin/env bash
# Spike script - throwaway. Unpacks the CI squashfs, bakes in the counter
# server, and writes a writable ext4 rootfs.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
ASSETS="$ROOT/assets"
GUEST="$ROOT/guest"

if [ "$EUID" -ne 0 ]; then
  echo "must run as root (unsquashfs needs to preserve ownership)" >&2
  exit 1
fi

cd "$ASSETS"
rm -rf squashfs-root rootfs.ext4

echo "== unpacking rootfs =="
unsquashfs -q -d squashfs-root rootfs.squashfs

echo "== sanity check guest tooling =="
for bin in usr/bin/python3 usr/lib/systemd/systemd; do
  if [ -e "squashfs-root/$bin" ]; then
    echo "  ok      $bin"
  else
    echo "  MISSING $bin"
  fi
done

echo "== injecting counter server =="
mkdir -p squashfs-root/opt/demo
cp "$GUEST/server.py" squashfs-root/opt/demo/server.py
chmod +x squashfs-root/opt/demo/server.py

cat > squashfs-root/etc/systemd/system/demo-counter.service <<'UNIT'
[Unit]
Description=Demo counter server
After=network.target

[Service]
ExecStart=/usr/bin/python3 /opt/demo/server.py
Restart=always

[Install]
WantedBy=multi-user.target
UNIT

mkdir -p squashfs-root/etc/systemd/system/multi-user.target.wants
ln -sf /etc/systemd/system/demo-counter.service \
  squashfs-root/etc/systemd/system/multi-user.target.wants/demo-counter.service

echo "== building ext4 image =="
chown -R root:root squashfs-root
truncate -s 1G rootfs.ext4
mkfs.ext4 -q -F -d squashfs-root rootfs.ext4
rm -rf squashfs-root

chown "${SUDO_USER:-root}:${SUDO_USER:-root}" rootfs.ext4
ls -lh rootfs.ext4
echo "done: $ASSETS/rootfs.ext4"
