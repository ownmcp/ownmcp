#!/usr/bin/env bash
set -euo pipefail
seconds=30
openbox &
manager=$!
end=$((SECONDS + seconds))
until answer=$(timeout 5 xprop -root _NET_SUPPORTING_WM_CHECK 2>&1) && [[ "$answer" == *"window id"* ]]; do
  if ! kill -0 "$manager" 2>/dev/null; then
    echo "::error::openbox ended before it managed the display ${DISPLAY:-none}."
    exit 1
  fi
  if [ "$SECONDS" -ge "$end" ]; then
    echo "::error::openbox does not manage the display ${DISPLAY:-none} within $seconds s, xprop says: ${answer:-nothing}"
    exit 1
  fi
  sleep 0.1
done
exec "$@"
