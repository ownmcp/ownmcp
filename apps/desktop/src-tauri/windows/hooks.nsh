!macro NSIS_HOOK_PREUNINSTALL
  ${If} $UpdateMode <> 1
    !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
    InitPluginsDir
    FileOpen $R9 "$PLUGINSDIR\stop-engines.ps1" w
    FileWrite $R9 `param($$engine)$\r$\n`
    FileWrite $R9 `$$user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value$\r$\n`
    FileWrite $R9 `$$installed = Get-CimInstance Win32_Process -Filter "Name='ownmcp-engine.exe'" | Where-Object { $$_.ExecutablePath -eq $$engine -and (Invoke-CimMethod -InputObject $$_ -MethodName GetOwnerSid).Sid -eq $$user }$\r$\n`
    FileWrite $R9 `foreach ($$found in @($$installed)) {$\r$\n`
    FileWrite $R9 `  try {$\r$\n`
    FileWrite $R9 `    $$process = [Diagnostics.Process]::GetProcessById($$found.ProcessId)$\r$\n`
    FileWrite $R9 `    $$null = $$process.Handle$\r$\n`
    FileWrite $R9 `    if ($$process.Path -eq $$engine -and [Math]::Abs(($$process.StartTime - $$found.CreationDate).TotalMilliseconds) -lt 1) {$\r$\n`
    FileWrite $R9 `      $$process.Kill()$\r$\n`
    FileWrite $R9 `      $$null = $$process.WaitForExit(10000)$\r$\n`
    FileWrite $R9 `    }$\r$\n`
    FileWrite $R9 `  } catch {}$\r$\n`
    FileWrite $R9 `}$\r$\n`
    FileClose $R9
    StrCpy $R8 "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
    ${If} ${RunningX64}
      StrCpy $R8 "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
    ${EndIf}
    nsExec::Exec `"$R8" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\stop-engines.ps1" "$INSTDIR\ownmcp-engine.exe"`
    Pop $R9
    Delete "$INSTDIR\ownmcp-engine.exe"
    ${If} ${FileExists} "$INSTDIR\ownmcp-engine.exe"
      Abort "OwnMCP could not remove $INSTDIR\ownmcp-engine.exe because a process still uses it."
    ${EndIf}
    StrCpy $R7 0
    ${Do}
      Delete "$INSTDIR\${MAINBINARYNAME}.exe"
      ${IfNot} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
        ${Break}
      ${EndIf}
      IntOp $R7 $R7 + 1
      ${If} $R7 >= 100
        Abort "OwnMCP could not remove $INSTDIR\${MAINBINARYNAME}.exe because a process still uses it."
      ${EndIf}
      Sleep 100
    ${Loop}
  ${EndIf}
!macroend
