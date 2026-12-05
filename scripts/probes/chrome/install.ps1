$ErrorActionPreference = 'Stop'
$paths = @(
  "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
  "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
  "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe"
)
function Find-Chrome {
  $paths | Where-Object { (Test-Path $_) -and ([version](Get-Item $_).VersionInfo.ProductVersion).Major -ge 158 } | Select-Object -First 1
}
$chrome = Find-Chrome
if (!$chrome) {
  $msi = Join-Path $env:RUNNER_TEMP 'probe-google-chrome-stable.msi'
  Invoke-WebRequest 'https://dl.google.com/dl/chrome/install/googlechromestandaloneenterprise64.msi' -OutFile $msi
  $install = Start-Process msiexec.exe -ArgumentList @('/i', "`"$msi`"", '/qn', '/norestart') -Wait -PassThru
  if ($install.ExitCode -notin 0, 3010) { throw "Chrome Stable installer exit $($install.ExitCode)" }
  $chrome = Find-Chrome
}
if (!$chrome) { throw 'Google Chrome Stable M158 or later is unavailable' }
$version = (Get-Item $chrome).VersionInfo
Write-Output "$($version.ProductName) $($version.ProductVersion) [$chrome]"
"PROBE_CHROME=$chrome" >> $env:GITHUB_ENV
"PROBE_CHROME_VERSION=$($version.ProductVersion)" >> $env:GITHUB_ENV
