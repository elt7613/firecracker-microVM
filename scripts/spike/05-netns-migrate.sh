#!/usr/bin/env bash
# Spike script - throwaway. Two isolated workers, real migration between them.
#
# Each worker is a network namespace containing a tap0 at the SAME 172.16.0.1,
# because the guest's IP is baked into snapshotted memory and Firecracker matches
# TAPs by name. A veth pair plus DNAT inside each namespace makes the guest
# reachable from the root namespace at a unique address.
#
#   root ns  --10.0.1.1--> [ fcw-a : vethA-n 10.0.1.2 -> DNAT -> tap0 -> guest ]
#   root ns  --10.0.2.1--> [ fcw-b : vethB-n 10.0.2.2 -> DNAT -> tap0 -> guest ]
#
# Everything lives inside the namespaces, so the root firewall and Docker's
# chains are untouched. Deleting a namespace removes its rules and interfaces.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
ASSETS="$ROOT/assets"
RUN="$ROOT/run/workers"

WA="$RUN/worker-a"
WB="$RUN/worker-b"
XFER="$RUN/transfer"

U="${SUDO_UID:-0}"; G="${SUDO_GID:-0}"

[ "$EUID" -eq 0 ] || { echo "must run as root (netns)" >&2; exit 1; }

ms() { date +%s%3N; }

# ---------------------------------------------------------------- teardown ---
cleanup_all() {
  pkill -f "$ASSETS/firecracker" 2>/dev/null || true
  for ns in fcw-a fcw-b; do ip netns del "$ns" 2>/dev/null || true; done
  for v in vethA-h vethB-h; do ip link del "$v" 2>/dev/null || true; done
  ip link del tap0 2>/dev/null || true   # leftover from rung 1
}
trap 'echo; echo "(leaving namespaces up for inspection; run teardown.sh to remove)"' EXIT

echo "=== cleaning previous state ==="
cleanup_all
rm -rf "$RUN"; mkdir -p "$WA" "$WB" "$XFER"
# firecracker is dropped to the invoking user via setpriv, so it must own the
# working directories it creates its API socket and snapshot files in
chown -R "$U:$G" "$RUN"

# ------------------------------------------------------------ worker setup ---
# $1 = ns name, $2 = veth host name, $3 = veth ns name, $4 = subnet third octet
make_worker() {
  local ns="$1" vh="$2" vn="$3" oct="$4"

  ip netns add "$ns"
  ip netns exec "$ns" ip link set lo up

  # identical tap name and guest-facing IP in BOTH namespaces - this is the
  # whole reason we need namespaces rather than two subnets
  ip netns exec "$ns" ip tuntap add tap0 mode tap user "$U"
  ip netns exec "$ns" ip addr add 172.16.0.1/30 dev tap0
  ip netns exec "$ns" ip link set tap0 up

  ip link add "$vh" type veth peer name "$vn" netns "$ns"
  ip addr add "10.0.$oct.1/24" dev "$vh"
  ip link set "$vh" up
  ip netns exec "$ns" ip addr add "10.0.$oct.2/24" dev "$vn"
  ip netns exec "$ns" ip link set "$vn" up

  ip netns exec "$ns" sysctl -qw net.ipv4.ip_forward=1
  ip netns exec "$ns" iptables -t nat -A PREROUTING -i "$vn" -p tcp --dport 8080 \
      -j DNAT --to-destination 172.16.0.2:8080
  ip netns exec "$ns" iptables -t nat -A POSTROUTING -o tap0 -j MASQUERADE

  echo "  $ns ready -> reachable from root ns at 10.0.$oct.2:8080"
}

echo "=== building workers ==="
make_worker fcw-a vethA-h vethA-n 1
make_worker fcw-b vethB-h vethB-n 2

# ------------------------------------------------------------- fc launcher ---
# Firecracker runs INSIDE the namespace, with cwd set to the worker dir and all
# paths RELATIVE - the docs require the destination to see backing files "at the
# same relative paths to the new Firecracker process". Relative paths + a
# per-worker cwd satisfies that without forcing identical absolute layouts.
start_fc() {
  local ns="$1" dir="$2"
  ip netns exec "$ns" bash -c "cd '$dir' && exec setpriv --reuid=$U --regid=$G --clear-groups \
      '$ASSETS/firecracker' --api-sock fc.sock" >"$dir/console.log" 2>&1 &
  echo $! > "$dir/fc.pid"
  for _ in $(seq 1 60); do [ -S "$dir/fc.sock" ] && return 0; sleep 0.1; done
  echo "api socket never appeared in $dir" >&2; tail -20 "$dir/console.log" >&2; return 1
}

api() { # $1=sock $2=method $3=path $4=body
  curl -sS --unix-socket "$1" -X "$2" "http://localhost$3" \
    -H 'Content-Type: application/json' -d "$4" -w "  <- %{http_code} $2 $3\n"
}

events() { # $1=addr $2=count
  timeout 10 bash -c "exec 3<>/dev/tcp/$1/8080; head -$2 <&3" 2>/dev/null || true
}

# ------------------------------------------------------------ boot worker A ---
echo "=== booting VM on worker A ==="
cp --reflink=auto "$ASSETS/rootfs.ext4" "$WA/rootfs.ext4"
chown "$U:$G" "$WA/rootfs.ext4"
start_fc fcw-a "$WA"

api "$WA/fc.sock" PUT /boot-source "{
  \"kernel_image_path\": \"$ASSETS/vmlinux\",
  \"boot_args\": \"console=ttyS0 reboot=k panic=1 ip=172.16.0.2::172.16.0.1:255.255.255.252::eth0:off\"
}"
api "$WA/fc.sock" PUT /drives/rootfs '{
  "drive_id": "rootfs", "path_on_host": "rootfs.ext4",
  "is_root_device": true, "is_read_only": false
}'
api "$WA/fc.sock" PUT /machine-config '{"vcpu_count": 2, "mem_size_mib": 512}'
api "$WA/fc.sock" PUT /network-interfaces/eth0 '{
  "iface_id": "eth0", "guest_mac": "06:00:AC:10:00:02", "host_dev_name": "tap0"
}'
api "$WA/fc.sock" PUT /actions '{"action_type": "InstanceStart"}'

echo "  waiting for guest ..."
for i in $(seq 1 60); do
  timeout 1 bash -c 'exec 3<>/dev/tcp/10.0.1.2/8080' 2>/dev/null && break
  sleep 1
done

echo
echo "=== BEFORE (worker A, via 10.0.1.2) ==="
BEFORE="$(events 10.0.1.2 3)"; echo "$BEFORE"

# --------------------------------------------------------------- migrate ---
echo
echo "=== MIGRATING A -> B ==="
T0=$(ms)

api "$WA/fc.sock" PATCH /vm '{"state":"Paused"}'
T_PAUSE=$(ms)

api "$WA/fc.sock" PUT /snapshot/create '{
  "snapshot_type": "Full",
  "snapshot_path": "vmstate",
  "mem_file_path": "mem"
}'
T_SNAP=$(ms)

# "transfer" - stream through a pipe so the byte count is a real measurement
echo "  transferring state to worker B ..."
BYTES=0
for f in vmstate mem rootfs.ext4; do
  sz=$(stat -c%s "$WA/$f")
  cat "$WA/$f" > "$WB/$f"
  BYTES=$((BYTES + sz))
  printf "    %-12s %12s bytes\n" "$f" "$sz"
done
chown -R "$U:$G" "$WB"
T_XFER=$(ms)

echo "  starting destination firecracker in fcw-b ..."
start_fc fcw-b "$WB"

api "$WB/fc.sock" PUT /snapshot/load '{
  "snapshot_path": "vmstate",
  "mem_backend": { "backend_path": "mem", "backend_type": "File" },
  "resume_vm": false
}'
T_LOAD=$(ms)

api "$WB/fc.sock" PATCH /vm '{"state":"Resumed"}'
T_RESUME=$(ms)

# health check destination BEFORE fencing the source
echo "  health-checking destination ..."
HEALTHY=0
for i in $(seq 1 30); do
  if timeout 1 bash -c 'exec 3<>/dev/tcp/10.0.2.2/8080' 2>/dev/null; then HEALTHY=1; break; fi
  sleep 0.5
done
T_HEALTHY=$(ms)

if [ "$HEALTHY" -ne 1 ]; then
  echo "  DESTINATION UNHEALTHY - rolling back, resuming source"
  api "$WA/fc.sock" PATCH /vm '{"state":"Resumed"}'
  echo "  source resumed; no data lost"
  exit 1
fi

echo "  destination healthy - fencing source"
kill "$(cat "$WA/fc.pid")" 2>/dev/null || true
sleep 0.3
kill -9 "$(cat "$WA/fc.pid")" 2>/dev/null || true
T_FENCED=$(ms)

echo
echo "=== AFTER (worker B, via 10.0.2.2) ==="
AFTER="$(events 10.0.2.2 3)"; echo "$AFTER"

# ---------------------------------------------------------------- report ---
echo
echo "=== TIMINGS ==="
printf "  pause            %6s ms\n" "$((T_PAUSE   - T0))"
printf "  snapshot         %6s ms\n" "$((T_SNAP    - T_PAUSE))"
printf "  transfer         %6s ms\n" "$((T_XFER    - T_SNAP))"
printf "  load             %6s ms\n" "$((T_LOAD    - T_XFER))"
printf "  resume           %6s ms\n" "$((T_RESUME  - T_LOAD))"
printf "  health check     %6s ms\n" "$((T_HEALTHY - T_RESUME))"
printf "  ------------------------\n"
printf "  VM PAUSE TIME    %6s ms\n" "$((T_RESUME  - T_PAUSE))"
printf "  TOTAL MIGRATION  %6s ms\n" "$((T_FENCED  - T0))"
printf "  BYTES MOVED      %6s (%s MiB)\n" "$BYTES" "$((BYTES / 1048576))"

echo
echo "=== CONTINUITY ==="
bb=$(echo "$BEFORE" | head -1 | jq -r .boot_id); ab=$(echo "$AFTER" | head -1 | jq -r .boot_id)
bp=$(echo "$BEFORE" | head -1 | jq -r .pid);     ap=$(echo "$AFTER" | head -1 | jq -r .pid)
bc=$(echo "$BEFORE" | tail -1 | jq -r .counter); ac=$(echo "$AFTER" | head -1 | jq -r .counter)

ok=0
[ "$bb" = "$ab" ] && echo "  boot_id  SAME      $ab" || { echo "  boot_id  CHANGED   $bb -> $ab"; ok=1; }
[ "$bp" = "$ap" ] && echo "  pid      SAME      $ap" || { echo "  pid      CHANGED   $bp -> $ap"; ok=1; }
[ "$ac" -ge "$bc" ] && echo "  counter  CONTINUED $bc -> $ac" || { echo "  counter  RESET     $bc -> $ac"; ok=1; }

echo
[ $ok -eq 0 ] \
  && echo "RESULT: MIGRATED across isolated workers - same VM, new namespace, new process" \
  || echo "RESULT: FAILED"
exit $ok
