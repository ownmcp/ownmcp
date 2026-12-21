#!/bin/bash
# O4: start a private Xvfb on a free display number with its own auth cookie, run Chrome there, log the private display.
set -u
size=${D7_SIZE:-1280x1024x24}
out=${D7_OUT:-/tmp}
for n in $(seq 50 99); do [ -e /tmp/.X11-unix/X$n ] || [ -e /tmp/.X$n-lock ] || break; done
dir=$(mktemp -d)
auth=$dir/Xauthority
cookie=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
printf 'add :%s . %s\n' "$n" "$cookie" | xauth -q -f "$auth" source - || exit 3
unset cookie
( setsid Xvfb ":$n" -auth "$auth" -screen 0 "$size" -nolisten tcp -noreset >"$dir/xvfb.log" 2>&1 & echo $! >"$dir/xvfb.pid" )
for i in $(seq 100); do DISPLAY=":$n" XAUTHORITY="$auth" xprop -root >/dev/null 2>&1 && break; sleep 0.1; done
xvfb=$(cat "$dir/xvfb.pid")
if ! kill -0 "$xvfb" 2>/dev/null || ! DISPLAY=":$n" XAUTHORITY="$auth" xprop -root >/dev/null 2>&1; then echo "{\"display\":\":$n\",\"failed\":\"own Xvfb did not start\"}" >"$out/o4-display.json"; rm -rf "$dir"; exit 3; fi
wm=0
if [ "${D7_WM:-}" = openbox ]; then ( DISPLAY=":$n" XAUTHORITY="$auth" setsid openbox >/dev/null 2>&1 & echo $! >"$dir/wm.pid" ); wm=$(cat "$dir/wm.pid"); fi
noauth=$(DISPLAY=":$n" XAUTHORITY=/nonexistent xprop -root 2>&1 | head -1)
echo "{\"display\":\":$n\",\"xvfbPid\":$xvfb,\"withoutCookie\":\"${noauth//\"/\'}\"}" >"$out/o4-display.json"
if [ $# -eq 0 ]; then
  serve() {
    DISPLAY=":$n" XAUTHORITY="$auth" import -window root "$out/o4-private-display.png" 2>>"$out/o4-display.err"
    DISPLAY=":$n" XAUTHORITY="$auth" wmctrl -lpG >"$out/o4-private-windows.txt" 2>&1
    awk '{print "xvfbCpuSeconds", ($14+$15)/100}' "/proc/$xvfb/stat" >>"$out/o4-display.json" 2>/dev/null
    [ "$wm" != 0 ] && kill "$wm" 2>/dev/null
    kill "$xvfb" "$sleeper" 2>/dev/null; rm -rf "$dir"; exit 0
  }
  trap serve TERM INT
  echo "D7XVFB :$n $auth"
  sleep 3600 >/dev/null 2>&1 &
  sleeper=$!
  wait "$sleeper"
  serve
fi
DISPLAY=":$n" XAUTHORITY="$auth" "$@" &
chrome=$!
finish() {
  DISPLAY=":$n" XAUTHORITY="$auth" import -window root "$out/o4-private-display.png" 2>>"$out/o4-display.err"
  DISPLAY=":$n" XAUTHORITY="$auth" wmctrl -lpG >"$out/o4-private-windows.txt" 2>&1
  DISPLAY=":$n" XAUTHORITY="$auth" xwininfo -root -tree >"$out/o4-private-tree.txt" 2>&1
  awk '{print "xvfbCpuSeconds", ($14+$15)/100}' "/proc/$xvfb/stat" >>"$out/o4-display.json" 2>/dev/null
  kill "$chrome" 2>/dev/null; wait "$chrome" 2>/dev/null
  [ "$wm" != 0 ] && kill "$wm" 2>/dev/null
  kill "$xvfb" 2>/dev/null; rm -rf "$dir"
}
trap 'finish; exit 0' TERM INT
wait "$chrome"
finish
