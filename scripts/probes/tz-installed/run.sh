#!/usr/bin/env bash
set -euo pipefail
bundle="$(cd "$1" && pwd)"
reference="$2"
log="$3"
case "$RUNNER_OS" in
  Linux)
    sudo apt-get install -y --no-install-recommends "$(ls "$bundle"/deb/*.deb)"
    engine=/usr/bin/ownmcp-engine ;;
  Windows)
    MSYS_NO_PATHCONV=1 "$(ls "$bundle"/nsis/*-setup.exe)" /S
    engine="$LOCALAPPDATA/OwnMCP/ownmcp-engine.exe" ;;
  macOS)
    mount=$(mktemp -d)
    hdiutil attach -readonly -nobrowse -mountpoint "$mount" "$(ls "$bundle"/dmg/*.dmg)" > /dev/null
    mkdir -p "$HOME/Applications"
    ditto "$mount/OwnMCP.app" "$HOME/Applications/OwnMCP.app"
    hdiutil detach "$mount" > /dev/null
    engine="$HOME/Applications/OwnMCP.app/Contents/MacOS/ownmcp-engine" ;;
esac
digest() { if command -v sha256sum > /dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi; }
work=$(mktemp -d)
cd "$work"
{
  echo "engine $engine"
  digest "$engine"
  for file in "$reference"/*.json; do digest "$file"; done
} | tee "$log"
set +e
TZ=Pacific/Honolulu OWNMCP_PROBE=1 "$engine" probe time "$reference" | tee -a "$log"
status=${PIPESTATUS[0]}
set -e
echo "exit $status" | tee -a "$log"
exit "$status"
