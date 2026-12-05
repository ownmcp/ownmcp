#!/usr/bin/env bash
set -euo pipefail

case "$(uname -s)" in
  Darwin)
    app='/Applications/Google Chrome.app'
    chrome="$app/Contents/MacOS/Google Chrome"
    if [[ ! -x "$chrome" ]] || ! "$chrome" --version | grep -Eq '^Google Chrome (15[89]|1[6-9][0-9]|[2-9][0-9][0-9])\.'; then
      brew install --cask google-chrome || brew upgrade --cask google-chrome
    fi
    "$chrome" --version
    ;;
  Linux)
    chrome=$(command -v google-chrome-stable || true)
    if [[ -z "$chrome" ]] || ! "$chrome" --version | grep -Eq '^Google Chrome (15[89]|1[6-9][0-9]|[2-9][0-9][0-9])\.'; then
      package=$(mktemp --suffix=.deb)
      trap 'rm -f "$package"' EXIT
      chmod 644 "$package"
      curl -fsSL https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb -o "$package"
      sudo apt-get update -qq
      sudo apt-get install -y "$package"
      chrome=$(command -v google-chrome-stable)
    fi
    "$chrome" --version
    if ! command -v Xvfb || ! command -v openbox || ! command -v xterm; then
      sudo apt-get update -qq
      sudo apt-get install -y xvfb xauth openbox xterm x11-utils
    fi
    ;;
  *) exit 1 ;;
esac

if [[ -n "${GITHUB_ENV:-}" ]]; then
  echo "PROBE_CHROME=$chrome" >> "$GITHUB_ENV"
fi
