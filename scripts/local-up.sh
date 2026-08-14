#!/usr/bin/env bash
# Starts two isolated workers and the control plane. Run with sudo: creating
# network namespaces requires root. Firecracker itself still runs unprivileged.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

[ "$EUID" -eq 0 ] || { echo "run with sudo (network namespaces need root)" >&2; exit 1; }
[ -f assets/rootfs.ext4 ] || { echo "missing assets - run 'make setup' first" >&2; exit 1; }

# .env holds scalar overrides (PROXY_PORT, CONTROL_PLANE_PORT, ...) - load it
# into the environment so those settings actually take effect. `set -a`
# exports everything sourced from it without a dotenv dependency.
set -a
[ -f .env ] && . ./.env
set +a

mkdir -p run
: > run/worker-a.log; : > run/worker-b.log; : > run/control.log

start_agent() {
  local id="$1" port="$2" ns="$3" veth="$4" peer="$5" octet="$6"
  # `echo $!` after a bare `cmd &` records npx's pid, not the tsx/node
  # grandchild it execs - the grandchild survives `kill "$pid"` in
  # local-down.sh. Running `exec` inside the backgrounded subshell replaces
  # the subshell with npx itself, so `$!` is the pid that must actually die.
  ( WORKER_ID="$id" AGENT_PORT="$port" WORKER_NETNS="$ns" \
    WORKER_VETH="$veth" WORKER_PEER="$peer" WORKER_OCTET="$octet" \
    SUDO_UID="${SUDO_UID:-0}" SUDO_GID="${SUDO_GID:-0}" \
      exec npx tsx src/agent/index.ts >>"run/$id.log" 2>&1 ) &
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
( exec npx tsx src/control/index.ts >>run/control.log 2>&1 ) &
echo $! > run/control.pid

# /v1/sandboxes/none correctly 404s - a plain `curl -f` treats that as
# failure and never breaks out of the loop, so this used to run all 40
# iterations (~20s) on every startup and declare success even if the control
# plane never came up at all. Any HTTP response at all means it is up;
# fail loudly if nothing answers by the deadline.
up=0
for _ in $(seq 1 40); do
  code="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:8080/v1/sandboxes/none" || echo 000)"
  if [ "$code" != "000" ]; then up=1; break; fi
  sleep 0.5
done
[ "$up" -eq 1 ] || { echo "control plane never came up" >&2; exit 1; }

echo
echo "control plane  http://127.0.0.1:8080"
echo "proxy          127.0.0.1:9000"
echo "logs           run/control.log run/worker-a.log run/worker-b.log"
echo "next           make demo"
