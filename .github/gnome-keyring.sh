#!/usr/bin/env bash
set -euo pipefail
packages=(gnome-shell gnome-keyring dbus-bin xwayland libegl-mesa0 libgl1-mesa-dri)
archives="$HOME/.cache/gnome-keyring-debs"
apt=(-o "Dir::Cache::Archives=$archives" -o APT::Sandbox::User=root)
if [ "${1:-}" = describe ]; then
  prefix="gnome-keyring-debs-${ImageOS:?}-"
  echo "path=$archives/*.deb"
  echo "prefix=$prefix"
  echo "key=$prefix$(apt-get install -s --no-install-recommends "${packages[@]}" | grep '^Inst ' | sha256sum | cut -c1-16)"
  exit
fi
mkdir -p "$archives/partial"
sudo apt-get install -y --no-install-recommends "${apt[@]}" "${packages[@]}"
sudo apt-get "${apt[@]}" autoclean
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
OWNMCP_KEYRING_FIXTURE=1 dbus-run-session -- bun test --timeout 300000 ./packages/browser/test/keyring.ts
