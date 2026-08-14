#!/usr/bin/env bash
# Starts two isolated workers and the control plane. Run with sudo: creating
# network namespaces requires root. Firecracker itself still runs unprivileged.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

[ "$EUID" -eq 0 ] || { echo "run with sudo (network namespaces need root)" >&2; exit 1; }
[ -f assets/rootfs.ext4 ] || { echo "missing assets - run 'make setup' first" >&2; exit 1; }

mkdir -p run
: > run/agent-a.log; : > run/agent-b.log; : > run/control.log

start_agent() {
  local id="$1" port="$2" ns="$3" veth="$4" peer="$5" octet="$6"
  WORKER_ID="$id" AGENT_PORT="$port" WORKER_NETNS="$ns" \
  WORKER_VETH="$veth" WORKER_PEER="$peer" WORKER_OCTET="$octet" \
  SUDO_UID="${SUDO_UID:-0}" SUDO_GID="${SUDO_GID:-0}" \
    npx tsx src/agent/index.ts >>"run/$id.log" 2>&1 &
  echo $! > "run/$id.pid"
}

echo "== starting worker agents =="
start_agent worker-a 7001 fcw-a vethA-h vethA-n 1
start_agent worker-b 7002 fcw-b vethB-h vethB-n 2

for port in 7001 7002; do
  for _ in $(seq 1 60); do
    curl -sf "http://127.0.0.1:$port/health" >/dev/null && break
    sleep 0.5
  done
  curl -sf "http://127.0.0.1:$port/health" | jq -c . || { echo "agent on $port never came up" >&2; exit 1; }
done

echo "== starting control plane =="
npx tsx src/control/index.ts >>run/control.log 2>&1 &
echo $! > run/control.pid
for _ in $(seq 1 40); do
  curl -sf http://127.0.0.1:8080/v1/sandboxes/none >/dev/null 2>&1 && break
  sleep 0.5
done

echo
echo "control plane  http://127.0.0.1:8080"
echo "proxy          127.0.0.1:9000"
echo "logs           run/control.log run/worker-a.log run/worker-b.log"
echo "next           make demo"
