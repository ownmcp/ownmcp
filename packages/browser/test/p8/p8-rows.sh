#!/usr/bin/env bash
out=$(mkdir -p "${1:?usage: p8-rows.sh <out dir> [rows...]}" && cd "$1" && pwd)
shift
here=$(cd "$(dirname "$0")" && pwd)
case "$(uname -s)" in
  Linux) default="R0 R0p P-O4wm P-O4wmf P-O4wmr" ;;
  Darwin) default="R0 R0p P-O1r P-O1s" ;;
  *) default="R0 R0p P-O6 P-O6f P-O6r" ;;
esac
rows=${*:-$default}
limit=$(command -v timeout || command -v gtimeout || true)
tool=$(cygpath -w "$here/d7win.exe" 2>/dev/null || echo "$here/d7win.exe")
probe() { ${limit:+$limit 300} bun packages/browser/test/d7-probe.ts --deadline 280 "$@"; }
probe --option R0 --label warmup --out "$out/warmup" ${D7_EXECUTABLE:+--executable "$D7_EXECUTABLE"} > "$out/warmup.log" 2>&1 || true
for row in $rows; do
  for fault in no yes; do
    args=(--out "$out" --label "$row")
    case $row in
      R0) args+=(--option R0) ;;
      R0p) args+=(--option PF) ;;
      P-O6) args+=(--option PB --desktop "p8desk$RANDOM" --desktop-tool "$tool") ;;
      P-O6f) args+=(--option PF --desktop "p8desk$RANDOM" --desktop-tool "$tool") ;;
      P-O6r) args+=(--option PB --restart --desktop "p8desk$RANDOM" --desktop-tool "$tool") ;;
      P-O4wm) args+=(--option PB --env D7_WM=openbox --xvfb "$here/own-xvfb.sh") ;;
      P-O4wmf) args+=(--option PF --env D7_WM=openbox --xvfb "$here/own-xvfb.sh") ;;
      P-O4wmr) args+=(--option PB --restart --env D7_WM=openbox --xvfb "$here/own-xvfb.sh") ;;
      P-O1r) args+=(--option PH --restart) ;;
      P-O1s) args+=(--option PH --restart --stub --flag=--enable-unsafe-extension-debugging) ;;
      *) echo "unknown row $row"; continue ;;
    esac
    [ "$fault" = yes ] && args+=(--fault)
    [ -n "${D7_EXECUTABLE:-}" ] && args+=(--executable "$D7_EXECUTABLE")
    probe "${args[@]}" 2>&1 | tee -a "$out/rows.log" | grep '^D7-MATRIX ' >> "$out/rows.jsonl"
  done
done
echo "P8-ROWS-DONE $(wc -l < "$out/rows.jsonl")"
