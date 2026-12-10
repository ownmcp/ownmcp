param([string]$Work, [string]$Bun)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
[ComImport, Guid("55272A00-42CB-11CE-8135-00AA004BB851"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IPropertyBag {
  [PreserveSig] int Read([MarshalAs(UnmanagedType.LPWStr)] string name, out object value, IntPtr log);
  [PreserveSig] int Write([MarshalAs(UnmanagedType.LPWStr)] string name, ref object value);
}
public static class CaptiveProbeBag {
  public static string Read(object connection, string name) {
    IPropertyBag bag = connection as IPropertyBag;
    if (bag == null) return "no property bag";
    object value;
    int hr = bag.Read(name, out value, IntPtr.Zero);
    return hr == 0 ? Convert.ToString(value) : "hr 0x" + hr.ToString("X8");
  }
}
'@

function Get-OrError([scriptblock]$Read) {
  try { & $Read } catch { "error: $($_.Exception.Message)" }
}

$null = [Windows.Networking.Connectivity.NetworkInformation, Windows.Networking.Connectivity, ContentType = WindowsRuntime]

function Read-Nlm([string]$Step) {
  $nlm = [Activator]::CreateInstance([Type]::GetTypeFromCLSID([Guid]'DCB00C01-570F-4A9B-8D69-199FDBA5723B'))
  foreach ($connection in $nlm.GetNetworkConnections()) {
    [pscustomobject]@{
      step = $Step
      network = Get-OrError { $connection.GetNetwork().GetName() }
      connectivity = Get-OrError { '0x{0:X}' -f [int]$connection.GetConnectivity() }
      internetV4 = Get-OrError { [CaptiveProbeBag]::Read($connection, 'NA_InternetConnectivityV4') }
      internetV6 = Get-OrError { [CaptiveProbeBag]::Read($connection, 'NA_InternetConnectivityV6') }
    } | ConvertTo-Json -Compress
  }
  [pscustomobject]@{
    step = $Step
    winrtLevel = Get-OrError { [string][Windows.Networking.Connectivity.NetworkInformation]::GetInternetConnectionProfile().GetNetworkConnectivityLevel() }
    profileV4 = Get-OrError { [string](Get-NetConnectionProfile | Select-Object -First 1).IPv4Connectivity }
  } | ConvertTo-Json -Compress
}

$route = Get-NetRoute -DestinationPrefix 0.0.0.0/0 | Sort-Object RouteMetric | Select-Object -First 1
$address = (Get-NetIPAddress -InterfaceIndex $route.ifIndex -AddressFamily IPv4 | Select-Object -First 1).IPAddress
"probe host $address"
Read-Nlm 'baseline'
$key = 'HKLM:\SYSTEM\CurrentControlSet\Services\NlaSvc\Parameters\Internet'
function Read-Probe([string]$Label) {
  Get-ItemProperty $key | Select-Object @{ Name = 'registry'; Expression = { $Label } }, ActiveWebProbeHost, ActiveWebProbePath, ActiveWebProbeContent, EnableActiveProbing | ConvertTo-Json -Compress
}

function Show-Port80([string]$Label) {
  "port 80 listeners ($Label):"
  foreach ($listener in @(Get-NetTCPConnection -LocalPort 80 -State Listen -ErrorAction SilentlyContinue)) {
    $services = @(Get-CimInstance Win32_Service -Filter "ProcessId = $($listener.OwningProcess)" | ForEach-Object Name) -join ','
    [pscustomobject]@{
      address = $listener.LocalAddress
      pid = $listener.OwningProcess
      process = (Get-Process -Id $listener.OwningProcess -ErrorAction SilentlyContinue).ProcessName
      services = $services
    } | ConvertTo-Json -Compress
  }
  'http.sys listen list:'
  netsh http show iplisten
  'running web services:'
  Get-Service W3SVC, WAS, IISADMIN -ErrorAction SilentlyContinue | Select-Object Name, Status | ConvertTo-Json -Compress
}

$mode = Join-Path $Work 'ncsi-mode'
$serverLog = Join-Path $Work 'ncsi-server.log'
$serverErr = Join-Path $Work 'ncsi-server.err'
Set-Content -Path $mode -Value 'text:Microsoft Connect Test' -NoNewline

function Start-ProbeServer([string]$Port) {
  Remove-Item $serverLog, $serverErr -ErrorAction SilentlyContinue
  $process = Start-Process -FilePath $Bun -ArgumentList @("$PSScriptRoot\server.ts", $mode, $Port, $address) -PassThru -NoNewWindow -RedirectStandardOutput $serverLog -RedirectStandardError $serverErr
  foreach ($attempt in 1..50) {
    if ((Test-Path $serverLog) -and (Select-String -Path $serverLog -Pattern 'listening' -Quiet)) { return $process }
    if ($process.HasExited) { break }
    Start-Sleep -Milliseconds 200
  }
  Write-Host "server on ${address}:$Port did not start:"
  Get-Content $serverLog, $serverErr -ErrorAction SilentlyContinue | Write-Host
  Stop-Process -Id $process.Id -ErrorAction SilentlyContinue
  return $null
}

Read-Probe 'before'
Show-Port80 'before'
Stop-Service W3SVC, WAS -Force -ErrorAction SilentlyContinue
$port = '80'
$server = Start-ProbeServer $port
if ($null -eq $server) {
  'moving http.sys to 127.0.0.1 and restarting it'
  netsh http add iplisten ipaddress=127.0.0.1
  net stop http /y
  net start http
  Show-Port80 'after http.sys move'
  $server = Start-ProbeServer $port
}
if ($null -eq $server) {
  $port = '8080'
  'port 80 stays held; probing on 8080 with host:port in ActiveWebProbeHost'
  $server = Start-ProbeServer $port
}
if ($null -eq $server) { throw 'probe server did not start on port 80 or 8080' }
$probeHost = if ($port -eq '80') { $address } else { "${address}:$port" }
'server reached locally:'
(Invoke-WebRequest -UseBasicParsing -Uri "http://${address}:$port/connecttest.txt").Content
Set-ItemProperty $key -Name ActiveWebProbeHost -Value $probeHost
Set-ItemProperty $key -Name ActiveWebProbePath -Value 'connecttest.txt'
Set-ItemProperty $key -Name ActiveWebProbeContent -Value 'Microsoft Connect Test'
Set-ItemProperty $key -Name EnableActiveProbing -Value 1 -Type DWord
Read-Probe 'after'
if ((Get-ItemProperty $key).ActiveWebProbeHost -ne $probeHost) { throw "ActiveWebProbeHost is not $probeHost" }
foreach ($step in @('text:Microsoft Connect Test', 'redirect', '511', 'text:Welcome to the hotel network', 'text:Microsoft Connect Test')) {
  Set-Content -Path $mode -Value $step -NoNewline
  $before = @(Get-Content $serverLog).Count
  Restart-Service NlaSvc -Force
  Start-Sleep -Seconds 25
  Read-Nlm $step
  "probe requests during step: $(@(Get-Content $serverLog).Count - $before)"
}
Stop-Process -Id $server.Id -ErrorAction SilentlyContinue
'server requests:'
Get-Content $serverLog
