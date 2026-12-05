#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

test "$(bun --version)" = 1.4.5
bun install --frozen-lockfile --ignore-scripts
bun build --compile probe.ts --outfile=dist/tz-probe.exe
export TZ=Pacific/Honolulu
./dist/tz-probe.exe dist/reference
