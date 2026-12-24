param(
    [Parameter(Mandatory)][ValidateSet('Start', 'Serve', 'Stop')][string]$Action,
    [string]$Directory = 'C:\Users\Public\ownmcp-pipe-fixture',
    [string]$Name,
    [string]$Result
)

$ErrorActionPreference = 'Stop'
trap {
    [Console]::Error.WriteLine("$($_.Exception.Message)`n$($_.ScriptStackTrace)")
    exit 1
}
$pinned = '7.7.0'
$account = 'ownmcpforeign'

if ("$($PSVersionTable.PSVersion)" -ne $pinned) {
    throw "PowerShell $($PSVersionTable.PSVersion) runs the fixture, and the fixture requires $pinned."
}

function New-Secret {
    $bytes = [byte[]]::new(24)
    [System.Security.Cryptography.RandomNumberGenerator]::Fill($bytes)
    $secret = [securestring]::new()
    foreach ($character in ([Convert]::ToBase64String($bytes) + 'a1!').ToCharArray()) { $secret.AppendChar($character) }
    $secret.MakeReadOnly()
    $secret
}

function Wait-Ready($Child, $Path, $Label) {
    $deadline = [DateTime]::UtcNow.AddSeconds(60)
    while (-not (Test-Path -LiteralPath $Path)) {
        if ($Child.HasExited) { throw "The $Label child exited with code $($Child.ExitCode) before it was ready." }
        if ([DateTime]::UtcNow -gt $deadline) { throw "The $Label child wrote no SID to $Path within 60 s." }
        Start-Sleep -Milliseconds 100
    }
    $reader = [System.IO.StreamReader]::new([System.IO.FileStream]::new($Path, 'Open', 'Read', 'ReadWrite, Delete'))
    try { $reader.ReadToEnd().Trim() } finally { $reader.Dispose() }
}

function Confirm-Identity($Child, $Reported, $Expected, $Label) {
    $process = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $($Child.Id)"
    $owner = (Invoke-CimMethod -InputObject $process -MethodName GetOwnerSid).Sid
    if ($owner -ne $Expected) { throw "The $Label child runs as $owner, and the fixture expects $Expected." }
    if ($Reported -ne $Expected) { throw "The $Label child reports $Reported, and the fixture expects $Expected." }
}

function Start-Fixture($Directory) {
    $current = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $secret = New-Secret
    $user = New-LocalUser -Name $account -Password $secret -AccountNeverExpires
    $credential = [System.Management.Automation.PSCredential]::new($account, $secret)
    New-Item -ItemType Directory -Force -Path $Directory | Out-Null
    $copy = Join-Path $Directory 'foreign-pipe.ps1'
    Copy-Item -LiteralPath $PSCommandPath -Destination $copy
    $executable = [Environment]::ProcessPath
    $foreign = @{ Pipe = "dev.ownmcp.desktop-$current"; Result = Join-Path $Directory 'foreign' }
    $control = @{ Pipe = "ownmcp-control-$PID-$current"; Result = Join-Path $Directory 'control' }
    $arguments = { param($Pipe, $Path) '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $copy, '-Action', 'Serve', '-Name', $Pipe, '-Result', $Path }
    $foreignChild = Start-Process -FilePath $executable -Credential $credential -WorkingDirectory $Directory -PassThru -ArgumentList (& $arguments $foreign.Pipe $foreign.Result)
    $controlChild = Start-Process -FilePath $executable -WorkingDirectory $Directory -PassThru -ArgumentList (& $arguments $control.Pipe $control.Result)
    $reported = Wait-Ready -Child $foreignChild -Path "$($foreign.Result).ready" -Label 'foreign'
    Confirm-Identity -Child $foreignChild -Reported $reported -Expected $user.SID.Value -Label 'foreign'
    $reported = Wait-Ready -Child $controlChild -Path "$($control.Result).ready" -Label 'control'
    Confirm-Identity -Child $controlChild -Reported $reported -Expected $current -Label 'control'
    if ($env:GITHUB_ENV) {
        Add-Content -LiteralPath $env:GITHUB_ENV -Value @(
            "OWNMCP_FOREIGN_PIPE=\\.\pipe\$($foreign.Pipe)",
            "OWNMCP_FOREIGN_RESULT=$($foreign.Result)",
            "OWNMCP_CONTROL_PIPE=\\.\pipe\$($control.Pipe)",
            "OWNMCP_CONTROL_RESULT=$($control.Result)"
        )
    }
}

function Invoke-PipeServer($Name, $Result) {
    $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    $everyone = [System.Security.Principal.SecurityIdentifier]::new([System.Security.Principal.WellKnownSidType]::WorldSid, $null)
    $security = [System.IO.Pipes.PipeSecurity]::new()
    $security.SetOwner($identity)
    $security.AddAccessRule([System.IO.Pipes.PipeAccessRule]::new($everyone, [System.IO.Pipes.PipeAccessRights]::ReadWrite, [System.Security.AccessControl.AccessControlType]::Allow))
    $security.AddAccessRule([System.IO.Pipes.PipeAccessRule]::new($identity, [System.IO.Pipes.PipeAccessRights]::FullControl, [System.Security.AccessControl.AccessControlType]::Allow))
    $instance = {
        [System.IO.Pipes.NamedPipeServerStreamAcl]::Create(
            $Name,
            [System.IO.Pipes.PipeDirection]::InOut,
            2,
            [System.IO.Pipes.PipeTransmissionMode]::Byte,
            [System.IO.Pipes.PipeOptions]::None,
            4096,
            4096,
            $security,
            [System.IO.HandleInheritability]::None,
            [System.IO.Pipes.PipeAccessRights]0
        )
    }
    $busy = & $instance
    Set-Content -LiteralPath "$Result.pid" -Value $PID
    Set-Content -LiteralPath "$Result.partial" -Value $identity.Value
    Move-Item -LiteralPath "$Result.partial" -Destination "$Result.ready"
    $busy.WaitForConnection()
    Start-Sleep -Milliseconds 300
    $server = & $instance
    $server.WaitForConnection()
    $buffer = [byte[]]::new(4096)
    $total = 0
    while ($true) {
        try { $read = $server.Read($buffer, 0, $buffer.Length) } catch [System.IO.IOException] { break }
        if ($read -le 0) { break }
        $total += $read
    }
    Set-Content -LiteralPath $Result -Value $total
}

function Get-FixtureChild($Directory) {
    $copy = Join-Path $Directory 'foreign-pipe.ps1'
    @(Get-CimInstance -ClassName Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($copy) })
}

function Stop-Fixture($Directory) {
    $children = Get-FixtureChild -Directory $Directory
    foreach ($child in $children) { Stop-Process -Id $child.ProcessId -Force -ErrorAction SilentlyContinue }
    foreach ($child in $children) { Wait-Process -Id $child.ProcessId -Timeout 30 -ErrorAction SilentlyContinue }
    $sid = (Get-LocalUser -Name $account -ErrorAction SilentlyContinue).SID.Value
    $profileFilter = "SID = '$sid'"
    if ($sid) { Get-CimInstance -ClassName Win32_UserProfile -Filter $profileFilter | Remove-CimInstance -ErrorAction Continue }
    Remove-LocalUser -Name $account -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $Directory -Recurse -Force -ErrorAction SilentlyContinue
    $left = @(Get-FixtureChild -Directory $Directory | ForEach-Object { "the child $($_.ProcessId)" })
    if ($sid) { $left += @(Get-CimInstance -ClassName Win32_UserProfile -Filter $profileFilter | ForEach-Object { "the profile $($_.LocalPath)" }) }
    if (Get-LocalUser -Name $account -ErrorAction SilentlyContinue) { $left += "the account $account" }
    if (Test-Path -LiteralPath $Directory) { $left += "the directory $Directory" }
    if ($left.Count -gt 0) { throw "The fixture still has $($left -join ', ')." }
}

switch ($Action) {
    'Start' { Start-Fixture -Directory $Directory }
    'Serve' { Invoke-PipeServer -Name $Name -Result $Result }
    'Stop' { Stop-Fixture -Directory $Directory }
}
