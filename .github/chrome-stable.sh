#!/usr/bin/env bash
set -euo pipefail
current='^(15[89]|1[6-9][0-9]|[2-9][0-9]{2})\.'
mode=${1:-ensure}
recorded="$RUNNER_TEMP/chrome-build"
build() { /usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' '/Applications/Google Chrome.app/Contents/Info.plist' 2>/dev/null || echo none; }
updaterHome="$HOME/Library/Application Support/Google/GoogleUpdater"
updaterLabels() {
  { sudo launchctl print system; launchctl print "gui/$(id -u)"; ls /Library/LaunchDaemons /Library/LaunchAgents "$HOME/Library/LaunchAgents"; } 2>/dev/null |
    { grep -oE 'com\.google\.(GoogleUpdater|keystone)[A-Za-z0-9._-]*' || true; } | sed 's/\.plist$//' | sort -u
}
case "$mode" in
  hold)
    if [ "${GITHUB_ACTIONS:-}" != true ]; then
      echo "::error::hold changes the updater of this machine and runs only on GitHub Actions."
      exit 1
    fi
    found=$(updaterLabels)
    echo "Google updater labels at the job start: $(printf '%s' "${found:-none}" | tr '\n' ' ')"
    for label in $(printf '%s\n' "$found" com.google.GoogleUpdater.wake com.google.GoogleUpdater.wake.system | sort -u); do
      for domain in system "gui/$(id -u)"; do
        sudo launchctl disable "$domain/$label"
        sudo launchctl bootout "$domain/$label" 2>/dev/null || true
      done
    done
    pids=$(pgrep -f 'GoogleUpdater|GoogleSoftwareUpdate|ksfetch|ksinstall' || true)
    if [ -n "$pids" ]; then echo "$pids" | xargs sudo kill -9 || true; fi
    rm -rf "$updaterHome"
    mkdir -p "$(dirname "$updaterHome")"
    touch "$updaterHome"
    chflags uchg "$updaterHome"
    echo "Google updater install path blocked: $updaterHome"
    echo "Google Chrome bundle owner: $(stat -f %Su '/Applications/Google Chrome.app' 2>/dev/null || echo none)"
    build > "$recorded"
    echo "Google Chrome build at the job start: $(cat "$recorded")"
    exit 0
    ;;
  offline)
    if [ "${GITHUB_ACTIONS:-}" != true ]; then
      echo "::error::offline changes the Chrome policy of this machine and runs only on GitHub Actions."
      exit 1
    fi
    policy='/Library/Managed Preferences/com.google.Chrome.plist'
    sudo mkdir -p "$(dirname "$policy")"
    echo '{"ProxySettings":{"ProxyMode":"fixed_servers","ProxyServer":"127.0.0.1:9"}}' | sudo plutil -convert xml1 -o "$policy" -
    sudo chmod 644 "$policy"
    sudo killall cfprefsd
    echo "Google Chrome reaches local addresses alone: $(plutil -convert json -o - "$policy")"
    exit 0
    ;;
  unchanged)
    if [ ! -f "$recorded" ]; then
      echo "::error::No Chrome build was recorded at the job start."
      exit 1
    fi
    before=$(cat "$recorded")
    now=$(build)
    found=$(updaterLabels)
    echo "Google updater labels now: $(printf '%s' "${found:-none}" | tr '\n' ' ')"
    echo "Google Chrome build at the job start: $before, now: $now"
    if [ "$before" != "$now" ]; then
      echo "::error::Google Chrome changed from $before to $now during the job."
      exit 1
    fi
    exit 0
    ;;
esac
case "$RUNNER_OS" in
  macOS)
    chrome='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    version() { "$chrome" --version | sed -n 's/^Google Chrome //p'; }
    if [ ! -x "$chrome" ] || ! version | grep -Eq "$current"; then
      brew install --cask google-chrome || brew upgrade --cask google-chrome
      build > "$recorded"
      echo "Google Chrome build after the install: $(cat "$recorded")"
    fi
    ;;
  Linux)
    chrome=/opt/google/chrome/chrome
    version() { "$chrome" --version | sed -n 's/^Google Chrome //p'; }
    packages=(xterm)
    if [ ! -x "$chrome" ] || ! version | grep -Eq "$current"; then
      package=$(mktemp --suffix=.deb)
      chmod 644 "$package"
      curl -fsSL --retry 2 --max-time 120 -o "$package" https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb
      packages+=("$package")
    fi
    bun "$(dirname "$0")/../scripts/apt-get.ts" install --no-install-recommends "${packages[@]}"
    ;;
  Windows)
    chrome="$(cygpath -u "$PROGRAMFILES")/Google/Chrome/Application/chrome.exe"
    version() { powershell.exe -NoProfile -NonInteractive -Command "(Get-Item -LiteralPath '$(cygpath -w "$chrome")').VersionInfo.ProductVersion" | tr -d '\r'; }
    if [ ! -f "$chrome" ] || ! version | grep -Eq "$current"; then
      msi="$RUNNER_TEMP/chrome.msi"
      curl -fsSL --retry 3 -o "$msi" https://dl.google.com/dl/chrome/install/googlechromestandaloneenterprise64.msi
      powershell.exe -NoProfile -NonInteractive -Command "\$install = Start-Process msiexec.exe -ArgumentList @('/i', '\"$(cygpath -w "$msi")\"', '/qn', '/norestart') -Wait -PassThru; if (\$install.ExitCode -notin 0, 3010) { exit \$install.ExitCode }"
    fi
    "$chrome" --headless --user-data-dir="$(cygpath -w "$(mktemp -d)")" --dump-dom about:blank > /dev/null
    ;;
esac
echo "Google Chrome $(version)"
version | grep -Eq "$current"
