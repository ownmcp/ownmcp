param([string]$Name, [string]$Result)

$everyone = New-Object System.Security.Principal.SecurityIdentifier([System.Security.Principal.WellKnownSidType]::WorldSid, $null)
$security = New-Object System.IO.Pipes.PipeSecurity
$security.AddAccessRule((New-Object System.IO.Pipes.PipeAccessRule($everyone, [System.IO.Pipes.PipeAccessRights]::ReadWrite, [System.Security.AccessControl.AccessControlType]::Allow)))
$server = New-Object System.IO.Pipes.NamedPipeServerStream($Name, [System.IO.Pipes.PipeDirection]::InOut, 1, [System.IO.Pipes.PipeTransmissionMode]::Byte, [System.IO.Pipes.PipeOptions]::None, 4096, 4096, $security)
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
Set-Content -Path "$Result.ready" -Value $user
$server.WaitForConnection()
$buffer = New-Object byte[] 4096
$total = 0
try {
    while (($read = $server.Read($buffer, 0, $buffer.Length)) -gt 0) { $total += $read }
} catch {
}
Set-Content -Path $Result -Value $total
