; ==============================================================================
; HitzQMS — CLIENT-ONLY NSIS Installer Hooks (IBCC Peshawar)
; Dedicated client workstation package: never provisions PostgreSQL or backend
; Windows services. Writes installation-mode.txt = client.
; Public product: HitzQMS Client. Internal ProgramData folder remains HospitalQMS
; for compatibility with existing client-mode runtime resolution in main.js.
; ==============================================================================

!include "LogicLib.nsh"
!include "WordFunc.nsh"
!insertmacro VersionCompare
!insertmacro WordFind

!ifndef BUILD_UNINSTALLER
Var QmsExistingVersion
Var QmsVersionCompareResult
Var QmsVersionResolveLine
Var QmsVersionResolveKind
Var QmsVersionResolveSource

; Client installer must not wipe or overwrite a Main Server that already hosts data.
; Block only when a genuine server-mode install (pgdata) is present on this PC.
!macro customInit
  SetShellVarContext all
  ; Keep this as a structured LogicLib condition. Relative IfFileExists jumps
  ; are fragile when this hook changes and can skip into an unrelated label.
  ${If} ${FileExists} "$APPDATA\HospitalQMS\pgdata\PG_VERSION"
    MessageBox MB_ICONSTOP|MB_OK "This machine already hosts a HitzQMS Main Server database (pgdata found).$\r$\n$\r$\nThe Client installer must not be installed on the Main Server PC.$\r$\nUse a separate Counter / Display / Reception workstation."
    Abort
  ${EndIf}

  StrCpy $QmsExistingVersion ""
  StrCpy $QmsVersionResolveLine ""
  StrCpy $QmsVersionResolveKind ""
  StrCpy $QmsVersionResolveSource ""

  InitPluginsDir
  File "/oname=$PLUGINSDIR\resolve-installed-version.ps1" "${PROJECT_DIR}\installer\nsis\resolve-installed-version.ps1"

  DetailPrint "Resolving installed HitzQMS Client version..."
  nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -ExecutionPolicy Bypass -NoProfile -NonInteractive -File "$PLUGINSDIR\resolve-installed-version.ps1" -InstallerVersion "${VERSION}" -AppId "com.hospital.queuemanagement.client" -UninstallAppKey "${UNINSTALL_APP_KEY}" -ClearStaleRuntimeVersion -BackupDir "C:\ProgramData\HospitalQMS\version-check-backups"'
  Pop $0
  Pop $QmsVersionResolveLine

  ${WordFind} "$QmsVersionResolveLine" "|" "+1" $QmsVersionResolveKind
  ${If} $QmsVersionResolveKind == "GENUINE"
    ${WordFind} "$QmsVersionResolveLine" "|" "+2" $QmsExistingVersion
    ${WordFind} "$QmsVersionResolveLine" "|" "+3" $QmsVersionResolveSource
    ${If} $QmsExistingVersion != ""
      ${VersionCompare} "$QmsExistingVersion" "${VERSION}" $QmsVersionCompareResult
      ${If} $QmsVersionCompareResult == 1
        MessageBox MB_ICONSTOP|MB_OK "HitzQMS Client ${VERSION} cannot install over a newer client ($QmsExistingVersion).$\r$\nSource: $QmsVersionResolveSource"
        Abort
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend

; No role selection page — this package is always Client Workstation.
!macro customPageAfterChangeDir
!macroend
!endif

!macro customInstall
  SetShellVarContext all
  CreateDirectory "$APPDATA\HospitalQMS"

  ReadEnvStr $1 "USERNAME"
  FileOpen $0 "$APPDATA\HospitalQMS\setup-operator.txt" w
  FileWrite $0 "$1"
  FileClose $0

  DetailPrint "Client Workstation package: skipping PostgreSQL provisioning."
  DetailPrint "Client Workstation package: skipping backend Windows service."

  FileOpen $0 "$APPDATA\HospitalQMS\installation-mode.txt" w
  FileWrite $0 "client"
  FileClose $0

  ${If} ${FileExists} "$APPDATA\HospitalQMS\qms-runtime.json"
  ${Else}
    FileOpen $0 "$APPDATA\HospitalQMS\qms-runtime.json" w
    FileWrite $0 '{"role":"client","setupCompleted":false,"package":"client","serverHost":"","serverPort":null,"serverUrl":"","updatedAt":"installer"}'
    FileClose $0
  ${EndIf}

  ; Marker file used by main.js as a belt-and-suspenders client-package signal
  FileOpen $0 "$INSTDIR\resources\app\CLIENT_PACKAGE" w
  FileWrite $0 "client"
  FileClose $0

  DetailPrint "Client Workstation mode configured. First launch will auto-discover or ask for the Main Server URL."
!macroend

!macro customUnInstall
  SetShellVarContext all
  ; Do not remove ProgramData HospitalQMS if a server install shares the folder.
  ; Only clear client mode marker when uninstalling and no pgdata exists.
  ${If} ${FileExists} "$APPDATA\HospitalQMS\pgdata\PG_VERSION"
  ${Else}
    Delete "$APPDATA\HospitalQMS\installation-mode.txt"
  ${EndIf}
!macroend
