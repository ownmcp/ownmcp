#!/usr/bin/env bash
set -euo pipefail
list="$2"
webview=(libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev libxdo-dev libssl-dev xvfb dbus at-spi2-core x11-utils xauth xdotool imagemagick)
case "$list" in
  gnome-keyring) packages=(gnome-shell gnome-keyring dbus-bin xwayland libegl-mesa0 libgl1-mesa-dri) ;;
  platform) packages=("${webview[@]}" dbus-tests openbox sway fonts-wqy-microhei) ;;
  sessions) packages=("${webview[@]}" mutter gnome-shell gjs libglib2.0-bin) ;;
  *) echo "::error::There is no package list $list." && exit 1 ;;
esac
archives="$HOME/.cache/$list-debs"
apt=(-o "Dir::Cache::Archives=$archives" -o APT::Sandbox::User=root)
case "$1" in
  describe)
    prefix="$list-debs-${ImageOS:?}-"
    echo "path=$archives/*.deb"
    echo "prefix=$prefix"
    echo "key=$prefix$(apt-get install -s --no-install-recommends "${packages[@]}" | grep '^Inst ' | sha256sum | cut -c1-16)"
    ;;
  install)
    mkdir -p "$archives/partial"
    bun "$(dirname "$0")/../scripts/apt-get.ts" install --no-install-recommends "${apt[@]}" "${packages[@]}"
    sudo apt-get "${apt[@]}" autoclean
    ;;
  *) echo "::error::There is no action $1." && exit 1 ;;
esac
