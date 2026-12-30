#!/usr/bin/env bash
set -euo pipefail
seconds=60
XDG_RUNTIME_DIR=$(mktemp -d)
export XDG_RUNTIME_DIR
unset DISPLAY WAYLAND_DISPLAY
desktop="$XDG_RUNTIME_DIR/desktop"
mkdir -p "$desktop/applications" "$desktop/glib-2.0/settings"
printf '[Desktop Entry]\nType=Application\nName=OwnMCP\nExec=true\n' > "$desktop/applications/ownmcp.desktop"
printf '[org/gnome/desktop/interface]\nenable-hot-corners=false\n' > "$desktop/glib-2.0/settings/keyfile"
log="$XDG_RUNTIME_DIR/gnome-shell.log"
XDG_DATA_HOME="$desktop" XDG_CONFIG_HOME="$desktop" GSETTINGS_BACKEND=keyfile XDG_SESSION_TYPE=wayland XDG_CURRENT_DESKTOP=GNOME gnome-shell --headless --virtual-monitor 1280x800 --wayland > "$log" 2>&1 &
shell=$!
end=$((SECONDS + seconds))
until [ -S "$XDG_RUNTIME_DIR/wayland-0" ] && timeout 5 gdbus wait --session --timeout 1 org.gnome.Mutter.RemoteDesktop 2>/dev/null; do
  if ! kill -0 "$shell" 2>/dev/null || [ "$SECONDS" -ge "$end" ]; then
    cat "$log"
    echo "::error::GNOME Shell shows no desktop within $seconds s."
    exit 1
  fi
  sleep 0.1
done
export WAYLAND_DISPLAY=wayland-0
exec "$@"
