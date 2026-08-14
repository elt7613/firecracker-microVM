#!/usr/bin/env bash
# Spike script - throwaway. Creates a single TAP device in the root namespace.
# Netns isolation comes later; this is just enough to boot one VM.
set -euo pipefail

TAP=tap0
HOST_IP=172.16.0.1/30
OWNER="${SUDO_USER:-root}"

if [ "$EUID" -ne 0 ]; then
  echo "must run as root" >&2
  exit 1
fi

if ip link show "$TAP" >/dev/null 2>&1; then
  echo "$TAP already exists, recreating"
  ip link del "$TAP"
fi

# 'user' makes the TAP openable by your unprivileged account, so firecracker
# itself does not need root. /dev/kvm is already mode 0666.
ip tuntap add "$TAP" mode tap user "$OWNER"
ip addr add "$HOST_IP" dev "$TAP"
ip link set "$TAP" up

echo "== $TAP up =="
ip addr show "$TAP" | sed -n '1p;3p'
echo "guest will be 172.16.0.2, host side 172.16.0.1"
