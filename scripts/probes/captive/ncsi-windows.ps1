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
Get-ItemProperty $key | Select-Object ActiveWebProbeHost, ActiveWebProbePath, ActiveWebProbeContent, EnableActiveProbing | ConvertTo-Json -Compress
$mode = Join-Path $Work 'ncsi-mode'
Set-Content -Path $mode -Value 'text:Microsoft Connect Test' -NoNewline
$server = Start-Process -FilePath $Bun -ArgumentList @("$PSScriptRoot\server.ts", $mode, '80', '0.0.0.0') -PassThru -NoNewWindow -RedirectStandardOutput (Join-Path $Work 'ncsi-server.log')
Start-Sleep -Seconds 2
Set-ItemProperty $key -Name ActiveWebProbeHost -Value $address
Set-ItemProperty $key -Name ActiveWebProbePath -Value 'connecttest.txt'
Set-ItemProperty $key -Name ActiveWebProbeContent -Value 'Microsoft Connect Test'
Set-ItemProperty $key -Name EnableActiveProbing -Value 1 -Type DWord
foreach ($step in @('text:Microsoft Connect Test', 'redirect', '511', 'text:Welcome to the hotel network', 'text:Microsoft Connect Test')) {
  Set-Content -Path $mode -Value $step -NoNewline
  Restart-Service NlaSvc -Force
  Start-Sleep -Seconds 25
  Read-Nlm $step
}
Stop-Process -Id $server.Id
'server requests:'
Get-Content (Join-Path $Work 'ncsi-server.log')
