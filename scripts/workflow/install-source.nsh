!define MSKDSP_UPPER_INSTALL_SOURCE "$INSTDIR\mskdsp-upper-install-source"

!ifdef MSKDSP_UPPER_CI_INSTALLER
  Var MskDspWriteCiInstallSource

  !macro NSIS_HOOK_PREINSTALL
    StrCpy $MskDspWriteCiInstallSource 0
    ${If} $UpdateMode != 1
      StrCpy $MskDspWriteCiInstallSource 1
    ${Else}
      ; Read the previous version before the Tauri installer writes DisplayVersion.
      Push $0
      ReadRegStr $0 SHCTX "${UNINSTKEY}" "DisplayVersion"
      ${StrLoc} $0 $0 "-ci." ">"
      ${If} $0 != ""
        StrCpy $MskDspWriteCiInstallSource 1
      ${EndIf}
      ClearErrors
      Pop $0
    ${EndIf}
  !macroend
!endif

!macro NSIS_HOOK_POSTINSTALL
  !ifdef MSKDSP_UPPER_CI_INSTALLER
    ; An existing marker stays in place during updates, including Stable to CI.
    ${If} $MskDspWriteCiInstallSource == 1
      Push $0
      ClearErrors
      FileOpen $0 "${MSKDSP_UPPER_INSTALL_SOURCE}" w
      ${IfNot} ${Errors}
        FileWrite $0 "ci"
        FileClose $0
      ${EndIf}
      Pop $0
    ${EndIf}
  !else ifdef MSKDSP_UPPER_STABLE_INSTALLER
    ${If} $UpdateMode != 1
      Delete "${MSKDSP_UPPER_INSTALL_SOURCE}"
    ${EndIf}
  !else
    Delete "${MSKDSP_UPPER_INSTALL_SOURCE}"
  !endif
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode != 1
    Delete "${MSKDSP_UPPER_INSTALL_SOURCE}"
    RMDir "$INSTDIR"
  ${EndIf}
!macroend
