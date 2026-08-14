#!/usr/bin/env bash
# Removes every process, namespace, interface and runtime file we created.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

[ "$EUID" -eq 0 ] || { echo "run with sudo" >&2; exit 1; }

for name in control worker-a worker-b; do
  [ -f "run/$name.pid" ] && kill "$(cat "run/$name.pid")" 2>/dev/null && echo "stopped $name"
done
pkill -f "assets/firecracker" 2>/dev/null && echo "stopped firecracker processes"

bash scripts/netns.sh down fcw-a vethA-h
bash scripts/netns.sh down fcw-b vethB-h
echo "removed namespaces"

rm -rf run
echo "removed run/ - no iptables rules remain outside the namespaces"
