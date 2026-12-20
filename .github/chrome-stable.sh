#!/usr/bin/env bash
set -euo pipefail
current='^(15[89]|1[6-9][0-9]|[2-9][0-9]{2})\.'
mode=${1:-ensure}
recorded="$RUNNER_TEMP/chrome-build"
build() { /usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' '/Applications/Google Chrome.app/Contents/Info.plist' 2>/dev/null || echo none; }
updaterLabels() {
  { sudo launchctl print system; launchctl print "gui/$(id -u)"; ls /Library/LaunchDaemons /Library/LaunchAgents ~/Library/LaunchAgents; } 2>/dev/null |
    grep -oE 'com\.google\.(GoogleUpdater|keystone)[A-Za-z0-9._-]*' | sed 's/\.plist$//' | sort -u
}
case "$mode" in
  hold)
    labels=$(updaterLabels)
    for label in $labels; do
      for domain in system "gui/$(id -u)"; do
        sudo launchctl disable "$domain/$label"
        sudo launchctl bootout "$domain/$label" 2>/dev/null || true
      done
    done
    pids=$(pgrep -f 'GoogleUpdater|GoogleSoftwareUpdate|ksfetch|ksinstall' || true)
    if [ -n "$pids" ]; then echo "$pids" | xargs sudo kill -9 || true; fi
    build > "$recorded"
    echo "Google updater jobs disabled: ${labels:-none}"
    echo "Google Chrome build at the job start: $(cat "$recorded")"
    exit 0
    ;;
  unchanged)
    before=$(cat "$recorded")
    now=$(build)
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
    if [ ! -x "$chrome" ] || ! version | grep -Eq "$current"; then
      package=$(mktemp --suffix=.deb)
      chmod 644 "$package"
      curl -fsSL --retry 3 -o "$package" https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb
      sudo apt-get install -y "$package"
    fi
    sudo apt-get install -y --no-install-recommends xterm
    ;;
  Windows)
    chrome="$(cygpath -u "$PROGRAMFILES")/Google/Chrome/Application/chrome.exe"
    version() { powershell.exe -NoProfile -NonInteractive -Command "(Get-Item -LiteralPath '$(cygpath -w "$chrome")').VersionInfo.ProductVersion" | tr -d '\r'; }
    if [ ! -f "$chrome" ] || ! version | grep -Eq "$current"; then
      msi="$RUNNER_TEMP/chrome.msi"
      curl -fsSL --retry 3 -o "$msi" https://dl.google.com/dl/chrome/install/googlechromestandaloneenterprise64.msi
      powershell.exe -NoProfile -NonInteractive -Command "\$install = Start-Process msiexec.exe -ArgumentList @('/i', '\"$(cygpath -w "$msi")\"', '/qn', '/norestart') -Wait -PassThru; if (\$install.ExitCode -notin 0, 3010) { exit \$install.ExitCode }"
    fi
    ;;
esac
echo "Google Chrome $(version)"
version | grep -Eq "$current"
