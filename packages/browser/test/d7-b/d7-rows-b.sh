#!/usr/bin/env bash
out=$(mkdir -p "${1:?usage: d7-rows-b.sh <out dir> [rows...]}" && cd "$1" && pwd)
shift
here=$(cd "$(dirname "$0")" && pwd)
case "$(uname -s)" in
  Linux) default="R0 O4 O4wm O5 O10a O10b O10d O10g O10h" ;;
  Darwin) default="R0 O10d O10f O10h" ;;
  *) default="R0 O6 O9 O10c O10c0 O10d O10e O10h" ;;
esac
rows=${*:-$default}
limit=$(command -v timeout || command -v gtimeout || true)
win=$(cygpath -w "$here/d7win.exe" 2>/dev/null || echo "$here/d7win.exe")
${limit:+$limit 200} bun packages/browser/test/d7-probe.ts --option R0 --label warmup --out "$out/warmup" ${D7_EXECUTABLE:+--executable "$D7_EXECUTABLE"} > "$out/warmup.log" 2>&1 || true
for row in $rows; do
  for fault in no yes; do
    mkdir -p "$out/helpers/$row-$fault"
    export D7_OUT=$(cygpath -w "$out/helpers/$row-$fault" 2>/dev/null || echo "$out/helpers/$row-$fault")
    args=(--out "$out" --label "$row")
    case $row in
      R0) args+=(--option R0) ;;
      O4) args+=(--option HEADED --wrap "[\"$here/own-xvfb.sh\"]") ;;
      O4wm) args+=(--option HEADED --env D7_WM=openbox --wrap "[\"$here/own-xvfb.sh\"]") ;;
      O5) args+=(--option HEADED --flag=--ozone-platform=wayland --wrap "[\"$here/own-weston.sh\"]") ;;
      O10a) args+=(--option HEADED --flag=--ozone-platform=headless --flag=--ozone-override-screen-size=1280,1024) ;;
      O10b) args+=(--option HEADED --flag=--window-workspace=1) ;;
      O10d)
        args+=(--option HEADED --executable "${D7_HEADLESS_SHELL:?set D7_HEADLESS_SHELL}")
        [ "$fault" = yes ] && args=(--out "$out" --label O10dF --option HEADED --executable "$D7_HEADLESS_SHELL" --flag=--enable-begin-frame-control) && fault=planted
        ;;
      O10g) args+=(--option HEADED --after "[\"$here/linux-unmap.sh\",\"{pid}\"]") ;;
      O10h) args+=(--option O10h) ;;
      O6) args+=(--option HEADED --wrap "[\"${win//\\/\\\\}\",\"desktop\",\"d7probe$RANDOM\"]") ;;
      O9) args+=(--option HEADED --after "[\"${win//\\/\\\\}\",\"cloak\",\"{pid}\"]") ;;
      O10c) args+=(--option HEADED --flag=--window-position=-32000,-32000 --flag=--disable-features=CalculateNativeWinOcclusion) ;;
      O10c0) args+=(--option HEADED --flag=--window-position=-32000,-32000) ;;
      O10e) args+=(--option HEADED --after "[\"${win//\\/\\\\}\",\"hide\",\"{pid}\"]") ;;
      O10f) args+=(--option HEADED --after "[\"osascript\",\"-l\",\"JavaScript\",\"$here/mac-hide.js\",\"{pid}\"]") ;;
      *) echo "unknown row $row"; continue ;;
    esac
    [ "$fault" = yes ] && args+=(--fault)
    [ -n "${D7_EXECUTABLE:-}" ] && [ "$row" != O10d ] && args+=(--executable "$D7_EXECUTABLE")
    ${limit:+$limit 200} bun packages/browser/test/d7-probe.ts "${args[@]}" 2>&1 | tee -a "$out/rows.log" | grep '^D7-MATRIX ' >> "$out/rows.jsonl"
  done
done
echo "D7-ROWS-DONE $(wc -l < "$out/rows.jsonl")"
