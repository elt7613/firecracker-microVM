#!/usr/bin/env bash
# Namespace lifecycle for one worker. Every iptables rule lives INSIDE the
# namespace, so the root firewall and Docker's chains are untouched.
set -euo pipefail

usage() { echo "usage: $0 up <ns> <veth> <peer> <octet> <uid> | $0 down <ns> <veth>" >&2; exit 2; }
[ $# -ge 3 ] || usage
[ "$EUID" -eq 0 ] || { echo "must run as root" >&2; exit 1; }

cmd="$1"

if [ "$cmd" = "down" ]; then
  ns="$2"; veth="$3"
  ip netns del "$ns" 2>/dev/null || true
  ip link del "$veth" 2>/dev/null || true
  exit 0
fi

[ $# -eq 6 ] || usage
ns="$2"; veth="$3"; peer="$4"; octet="$5"; uid="$6"

# idempotent: tear down any previous incarnation first
ip netns del "$ns" 2>/dev/null || true
ip link del "$veth" 2>/dev/null || true

ip netns add "$ns"
ip netns exec "$ns" ip link set lo up

# identical tap name and guest-facing IP in EVERY worker namespace - the guest
# IP is baked into snapshotted memory and firecracker matches taps by name
ip netns exec "$ns" ip tuntap add tap0 mode tap user "$uid"
ip netns exec "$ns" ip addr add 172.16.0.1/30 dev tap0
ip netns exec "$ns" ip link set tap0 up

ip link add "$veth" type veth peer name "$peer" netns "$ns"
ip addr add "10.0.$octet.1/24" dev "$veth"
ip link set "$veth" up
ip netns exec "$ns" ip addr add "10.0.$octet.2/24" dev "$peer"
ip netns exec "$ns" ip link set "$peer" up

ip netns exec "$ns" sysctl -qw net.ipv4.ip_forward=1
ip netns exec "$ns" iptables -t nat -A PREROUTING -i "$peer" -p tcp --dport 8080 \
    -j DNAT --to-destination 172.16.0.2:8080
ip netns exec "$ns" iptables -t nat -A PREROUTING -i "$peer" -p tcp --dport 52123 \
    -j DNAT --to-destination 172.16.0.2:52123
ip netns exec "$ns" iptables -t nat -A POSTROUTING -o tap0 -j MASQUERADE

echo "10.0.$octet.2"
