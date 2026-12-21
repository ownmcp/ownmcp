#!/bin/bash
# O10g: unmap every top-level window of the Chrome pid as soon as it maps.
pid=$1; out=${D7_OUT:-/tmp}; end=$((SECONDS+120)); seen=" "
while [ $SECONDS -lt $end ]; do
  for w in $(xdotool search --onlyvisible --pid "$pid" 2>/dev/null); do
    case "$seen" in *" $w "*) continue;; esac
    seen="$seen$w "
    xdotool windowunmap "$w"; echo "{\"window\":$w,\"unmap\":$?,\"atS\":$SECONDS}" >>"$out/o10g-unmap.jsonl"
  done
  sleep 0.05
done
