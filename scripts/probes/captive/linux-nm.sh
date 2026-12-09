#!/usr/bin/env bash
set -euo pipefail
work=$1
bun=${BUN:-bun}
here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$work"
DEBIAN_FRONTEND=noninteractive apt-get install -y -qq network-manager > /dev/null
NetworkManager --version
ip netns del np 2> /dev/null || true
ip link del nm0 2> /dev/null || true
ip netns add np
ip -n np link set lo up
ip link add nm0 type veth peer name p0
ip link set p0 netns np
ip -n np addr add 10.78.0.1/24 dev p0
ip -n np link set p0 up
cat > /etc/NetworkManager/conf.d/99-captive-probe.conf << 'CONF'
[connectivity]
enabled=true
uri=http://10.78.0.1:8080/check
response=NetworkManager is online
interval=10
[keyfile]
unmanaged-devices=*,except:interface-name:nm0
CONF
systemctl restart NetworkManager
sleep 3
nmcli connection add type ethernet ifname nm0 con-name captive-probe ipv4.method manual ipv4.addresses 10.78.0.2/24 ipv4.gateway 10.78.0.1 ipv4.route-metric 5000 ipv6.method disabled > /dev/null
printf '%s' "text:NetworkManager is online" > "$work/nm-mode"
ip netns exec np "$bun" "$here/server.ts" "$work/nm-mode" 8080 10.78.0.1 > "$work/nm-server.log" 2>&1 &
server=$!
sleep 1
nmcli connection up captive-probe > /dev/null
for mode in "text:NetworkManager is online" redirect 511 "text:Welcome to the hotel network" "text:NetworkManager is online"; do
  printf '%s' "$mode" > "$work/nm-mode"
  nmcli networking connectivity check > /dev/null
  sleep 2
  echo "{\"mode\":\"$mode\",\"device\":\"$(nmcli -g GENERAL.IP4-CONNECTIVITY device show nm0)\",\"global\":\"$(nmcli networking connectivity)\"}"
done
kill "$server"
nmcli connection delete captive-probe > /dev/null
rm /etc/NetworkManager/conf.d/99-captive-probe.conf
