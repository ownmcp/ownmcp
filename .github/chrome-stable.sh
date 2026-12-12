#!/usr/bin/env bash
set -euo pipefail
current='^(15[89]|1[6-9][0-9]|[2-9][0-9]{2})\.'
case "$RUNNER_OS" in
  macOS)
    chrome='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    version() { "$chrome" --version | sed -n 's/^Google Chrome //p'; }
    if [ ! -x "$chrome" ] || ! version | grep -Eq "$current"; then
      brew install --cask google-chrome || brew upgrade --cask google-chrome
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
    powershell.exe -NoProfile -NonInteractive -Command "\$ErrorActionPreference = 'Stop'; Update-MpSignature; Set-MpPreference -SignatureUpdateInterval 0 -SignatureScheduleDay 8 -SignatureUpdateCatchupInterval 0; Stop-Service -Name StorSvc, wuauserv -Force; Set-Service -Name StorSvc -StartupType Disabled; Set-Service -Name wuauserv -StartupType Disabled"
    ;;
esac
echo "Google Chrome $(version)"
version | grep -Eq "$current"
