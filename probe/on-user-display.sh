#!/bin/bash
[ "$(uname)" = Linux ] || exec "$@"
exec xvfb-run -a -s "-screen 0 1280x1024x24 -noreset" bash -c 'openbox & until xprop -root _NET_SUPPORTING_WM_CHECK | grep -q "window id"; do sleep 0.1; done; "$@"' run "$@"
