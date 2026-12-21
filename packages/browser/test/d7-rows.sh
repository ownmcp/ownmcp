#!/usr/bin/env bash
out=${1:?usage: d7-rows.sh <out dir> [rows...]}
shift
rows=${*:-R0 R1 O1 O2 O3 O3F O7 O8}
mkdir -p "$out"
for row in $rows; do
  for fault in no yes; do
    args=(--option "$row" --out "$out")
    [ "$fault" = yes ] && args+=(--fault)
    case "$row" in O3*) args+=(--reference "$out/R0.json") ;; esac
    [ -n "${D7_EXECUTABLE:-}" ] && args+=(--executable "$D7_EXECUTABLE")
    [ -n "${D7_DEADLINE:-}" ] && args+=(--deadline "$D7_DEADLINE")
    bun packages/browser/test/d7-probe.ts "${args[@]}" 2>&1 | tee -a "$out/rows.log" | grep '^D7-MATRIX ' >> "$out/rows.jsonl"
  done
done
echo "D7-ROWS-DONE $(wc -l < "$out/rows.jsonl")"
