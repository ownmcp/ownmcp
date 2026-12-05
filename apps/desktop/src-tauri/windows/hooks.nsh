!macro NSIS_HOOK_PREUNINSTALL
  ${If} $UpdateMode <> 1
    !insertmacro CheckIfAppIsRunning "$INSTDIR\ownmcp-engine.exe" "${PRODUCTNAME}"
  ${EndIf}
!macroend
