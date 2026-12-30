!define AT_EACH_LOGON "Software\Microsoft\Windows\CurrentVersion\Run"
!define ONCE_AT_LOGON "Software\Microsoft\Windows\CurrentVersion\RunOnce"
!define LONGEST_COMMAND_AT_LOGON 260
!define NATIVE_HOST "Software\Google\Chrome\NativeMessagingHosts\dev.ownmcp.companion"
!define NATIVE_HOST_FILE "dev.ownmcp.companion.json"

Var AsideNumber
Var EarlierFolder
Var PutBackCommand
Var StillAside
Var WasRegistered

!macro EACH_PROGRAM_FILE_APP_LAST action
  !insertmacro ${action} "ownmcp-sqlcipher.node"
  !insertmacro ${action} "ownmcp-icu.dll"
  !insertmacro ${action} "icudt79l.dat"
  !insertmacro ${action} "ownmcp.exe"
  !insertmacro ${action} "ownmcp-stdio.exe"
  !insertmacro ${action} "ownmcp-native-host.exe"
  !insertmacro ${action} "ownmcp-engine.exe"
  !insertmacro ${action} "ownmcp-desktop.exe"
!macroend

!macro EACH_PROGRAM_FILE_APP_FIRST action
  !insertmacro ${action} "ownmcp-desktop.exe"
  !insertmacro ${action} "ownmcp-engine.exe"
  !insertmacro ${action} "ownmcp-stdio.exe"
  !insertmacro ${action} "ownmcp-native-host.exe"
  !insertmacro ${action} "ownmcp.exe"
  !insertmacro ${action} "icudt79l.dat"
  !insertmacro ${action} "ownmcp-icu.dll"
  !insertmacro ${action} "ownmcp-sqlcipher.node"
!macroend

!macro TRY_MOVE from to
  StrCpy $R9 50
  ${DoWhile} $R9 > 0
    ClearErrors
    Rename "${from}" "${to}"
    ${If} ${Errors}
      IntOp $R9 $R9 - 1
      Sleep 100
    ${Else}
      StrCpy $R9 "moved"
      ${Break}
    ${EndIf}
  ${Loop}
!macroend

!macro FLUSH path
  StrCpy $R9 50
  ${DoWhile} $R9 > 0
    StrCpy $R7 0
    System::Call 'kernel32::CreateFileW(w "${path}", i 0x40000000, i 7, p 0, i 3, i 0, p 0) p .R8'
    ${If} $R8 <> -1
      System::Call 'kernel32::FlushFileBuffers(p R8) i .R7'
      System::Call 'kernel32::CloseHandle(p R8)'
    ${EndIf}
    ${If} $R7 = 0
      IntOp $R9 $R9 - 1
      Sleep 100
    ${Else}
      StrCpy $R9 "flushed"
      ${Break}
    ${EndIf}
  ${Loop}
  ${If} $R9 != "flushed"
    Abort "OwnMCP could not write ${path} to the disk."
  ${EndIf}
!macroend

!macro PASS_OVER file
  ${If} $R9 == "${file}"
    StrCpy $R9 "."
  ${EndIf}
!macroend

!macro COPY_NEW_TEXTS
  FindFirst $R8 $R9 "$INSTDIR\ownmcp-new\*.*"
  ${DoUntil} $R9 == ""
    !insertmacro EACH_PROGRAM_FILE_APP_LAST PASS_OVER
    ${If} $R9 != "."
    ${AndIf} $R9 != ".."
      ClearErrors
      CopyFiles /SILENT "$INSTDIR\ownmcp-new\$R9" "$INSTDIR"
      ${If} ${Errors}
        Abort "OwnMCP could not copy the new $R9 to $INSTDIR."
      ${EndIf}
    ${EndIf}
    FindNext $R8 $R9
  ${Loop}
  FindClose $R8
!macroend

!macro FLUSH_NEW file
  ${If} ${FileExists} "$INSTDIR\ownmcp-new\${file}"
    !insertmacro FLUSH "$INSTDIR\ownmcp-new\${file}"
  ${EndIf}
!macroend

!macro SET_ASIDE file
  ${If} ${FileExists} "$INSTDIR\ownmcp-new\${file}"
  ${AndIf} ${FileExists} "$INSTDIR\${file}"
    !insertmacro TRY_MOVE "$INSTDIR\${file}" "$INSTDIR\${file}.$AsideNumber.old"
    ${If} $R9 != "moved"
      Abort "OwnMCP could not replace $INSTDIR\${file} because a program still uses it."
    ${EndIf}
  ${EndIf}
!macroend

!macro TAKE_NEW file
  ${If} ${FileExists} "$INSTDIR\ownmcp-new\${file}"
    !insertmacro TRY_MOVE "$INSTDIR\ownmcp-new\${file}" "$INSTDIR\${file}"
    ${If} $R9 != "moved"
      Abort "OwnMCP could not move the new $INSTDIR\${file} into its place."
    ${EndIf}
  ${EndIf}
!macroend

!macro TAKE_OUT file
  ${If} $StillAside == ""
  ${AndIf} ${FileExists} "$INSTDIR\${file}.$AsideNumber.old"
  ${AndIf} ${FileExists} "$INSTDIR\${file}"
    !insertmacro TRY_MOVE "$INSTDIR\${file}" "$INSTDIR\ownmcp-new\${file}"
    ${If} $R9 != "moved"
      StrCpy $StillAside "${file}"
    ${EndIf}
  ${EndIf}
!macroend

!macro BRING_BACK file
  ${If} $StillAside == ""
  ${AndIf} ${FileExists} "$INSTDIR\${file}.$AsideNumber.old"
    !insertmacro TRY_MOVE "$INSTDIR\${file}.$AsideNumber.old" "$INSTDIR\${file}"
    ${If} $R9 != "moved"
      StrCpy $StillAside "${file}"
    ${EndIf}
  ${EndIf}
!macroend

!macro PUT_BACK
  StrCpy $StillAside ""
  CreateDirectory "$INSTDIR\ownmcp-new"
  !insertmacro EACH_PROGRAM_FILE_APP_FIRST TAKE_OUT
  !insertmacro EACH_PROGRAM_FILE_APP_LAST BRING_BACK
!macroend

!macro REMOVE_PUT_BACKS
  FindFirst $R8 $R9 "$INSTDIR\ownmcp-put-back-*.cmd"
  ${DoUntil} $R9 == ""
    DeleteRegValue HKCU "${AT_EACH_LOGON}" "OwnMCP $R9"
    System::Call "advapi32::RegFlushKey(p 0x80000001)"
    StrCpy $R7 50
    ${DoWhile} $R7 > 0
      Delete "$INSTDIR\$R9"
      ${IfNot} ${FileExists} "$INSTDIR\$R9"
        ${Break}
      ${EndIf}
      IntOp $R7 $R7 - 1
      Sleep 100
    ${Loop}
    FindNext $R8 $R9
  ${Loop}
  FindClose $R8
!macroend

!macro WRITE_TAKE_OUT file
  FileWrite $R9 `if exist ${file}.$AsideNumber.old if exist ${file} move /y ${file} ownmcp-new\ >nul 2>&1$\r$\n`
  FileWrite $R9 `if exist ${file}.$AsideNumber.old if exist ${file} goto wait$\r$\n`
!macroend

!macro WRITE_BRING_BACK file
  FileWrite $R9 `if exist ${file}.$AsideNumber.old move /y ${file}.$AsideNumber.old ${file} >nul 2>&1$\r$\n`
  FileWrite $R9 `if exist ${file}.$AsideNumber.old goto wait$\r$\n`
!macroend

!macro WRITE_REMOVE_OLD file
  FileWrite $R9 `if exist ${file}.$AsideNumber.old del ${file}.$AsideNumber.old$\r$\n`
!macroend

!macro PUT_BACK_AT_LOGON
  ClearErrors
  FileOpen $R9 "$INSTDIR\ownmcp-put-back-$AsideNumber.cmd" w
  FileWrite $R9 `@echo off$\r$\n`
  FileWrite $R9 `if exist ownmcp-desktop.exe if not exist ownmcp-new\ownmcp-desktop.exe goto done$\r$\n`
  FileWrite $R9 `set tries=60$\r$\n`
  FileWrite $R9 `:again$\r$\n`
  FileWrite $R9 `if not exist ownmcp-new\ md ownmcp-new$\r$\n`
  !insertmacro EACH_PROGRAM_FILE_APP_FIRST WRITE_TAKE_OUT
  !insertmacro EACH_PROGRAM_FILE_APP_LAST WRITE_BRING_BACK
  FileWrite $R9 `:done$\r$\n`
  FileWrite $R9 `rd /s /q ownmcp-new$\r$\n`
  !insertmacro EACH_PROGRAM_FILE_APP_LAST WRITE_REMOVE_OLD
  FileWrite $R9 `reg delete "HKCU\${AT_EACH_LOGON}" /v "OwnMCP ownmcp-put-back-$AsideNumber.cmd" /f >nul 2>&1$\r$\n`
  FileWrite $R9 `del ownmcp-put-back-$AsideNumber.cmd & exit /b 0$\r$\n`
  FileWrite $R9 `:wait$\r$\n`
  FileWrite $R9 `set /a tries-=1$\r$\n`
  FileWrite $R9 `if %tries% equ 0 exit /b 1$\r$\n`
  FileWrite $R9 `ping -n 2 127.0.0.1 >nul$\r$\n`
  FileWrite $R9 `goto again$\r$\n`
  FileClose $R9
  WriteRegStr HKCU "${AT_EACH_LOGON}" "OwnMCP ownmcp-put-back-$AsideNumber.cmd" $PutBackCommand
  ${If} ${Errors}
    Abort "OwnMCP could not prepare the way back to the installed version."
  ${EndIf}
  !insertmacro FLUSH "$INSTDIR\ownmcp-put-back-$AsideNumber.cmd"
  System::Call "advapi32::RegFlushKey(p 0x80000001)"
!macroend

!macro REMOVE_OLD_FILES_OF file
  FindFirst $R8 $R9 "$INSTDIR\${file}.*.old"
  ${DoUntil} $R9 == ""
    Delete "$INSTDIR\$R9"
    ${If} ${FileExists} "$INSTDIR\$R9"
      StrCpy $StillAside "$R9"
    ${Else}
      DeleteRegValue HKCU "${ONCE_AT_LOGON}" "OwnMCP $R9"
    ${EndIf}
    FindNext $R8 $R9
  ${Loop}
  FindClose $R8
!macroend

!macro REMOVE_OLD_FILES
  StrCpy $StillAside ""
  !insertmacro EACH_PROGRAM_FILE_APP_LAST REMOVE_OLD_FILES_OF
!macroend

!macro REMOVE_OLD_FILES_AT_LOGON_OF file
  FindFirst $R8 $R9 "$INSTDIR\${file}.*.old"
  ${DoUntil} $R9 == ""
    WriteRegStr HKCU "${ONCE_AT_LOGON}" "OwnMCP $R9" `rundll32.exe advpack.dll,DelNodeRunDLL32 "$INSTDIR\$R9"`
    FindNext $R8 $R9
  ${Loop}
  FindClose $R8
!macroend

!macro END_PROGRAMS programs
  InitPluginsDir
  FileOpen $R9 "$PLUGINSDIR\end-programs.ps1" w
  FileWrite $R9 `param($$folder, $$programs)$\r$\n`
  FileWrite $R9 `$$user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value$\r$\n`
  FileWrite $R9 `$$ours = '^' + [regex]::Escape($$folder + '\') + '(' + $$programs + ')\.exe(\.\d+\.old)?$$'$\r$\n`
  FileWrite $R9 `$$installed = Get-CimInstance Win32_Process -Filter "Name LIKE 'ownmcp%'" | Where-Object { $$_.ExecutablePath -match $$ours -and (Invoke-CimMethod -InputObject $$_ -MethodName GetOwnerSid).Sid -eq $$user }$\r$\n`
  FileWrite $R9 `foreach ($$found in @($$installed)) {$\r$\n`
  FileWrite $R9 `  try {$\r$\n`
  FileWrite $R9 `    $$process = [Diagnostics.Process]::GetProcessById($$found.ProcessId)$\r$\n`
  FileWrite $R9 `    $$null = $$process.Handle$\r$\n`
  FileWrite $R9 `    if ([Math]::Abs(($$process.StartTime - $$found.CreationDate).TotalMilliseconds) -lt 1) {$\r$\n`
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
  nsExec::Exec `"$R8" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\end-programs.ps1" "$INSTDIR" "${programs}"`
  Pop $R9
!macroend

Function .onInstFailed
  ${If} $AsideNumber != ""
    SetOutPath $INSTDIR
    !insertmacro PUT_BACK
    ${If} $StillAside == ""
      !insertmacro REMOVE_PUT_BACKS
      RMDir /r "$INSTDIR\ownmcp-new"
      !insertmacro REMOVE_OLD_FILES
    ${EndIf}
  ${EndIf}
  ${GetOptions} $CMDLINE "/UPDATE" $R9
  ${IfNot} ${Errors}
  ${AndIf} ${FileExists} "$INSTDIR\ownmcp-desktop.exe"
    ${GetOptions} $CMDLINE "/R" $R9
    ${IfNot} ${Errors}
      ${GetOptions} $CMDLINE "/ARGS" $R9
      nsis_tauri_utils::RunAsUser "$INSTDIR\ownmcp-desktop.exe" "$R9"
    ${EndIf}
  ${EndIf}
FunctionEnd

!macro PUT_BACK_UNFINISHED
  FindFirst $R8 $R9 "$INSTDIR\ownmcp-put-back-*.cmd"
  ${DoUntil} $R9 == ""
    ${IfNot} ${FileExists} "$INSTDIR\ownmcp-desktop.exe"
    ${OrIf} ${FileExists} "$INSTDIR\ownmcp-new\ownmcp-desktop.exe"
      StrCpy $AsideNumber $R9 -4 16
      !insertmacro PUT_BACK
      ${If} $StillAside != ""
        Abort "OwnMCP could not put back $INSTDIR\$StillAside because a program still uses it."
      ${EndIf}
    ${EndIf}
    FindNext $R8 $R9
  ${Loop}
  FindClose $R8
!macroend

!macro NSIS_HOOK_PREINSTALL
  ReadRegStr $EarlierFolder SHCTX "${MANUPRODUCTKEY}" ""
  !insertmacro PUT_BACK_UNFINISHED
  !insertmacro REMOVE_PUT_BACKS
  RMDir /r "$INSTDIR\ownmcp-new"
  !insertmacro REMOVE_OLD_FILES
  StrCpy $AsideNumber 1
  ${While} ${FileExists} "$INSTDIR\*.$AsideNumber.old"
    IntOp $AsideNumber $AsideNumber + 1
  ${EndWhile}
  StrCpy $PutBackCommand `cmd /d /c cd /d "$INSTDIR" && call .\ownmcp-put-back-$AsideNumber.cmd & if exist ownmcp-desktop.exe start .\ownmcp-desktop.exe --background`
  StrLen $R9 $PutBackCommand
  ${If} $R9 > ${LONGEST_COMMAND_AT_LOGON}
    Abort "The name of the folder $INSTDIR is too long. Choose a folder with a shorter name."
  ${EndIf}
  SetOutPath "$INSTDIR\ownmcp-new"
!macroend

!macro NSIS_HOOK_FILESWRITTEN
  ${If} ${Errors}
    Abort "OwnMCP could not write every new file to $INSTDIR\ownmcp-new."
  ${EndIf}
  SetOutPath $INSTDIR
  !insertmacro COPY_NEW_TEXTS
  !insertmacro EACH_PROGRAM_FILE_APP_LAST FLUSH_NEW
  ${If} ${FileExists} "$INSTDIR\ownmcp-desktop.exe"
    !insertmacro PUT_BACK_AT_LOGON
  ${EndIf}
  !insertmacro EACH_PROGRAM_FILE_APP_FIRST SET_ASIDE
  !insertmacro EACH_PROGRAM_FILE_APP_LAST TAKE_NEW
  !insertmacro REMOVE_PUT_BACKS
  StrCpy $AsideNumber ""
  RMDir /r "$INSTDIR\ownmcp-new"
  !insertmacro END_PROGRAMS "ownmcp-desktop|ownmcp-engine"
  StrCpy $R7 0
  ${Do}
    !insertmacro REMOVE_OLD_FILES
    IntOp $R7 $R7 + 1
    ${If} $StillAside == ""
    ${OrIf} $R7 >= 30
      ${Break}
    ${EndIf}
    Sleep 100
  ${Loop}
  !insertmacro EACH_PROGRAM_FILE_APP_LAST REMOVE_OLD_FILES_AT_LOGON_OF
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ${If} ${FileExists} "$INSTDIR\${NATIVE_HOST_FILE}"
    ReadRegStr $R9 HKCU "${NATIVE_HOST}" ""
    ${If} $R9 == "$EarlierFolder\${NATIVE_HOST_FILE}"
    ${OrIfNot} ${FileExists} "$R9"
      WriteRegStr HKCU "${NATIVE_HOST}" "" "$INSTDIR\${NATIVE_HOST_FILE}"
    ${EndIf}
  ${EndIf}
!macroend

!macro DELETE_ONCE_FREE file
  StrCpy $R7 0
  ${Do}
    Delete "$INSTDIR\${file}"
    IntOp $R7 $R7 + 1
    ${IfNot} ${FileExists} "$INSTDIR\${file}"
    ${OrIf} $R7 >= 100
      ${Break}
    ${EndIf}
    Sleep 100
  ${Loop}
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  ${If} $UpdateMode <> 1
    !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
    ReadRegStr $R9 HKCU "${NATIVE_HOST}" ""
    ${If} $R9 == "$INSTDIR\${NATIVE_HOST_FILE}"
      StrCpy $WasRegistered 1
      DeleteRegKey HKCU "${NATIVE_HOST}"
    ${EndIf}
    !insertmacro END_PROGRAMS "ownmcp-desktop|ownmcp-engine|ownmcp-stdio|ownmcp-native-host|ownmcp"
    !insertmacro REMOVE_OLD_FILES
    RMDir /r "$INSTDIR\ownmcp-new"
    !insertmacro REMOVE_PUT_BACKS
    Delete "$INSTDIR\ownmcp-engine.exe"
    ${If} ${FileExists} "$INSTDIR\ownmcp-engine.exe"
      ${If} $WasRegistered == 1
        WriteRegStr HKCU "${NATIVE_HOST}" "" "$INSTDIR\${NATIVE_HOST_FILE}"
      ${EndIf}
      Abort "OwnMCP could not remove $INSTDIR\ownmcp-engine.exe because a process still uses it."
    ${EndIf}
    !insertmacro DELETE_ONCE_FREE "ownmcp-native-host.exe"
    !insertmacro DELETE_ONCE_FREE "${MAINBINARYNAME}.exe"
  ${EndIf}
!macroend
