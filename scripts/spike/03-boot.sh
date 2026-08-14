#!/usr/bin/env bash
# Spike script - throwaway. Boots one microVM via the Firecracker HTTP API.
# Runs unprivileged: /dev/kvm is 0666 and the TAP is owned by this user.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
ASSETS="$ROOT/assets"
RUN="$ROOT/run/spike"

SOCKET="$RUN/fc.sock"
CONSOLE="$RUN/console.log"
PIDFILE="$RUN/fc.pid"

rm -rf "$RUN"
mkdir -p "$RUN"

# Work on a copy so the pristine image stays clean.
cp --reflink=auto "$ASSETS/rootfs.ext4" "$RUN/rootfs.ext4"

echo "== starting firecracker =="
"$ASSETS/firecracker" --api-sock "$SOCKET" >"$CONSOLE" 2>&1 &
echo $! > "$PIDFILE"

for _ in $(seq 1 50); do
  [ -S "$SOCKET" ] && break
  sleep 0.1
done
[ -S "$SOCKET" ] || { echo "api socket never appeared; see $CONSOLE" >&2; exit 1; }

api() {
  local path="$1" body="$2"
  curl -sS --unix-socket "$SOCKET" -X PUT "http://localhost${path}" \
    -H 'Content-Type: application/json' -d "$body" \
    -w '  <- %{http_code} PUT '"${path}"'\n'
}

echo "== configuring =="
api /boot-source "{
  \"kernel_image_path\": \"$ASSETS/vmlinux\",
  \"boot_args\": \"console=ttyS0 reboot=k panic=1 ip=172.16.0.2::172.16.0.1:255.255.255.252::eth0:off\"
}"

api /drives/rootfs "{
  \"drive_id\": \"rootfs\",
  \"path_on_host\": \"$RUN/rootfs.ext4\",
  \"is_root_device\": true,
  \"is_read_only\": false
}"

api /machine-config '{
  "vcpu_count": 2,
  "mem_size_mib": 512
}'

api /network-interfaces/eth0 '{
  "iface_id": "eth0",
  "guest_mac": "06:00:AC:10:00:02",
  "host_dev_name": "tap0"
}'

echo "== booting =="
api /actions '{"action_type": "InstanceStart"}'

echo
echo "waiting for guest counter server on 172.16.0.2:8080 ..."
for i in $(seq 1 60); do
  if timeout 1 bash -c 'exec 3<>/dev/tcp/172.16.0.2/8080' 2>/dev/null; then
    echo "guest is up after ${i}s"
    echo
    echo "== first 3 events =="
    timeout 5 curl -sN --max-time 5 telnet://172.16.0.2:8080 2>/dev/null | head -3 \
      || timeout 5 bash -c 'exec 3<>/dev/tcp/172.16.0.2/8080; head -3 <&3'
    echo
    echo "console log: $CONSOLE"
    echo "firecracker pid: $(cat "$PIDFILE")   api socket: $SOCKET"
    exit 0
  fi
  sleep 1
done

echo "guest never came up. last 40 lines of console:" >&2
tail -40 "$CONSOLE" >&2
exit 1
