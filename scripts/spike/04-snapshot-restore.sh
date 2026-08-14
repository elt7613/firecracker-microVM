#!/usr/bin/env bash
# Spike script - throwaway. THE critical experiment: pause, full snapshot, kill
# the Firecracker process outright, restore into a brand new process, resume.
#
# If boot_id / pid / counter survive this, the whole project is viable.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
ASSETS="$ROOT/assets"
RUN="$ROOT/run/spike"

SOCKET_A="$RUN/fc.sock"
SOCKET_B="$RUN/fc-b.sock"
SNAP="$RUN/snapshot"
PIDFILE="$RUN/fc.pid"

mkdir -p "$SNAP"
rm -f "$SOCKET_B" "$SNAP"/*

ms() { date +%s%3N; }

read_events() { # $1 = how many lines
  timeout 8 bash -c "exec 3<>/dev/tcp/172.16.0.2/8080; head -$1 <&3" 2>/dev/null || true
}

apiA() { curl -sS --unix-socket "$SOCKET_A" -X "$1" "http://localhost$2" \
  -H 'Content-Type: application/json' -d "$3" -w "  <- %{http_code} $1 $2\n"; }
apiB() { curl -sS --unix-socket "$SOCKET_B" -X "$1" "http://localhost$2" \
  -H 'Content-Type: application/json' -d "$3" -w "  <- %{http_code} $1 $2\n"; }

echo "=== BEFORE (source VM) ==="
BEFORE="$(read_events 2)"
echo "$BEFORE"

T_START=$(ms)

echo
echo "=== pause ==="
apiA PATCH /vm '{"state":"Paused"}'
T_PAUSED=$(ms)

echo "=== full snapshot ==="
apiA PUT /snapshot/create "{
  \"snapshot_type\": \"Full\",
  \"snapshot_path\": \"$SNAP/vmstate\",
  \"mem_file_path\": \"$SNAP/mem\"
}"
T_SNAPPED=$(ms)
ls -l "$SNAP" | awk 'NR>1 {printf "  %-12s %s bytes\n", $9, $5}'

echo "=== killing source firecracker (pid $(cat "$PIDFILE")) ==="
kill "$(cat "$PIDFILE")" 2>/dev/null || true
sleep 0.5
if kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then
  echo "  still alive, SIGKILL"; kill -9 "$(cat "$PIDFILE")" 2>/dev/null || true
fi
echo "  source process gone"

echo "=== starting destination firecracker ==="
"$ASSETS/firecracker" --api-sock "$SOCKET_B" >"$RUN/console-b.log" 2>&1 &
echo $! > "$RUN/fc-b.pid"
for _ in $(seq 1 50); do [ -S "$SOCKET_B" ] && break; sleep 0.1; done
[ -S "$SOCKET_B" ] || { echo "destination api socket never appeared" >&2; exit 1; }
echo "  destination pid $(cat "$RUN/fc-b.pid")"

echo "=== load snapshot ==="
apiB PUT /snapshot/load "{
  \"snapshot_path\": \"$SNAP/vmstate\",
  \"mem_backend\": { \"backend_path\": \"$SNAP/mem\", \"backend_type\": \"File\" },
  \"resume_vm\": false
}"
T_LOADED=$(ms)

echo "=== resume ==="
apiB PATCH /vm '{"state":"Resumed"}'
T_RESUMED=$(ms)

echo
echo "=== AFTER (restored VM, new process) ==="
AFTER="$(read_events 3)"
echo "$AFTER"

echo
echo "=== TIMINGS ==="
printf "  pause          %6s ms\n" "$((T_PAUSED  - T_START))"
printf "  snapshot       %6s ms\n" "$((T_SNAPPED - T_PAUSED))"
printf "  load           %6s ms\n" "$((T_LOADED  - T_SNAPPED))"
printf "  resume         %6s ms\n" "$((T_RESUMED - T_LOADED))"
printf "  TOTAL PAUSE    %6s ms\n" "$((T_RESUMED - T_START))"

echo
echo "=== CONTINUITY ==="
b_boot=$(echo "$BEFORE" | head -1 | jq -r .boot_id)
a_boot=$(echo "$AFTER"  | head -1 | jq -r .boot_id)
b_pid=$(echo  "$BEFORE" | head -1 | jq -r .pid)
a_pid=$(echo  "$AFTER"  | head -1 | jq -r .pid)
b_cnt=$(echo  "$BEFORE" | tail -1 | jq -r .counter)
a_cnt=$(echo  "$AFTER"  | head -1 | jq -r .counter)

ok=0
[ "$b_boot" = "$a_boot" ] && echo "  boot_id  SAME     $a_boot" || { echo "  boot_id  CHANGED  $b_boot -> $a_boot"; ok=1; }
[ "$b_pid"  = "$a_pid"  ] && echo "  pid      SAME     $a_pid"  || { echo "  pid      CHANGED  $b_pid -> $a_pid";  ok=1; }
[ "$a_cnt" -ge "$b_cnt" ] && echo "  counter  CONTINUED $b_cnt -> $a_cnt" || { echo "  counter  RESET    $b_cnt -> $a_cnt"; ok=1; }

echo
if [ $ok -eq 0 ]; then
  echo "RESULT: migration primitive WORKS - same kernel boot, same process, same state"
else
  echo "RESULT: FAILED - this was a restart, not a restore"
fi
exit $ok
