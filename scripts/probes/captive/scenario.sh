#!/usr/bin/env bash
set -euo pipefail
work=$1
host=$2
port=$3
bun=${BUN:-bun}
client=${CLIENT_PREFIX:-}
server=${SERVER_PREFIX:-}
here=$(cd "$(dirname "$0")" && pwd)
url="https://$host:$port/captive"
state="$work/state.json"
mode="$work/mode"

start() {
  : > "$work/server.log"
  $server "$bun" "$here/server.ts" "$mode" "$port" "$host" "$work/$1.pem" "$work/$1.key" >> "$work/server.log" 2>&1 &
  echo $! > "$work/server.pid"
  for _ in $(seq 1 100); do
    grep -q listening "$work/server.log" && return 0
    sleep 0.1
  done
  cat "$work/server.log"
  return 1
}

stop() {
  kill "$(cat "$work/server.pid")" 2> /dev/null || true
  wait "$(cat "$work/server.pid")" 2> /dev/null || true
}

observe() {
  $client "$bun" "$here/observe.ts" "$state" "$url" "$work/trusted-ca.pem" "$1"
}

set_mode() {
  printf '%s' "$1" > "$mode"
}

rm -f "$state"
start trusted
set_mode redirect
observe "fresh state, HTTP 302 alone"
set_mode 511
observe "fresh state, HTTP 511 alone"
stop
start rogue
set_mode captive-true
observe "fresh state, certificate failure alone (rogue CA, body captive true)"
stop
start trusted
set_mode captive-true
observe "true"
sleep 1
set_mode captive-false
observe "false"
stop
sleep 1
observe "failed refresh on the same network (endpoint down)"
start trusted
set_mode redirect
observe "HTTP 302 after a value"
set_mode 511
observe "HTTP 511 after a value"
stop
start rogue
set_mode captive-true
observe "certificate failure after a value (rogue CA, body captive true)"
stop
if [ -n "${CHANGE_NETWORK:-}" ]; then
  start trusted
  set_mode captive-true
  observe "true before the network change"
  stop
  $CHANGE_NETWORK
  observe "after the network change, no endpoint on the new network"
  server=${SERVER_PREFIX_AFTER_CHANGE:-$server}
  start trusted
  set_mode captive-false
  observe "after the network change, trusted false on the new network"
  stop
fi
