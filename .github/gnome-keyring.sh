#!/usr/bin/env bash
set -euo pipefail
sudo apt-get install -y --no-install-recommends gnome-shell gnome-keyring dbus-bin xwayland libegl-mesa0 libgl1-mesa-dri
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
OWNMCP_KEYRING_FIXTURE=1 dbus-run-session -- bun test --timeout 300000 ./packages/browser/test/keyring.ts
