#!/usr/bin/env bash
set -euo pipefail
work=$1
here=$(cd "$(dirname "$0")" && pwd)
for ns in cl na nb; do ip netns del "$ns" 2> /dev/null || true; done
for ns in cl na nb; do ip netns add "$ns"; ip -n "$ns" link set lo up; done
ip link add c0 type veth peer name a0
ip link set c0 netns cl
ip link set a0 netns na
ip link add c1 type veth peer name b0
ip link set c1 netns cl
ip link set b0 netns nb
ip -n na addr add 10.77.1.1/24 dev a0
ip -n na link set a0 up
ip -n nb addr add 10.77.2.1/24 dev b0
ip -n nb addr add 10.77.1.1/32 dev lo
ip -n nb link set b0 up
ip -n cl addr add 10.77.1.2/24 dev c0
ip -n cl link set c0 up
ip -n cl route add default via 10.77.1.1 dev c0
mkdir -p "$work"
"$here/certs.sh" "$work" 10.77.1.1
CLIENT_PREFIX="ip netns exec cl" SERVER_PREFIX="ip netns exec na" SERVER_PREFIX_AFTER_CHANGE="ip netns exec nb" \
  CHANGE_NETWORK="$here/linux-change.sh" "$here/scenario.sh" "$work" 10.77.1.1 8443
