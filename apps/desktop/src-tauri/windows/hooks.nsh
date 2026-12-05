!macro NSIS_HOOK_PREUNINSTALL
  ${If} $UpdateMode <> 1
    !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
    System::Call 'Kernel32::SetEnvironmentVariable(t "OWNMCP_ENGINE", t "$INSTDIR\ownmcp-engine.exe")'
    nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "$$user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value; Get-CimInstance Win32_Process -Filter 'Name=''ownmcp-engine.exe''' | Where-Object { $$_.ExecutablePath -eq $$env:OWNMCP_ENGINE -and (Invoke-CimMethod -InputObject $$_ -MethodName GetOwnerSid).Sid -eq $$user } | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force; Wait-Process -Id $$_.ProcessId -Timeout 10 -ErrorAction SilentlyContinue }"`
    Pop $0
  ${EndIf}
!macroend
