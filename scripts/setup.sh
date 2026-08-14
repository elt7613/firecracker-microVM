#!/usr/bin/env bash
# Fetches pinned firecracker, guest kernel and rootfs. Idempotent.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ASSETS="$ROOT/assets"
FC_VERSION=v1.16.1
CI_PREFIX="firecracker-ci/20260812-48f1b9fb52e9-0/"
KERNEL="vmlinux-6.18.39"
ROOTFS="ubuntu-24.04.squashfs"
S3="https://s3.amazonaws.com/spec.ccfc.min"

echo "== checking KVM =="
[ -e /dev/kvm ] || { echo "/dev/kvm missing - this host cannot run firecracker" >&2; exit 1; }
[ -r /dev/kvm ] && [ -w /dev/kvm ] || { echo "/dev/kvm not readable/writable by $USER" >&2; exit 1; }
grep -qE '(vmx|svm)' /proc/cpuinfo || { echo "no cpu virtualisation extensions" >&2; exit 1; }
echo "  ok"

for t in ip iptables unsquashfs mkfs.ext4 curl jq setpriv; do
  command -v "$t" >/dev/null || { echo "missing required tool: $t" >&2; exit 1; }
done

mkdir -p "$ASSETS"; cd "$ASSETS"

if [ ! -x firecracker ]; then
  echo "== firecracker $FC_VERSION =="
  curl -fsSL "https://github.com/firecracker-microvm/firecracker/releases/download/${FC_VERSION}/firecracker-${FC_VERSION}-x86_64.tgz" -o fc.tgz
  tar -xzf fc.tgz
  mv "release-${FC_VERSION}-x86_64/firecracker-${FC_VERSION}-x86_64" ./firecracker
  chmod +x firecracker
  rm -rf fc.tgz "release-${FC_VERSION}-x86_64"
fi
./firecracker --version | head -1

[ -f vmlinux ]         || { echo "== kernel $KERNEL =="; curl -fL --progress-bar "$S3/${CI_PREFIX}x86_64/$KERNEL" -o vmlinux; }
[ -f rootfs.squashfs ] || { echo "== rootfs $ROOTFS =="; curl -fL --progress-bar "$S3/${CI_PREFIX}x86_64/$ROOTFS" -o rootfs.squashfs; }

echo "== assets ready =="
ls -lh "$ASSETS"
echo
echo "next: sudo bash scripts/build-rootfs.sh"
