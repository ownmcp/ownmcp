#!/bin/bash
# O5: start a headless Weston with its own socket, run Chrome on Ozone Wayland there, log the compositor's output.
set -u
out=${D7_OUT:-/tmp}
size=${D7_SIZE:-1280x1024}
export XDG_RUNTIME_DIR=$(mktemp -d)
chmod 700 "$XDG_RUNTIME_DIR"
socket=d7-wayland
( setsid weston --backend=headless --socket=$socket --width=${size%x*} --height=${size#*x} --renderer=pixman --idle-time=0 --debug --shell=${D7_WESTON_SHELL:-desktop} >"$XDG_RUNTIME_DIR/weston.log" 2>&1 & echo $! >"$XDG_RUNTIME_DIR/weston.pid" )
for i in $(seq 100); do [ -S "$XDG_RUNTIME_DIR/$socket" ] && break; sleep 0.1; done
weston=$(cat "$XDG_RUNTIME_DIR/weston.pid")
echo "{\"socket\":\"$socket\",\"westonPid\":$weston,\"weston\":\"$(weston --version 2>&1)\",\"socketReady\":$([ -S "$XDG_RUNTIME_DIR/$socket" ] && echo true || echo false)}" >"$out/o5-display.json"
env -u DISPLAY WAYLAND_DISPLAY=$socket "$@" &
chrome=$!
finish() {
  ( cd "$out" && WAYLAND_DISPLAY=$socket timeout 10 weston-screenshooter >"$out/o5-screenshooter.txt" 2>&1; for f in wayland-screenshot-*.png; do [ -e "$f" ] && mv "$f" o5-private-display.png; done )
  awk '{print "westonCpuSeconds", ($14+$15)/100}' "/proc/$weston/stat" >>"$out/o5-display.json" 2>/dev/null
  kill "$chrome" 2>/dev/null; wait "$chrome" 2>/dev/null
  cp "$XDG_RUNTIME_DIR/weston.log" "$out/o5-weston.log" 2>/dev/null
  kill "$weston" 2>/dev/null; sleep 0.5; rm -rf "$XDG_RUNTIME_DIR"
}
trap 'finish; exit 0' TERM INT
wait "$chrome"
finish
