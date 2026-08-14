#!/usr/bin/env bash
# Removes everything the spike scripts create on the host.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
RUN="$ROOT/run/spike"

echo "== killing firecracker =="
if [ -f "$RUN/fc.pid" ]; then
  kill "$(cat "$RUN/fc.pid")" 2>/dev/null && echo "  killed $(cat "$RUN/fc.pid")"
fi
pkill -f "$ROOT/assets/firecracker" 2>/dev/null && echo "  killed stragglers"

echo "== removing tap devices =="
for tap in tap0 tap1; do
  if ip link show "$tap" >/dev/null 2>&1; then
    ip link del "$tap" && echo "  removed $tap"
  fi
done

echo "== removing run dir =="
rm -rf "$RUN" && echo "  removed $RUN"

echo "done - no iptables rules or namespaces were created by the spike"
