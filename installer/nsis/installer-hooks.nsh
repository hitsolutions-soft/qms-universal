; ==============================================================================
; HitzQMS Universal — NSIS Installer & Uninstaller Custom Hooks
; Supports: Fresh Main Server | Upgrade Existing Main Server |
;           Main Server + Local Workstation | Workstation | Repair
; Protects existing ProgramData databases/config — never deletes them to proceed.
; Universal ProgramData root: C:\ProgramData\HitzQMS
; ==============================================================================

!include "nsDialogs.nsh"
!include "LogicLib.nsh"
!include "WordFunc.nsh"
!include "FileFunc.nsh"
!addincludedir "${PROJECT_DIR}\installer\nsis"
!include "updater-hooks.nsh"
!insertmacro VersionCompare
!insertmacro WordFind

!ifndef QMS_MAX_SUPPORTED_MIGRATION
  !define QMS_MAX_SUPPORTED_MIGRATION "55"
!endif

!ifndef BUILD_UNINSTALLER
Var QmsModeDialog
Var QmsRadioFreshServer
Var QmsRadioUpgradeServer
Var QmsRadioCombined
Var QmsRadioWorkstation
Var QmsRadioRepair
Var QmsInstallRole
Var QmsInstallAction
Var QmsLocalWorkstation
Var QmsOrchScript
Var QmsFailedStage
Var QmsPgBin
Var QmsMigrationsDir
Var QmsHasPgData
Var QmsHasRuntime
Var QmsHasInstallModeFile
Var QmsDetectedMode
Var QmsExistingVersion
Var QmsVersionCompareResult
Var QmsVersionResolveLine
Var QmsVersionResolveKind
Var QmsVersionResolveSource
Var QmsDbHighestMigrationNum
Var QmsDbHighestMigrationFile
Var QmsDetectSummary

; Detection only — do NOT abort merely because ProgramData markers exist.
; Downgrade of a genuine NEWER registered install remains blocked.
!macro customInit
  SetShellVarContext all

  StrCpy $QmsHasPgData "0"
  StrCpy $QmsHasRuntime "0"
  StrCpy $QmsHasInstallModeFile "0"
  StrCpy $QmsDetectedMode "unknown"
  StrCpy $QmsInstallAction ""
  StrCpy $QmsInstallRole ""
  StrCpy $QmsLocalWorkstation "0"
  StrCpy $QmsDetectSummary ""

  ; With SetShellVarContext all, $APPDATA == C:\ProgramData
  ${If} ${FileExists} "$APPDATA\HitzQMS\pgdata\PG_VERSION"
    StrCpy $QmsHasPgData "1"
    StrCpy $QmsDetectSummary "pgdata "
  ${EndIf}

  ${If} ${FileExists} "$APPDATA\HitzQMS\qms-runtime.json"
    StrCpy $QmsHasRuntime "1"
    StrCpy $QmsDetectSummary "$QmsDetectSummary qms-runtime.json "
  ${EndIf}

  ${If} ${FileExists} "$APPDATA\HitzQMS\installation-mode.txt"
    StrCpy $QmsHasInstallModeFile "1"
    FileOpen $0 "$APPDATA\HitzQMS\installation-mode.txt" r
    FileRead $0 $1 32
    FileClose $0
    ${If} $1 == "client$\r$\n"
      StrCpy $QmsDetectedMode "client"
    ${ElseIf} $1 == "client"
      StrCpy $QmsDetectedMode "client"
    ${ElseIf} $1 == "server$\r$\n"
      StrCpy $QmsDetectedMode "server"
    ${ElseIf} $1 == "server"
      StrCpy $QmsDetectedMode "server"
    ${EndIf}
    StrCpy $QmsDetectSummary "$QmsDetectSummary installation-mode=$QmsDetectedMode "
  ${EndIf}

  ${If} $QmsHasPgData == "1"
    ${If} $QmsDetectedMode == "unknown"
      StrCpy $QmsDetectedMode "server"
    ${EndIf}
  ${ElseIf} $QmsDetectedMode == "unknown"
    ${If} $QmsHasRuntime == "1"
      StrCpy $QmsDetectedMode "runtime_only"
    ${Else}
      StrCpy $QmsDetectedMode "fresh"
    ${EndIf}
  ${EndIf}

  DetailPrint "Existing-data detection: hasPgData=$QmsHasPgData hasRuntime=$QmsHasRuntime mode=$QmsDetectedMode ($QmsDetectSummary)"

  ${If} ${Silent}
    Call QmsResolveSilentMode
  ${EndIf}

  StrCpy $QmsExistingVersion ""
  StrCpy $QmsVersionResolveLine ""
  StrCpy $QmsVersionResolveKind ""
  StrCpy $QmsVersionResolveSource ""

  InitPluginsDir
  File "/oname=$PLUGINSDIR\resolve-installed-version.ps1" "${PROJECT_DIR}\installer\nsis\resolve-installed-version.ps1"

  DetailPrint "Resolving installed HitzQMS version & database schema compatibility (max supported migration: ${QMS_MAX_SUPPORTED_MIGRATION})..."
  nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -ExecutionPolicy Bypass -NoProfile -NonInteractive -File "$PLUGINSDIR\resolve-installed-version.ps1" -InstallerVersion "${VERSION}" -MaxSupportedMigration "${QMS_MAX_SUPPORTED_MIGRATION}" -AppId "com.hitzqms.universal" -UninstallAppKey "${UNINSTALL_APP_KEY}" -RuntimePath "C:\ProgramData\HitzQMS\qms-runtime.json" -ClearStaleRuntimeVersion -BackupDir "C:\ProgramData\HitzQMS\version-check-backups"'
  Pop $0
  Pop $QmsVersionResolveLine

  ${WordFind} "$QmsVersionResolveLine" "|" "+1" $QmsVersionResolveKind
  ${If} $QmsVersionResolveKind == "SCHEMA_INCOMPATIBLE"
    ${WordFind} "$QmsVersionResolveLine" "|" "+2" $QmsDbHighestMigrationNum
    ${WordFind} "$QmsVersionResolveLine" "|" "+3" $QmsDbHighestMigrationFile
    ${WordFind} "$QmsVersionResolveLine" "|" "+5" $QmsVersionResolveSource
    MessageBox MB_ICONSTOP|MB_OK "HitzQMS Setup ${VERSION} cannot install over this database schema.$\r$\n$\r$\nLocal database highest applied migration: #$QmsDbHighestMigrationNum ($QmsDbHighestMigrationFile)$\r$\nThis installer supports up to migration: #${QMS_MAX_SUPPORTED_MIGRATION}$\r$\nSource: $QmsVersionResolveSource$\r$\n$\r$\nInstalling an older build against a newer database schema is blocked to prevent data corruption and synchronization failures.$\r$\n$\r$\nUse a newer HitzQMS installer package. Existing databases and credentials were NOT modified." /SD IDOK
    Abort
  ${ElseIf} $QmsVersionResolveKind == "GENUINE"
    ${WordFind} "$QmsVersionResolveLine" "|" "+2" $QmsExistingVersion
    ${WordFind} "$QmsVersionResolveLine" "|" "+3" $QmsVersionResolveSource
    ${If} $QmsExistingVersion != ""
      ${VersionCompare} "$QmsExistingVersion" "${VERSION}" $QmsVersionCompareResult
      ; 1 = existing > installer (downgrade)
      ${If} $QmsVersionCompareResult == 1
        MessageBox MB_ICONSTOP|MB_OK "HitzQMS Setup ${VERSION} cannot install over a newer installation ($QmsExistingVersion).$\r$\n$\r$\nA genuine registered install was detected (uninstall registry + application binaries).$\r$\nSource: $QmsVersionResolveSource$\r$\n$\r$\nDowngrade/overwrite is blocked to protect the working system and organization data.$\r$\n$\r$\nUninstall the newer version fully, then retry — or install on a clean machine.$\r$\n$\r$\nExisting databases were NOT modified." /SD IDOK
        Abort
      ${EndIf}
    ${EndIf}
  ${ElseIf} $QmsVersionResolveKind == "STALE_CLEARED"
    DetailPrint "Cleared stale version registration from qms-runtime.json (no genuine install present). Databases/credentials preserved."
  ${ElseIf} $QmsVersionResolveKind == "STALE_DETECTED"
    DetailPrint "Stale version registration detected (no genuine install). Not blocking install."
  ${ElseIf} $QmsVersionResolveKind == "NONE"
    DetailPrint "No genuine HitzQMS installation detected."
  ${Else}
    DetailPrint "Version resolve returned: $QmsVersionResolveLine (exit=$0) — continuing without downgrade block."
  ${EndIf}
!macroend

; ------------------------------------------------------------------------------
; Silent installs never choose a mode by guessing. The HitzQMS-Updater always runs
; Setup with "/S", so the default is to keep the mode already installed on this PC:
;   existing pgdata            -> Upgrade Existing Main Server
;   installation-mode = client -> Workstation update (never creates a server database)
; A new installation or any change of mode requires an explicit
;   /QMSMODE=fresh | upgrade | combined | workstation
; Anything else is refused with exit code 40 before files are copied.
; ------------------------------------------------------------------------------
Function QmsResolveSilentMode
  SetShellVarContext all
  StrCpy $QmsInstallAction ""
  StrCpy $QmsInstallRole ""
  StrCpy $QmsLocalWorkstation "0"
  StrCpy $R2 ""
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/QMSMODE=" $R1
  ${If} ${Errors}
    StrCpy $R1 ""
  ${EndIf}

  ${If} $R1 == ""
    ${If} $QmsHasPgData == "1"
      StrCpy $QmsInstallAction "upgrade_server"
      StrCpy $QmsInstallRole "server"
    ${ElseIf} $QmsDetectedMode == "client"
      StrCpy $QmsInstallAction "workstation"
      StrCpy $QmsInstallRole "client"
    ${Else}
      StrCpy $R2 "No existing HitzQMS installation to upgrade was detected (detected=$QmsDetectedMode). A silent install never creates a new Main Server or Workstation by itself. Re-run with /QMSMODE=fresh, /QMSMODE=combined or /QMSMODE=workstation."
    ${EndIf}
  ${ElseIf} $R1 == "upgrade"
    ${If} $QmsHasPgData == "1"
      StrCpy $QmsInstallAction "upgrade_server"
      StrCpy $QmsInstallRole "server"
    ${Else}
      StrCpy $R2 "/QMSMODE=upgrade requires an existing database at C:\ProgramData\HitzQMS\pgdata. None was found."
    ${EndIf}
  ${ElseIf} $R1 == "fresh"
    ${If} $QmsHasPgData == "1"
      StrCpy $R2 "/QMSMODE=fresh refused: a database already exists at C:\ProgramData\HitzQMS\pgdata. Setup never deletes or replaces an existing database. Use /QMSMODE=upgrade."
    ${Else}
      StrCpy $QmsInstallAction "fresh_server"
      StrCpy $QmsInstallRole "server"
    ${EndIf}
  ${ElseIf} $R1 == "combined"
    ${If} $QmsHasPgData == "1"
      StrCpy $QmsInstallAction "upgrade_server"
    ${Else}
      StrCpy $QmsInstallAction "fresh_server"
    ${EndIf}
    StrCpy $QmsInstallRole "server"
    StrCpy $QmsLocalWorkstation "1"
  ${ElseIf} $R1 == "workstation"
    ${If} $QmsHasPgData == "1"
      StrCpy $R2 "/QMSMODE=workstation refused: this PC hosts a Main Server database (C:\ProgramData\HitzQMS\pgdata). Use /QMSMODE=upgrade or /QMSMODE=combined."
    ${Else}
      StrCpy $QmsInstallAction "workstation"
      StrCpy $QmsInstallRole "client"
    ${EndIf}
  ${Else}
    StrCpy $R2 "Unknown /QMSMODE=$R1. Use fresh, upgrade, combined or workstation."
  ${EndIf}

  CreateDirectory "$APPDATA\HitzQMS\InstallerLogs"
  ${If} $QmsInstallAction == ""
    FileOpen $R3 "$APPDATA\HitzQMS\InstallerLogs\silent-mode-refused.txt" w
    FileWrite $R3 "HitzQMS Setup ${VERSION} silent install refused (exit 40).$\r$\n$R2$\r$\nhasPgData=$QmsHasPgData detectedMode=$QmsDetectedMode requested=/QMSMODE=$R1$\r$\nNothing was installed, uninstalled or modified.$\r$\n"
    FileClose $R3
    SetErrorLevel 40
    Quit
  ${EndIf}
  FileOpen $R3 "$APPDATA\HitzQMS\InstallerLogs\silent-mode.txt" w
  FileWrite $R3 "action=$QmsInstallAction role=$QmsInstallRole localWorkstation=$QmsLocalWorkstation requested=/QMSMODE=$R1 hasPgData=$QmsHasPgData detectedMode=$QmsDetectedMode$\r$\n"
  FileClose $R3
FunctionEnd

Function QmsShowInstallMode
  SetShellVarContext all

  ${If} ${Silent}
    ; Silent mode was already resolved (or refused) in .onInit by QmsResolveSilentMode.
    Abort
  ${EndIf}

  nsDialogs::Create 1018
  Pop $QmsModeDialog
  ${If} $QmsModeDialog == error
    Abort
  ${EndIf}

  ${NSD_CreateLabel} 0 0 100% 16u "HitzQMS Universal Installer. Choose a SAFE action. Databases under C:\ProgramData\HitzQMS are never deleted by Setup."
  Pop $0

  ${If} $QmsHasPgData == "1"
    ${NSD_CreateLabel} 0 16u 100% 12u "Detected: existing Main Server database (pgdata). Fresh init disabled. Use Upgrade, Combined, or Repair."
    Pop $0
  ${ElseIf} $QmsDetectedMode == "client"
    ${NSD_CreateLabel} 0 16u 100% 12u "Detected: existing Workstation installation. Workstation update is preselected; it never creates a server database."
    Pop $0
  ${ElseIf} $QmsHasRuntime == "1"
    ${NSD_CreateLabel} 0 16u 100% 12u "Detected: existing qms-runtime.json (no pgdata). Data preserved; choose carefully."
    Pop $0
  ${Else}
    ${NSD_CreateLabel} 0 16u 100% 12u "Detected: no local QMS database. Fresh Main Server, Combined, or Workstation available."
    Pop $0
  ${EndIf}

  ${NSD_CreateRadioButton} 8u 30u 95% 11u "Fresh Main Server (initialize new local PostgreSQL)"
  Pop $QmsRadioFreshServer
  ${NSD_CreateLabel} 20u 40u 90% 9u "Only when no local server database exists. First-admin setup after install."
  Pop $0

  ${NSD_CreateRadioButton} 8u 50u 95% 11u "Upgrade Existing Main Server (preserve database)"
  Pop $QmsRadioUpgradeServer
  ${NSD_CreateLabel} 20u 60u 90% 9u "Keeps PostgreSQL data, credentials, devices, tickets. Config backup first."
  Pop $0

  ${NSD_CreateRadioButton} 8u 70u 95% 11u "Main Server + Local Workstation (same PC)"
  Pop $QmsRadioCombined
  ${NSD_CreateLabel} 20u 80u 90% 9u "One PostgreSQL + Express. Local UI (Dispenser/Counter/...) via http://127.0.0.1:PORT."
  Pop $0

  ${NSD_CreateRadioButton} 8u 90u 95% 11u "Install Workstation (Dispenser / Counter / Reception / Display)"
  Pop $QmsRadioWorkstation
  ${NSD_CreateLabel} 20u 100u 90% 9u "No local PostgreSQL. Connects to Main Server over LAN. First launch selects role."
  Pop $0

  ${NSD_CreateRadioButton} 8u 110u 95% 11u "Repair Existing Installation"
  Pop $QmsRadioRepair
  ${NSD_CreateLabel} 20u 120u 90% 9u "Reinstalls application files and repairs services without wiping the database."
  Pop $0

  ; Enable/disable based on detection
  ${If} $QmsHasPgData == "1"
    EnableWindow $QmsRadioFreshServer 0
    EnableWindow $QmsRadioWorkstation 0
    ${NSD_Check} $QmsRadioUpgradeServer
    StrCpy $QmsInstallAction "upgrade_server"
    StrCpy $QmsInstallRole "server"
    StrCpy $QmsLocalWorkstation "0"
  ${Else}
    EnableWindow $QmsRadioUpgradeServer 0
    ${If} $QmsDetectedMode == "client"
      ${NSD_Check} $QmsRadioWorkstation
      StrCpy $QmsInstallAction "workstation"
      StrCpy $QmsInstallRole "client"
      StrCpy $QmsLocalWorkstation "0"
    ${ElseIf} $QmsHasRuntime == "1"
      ${NSD_Check} $QmsRadioCombined
      StrCpy $QmsInstallAction "fresh_server"
      StrCpy $QmsInstallRole "server"
      StrCpy $QmsLocalWorkstation "1"
    ${Else}
      EnableWindow $QmsRadioRepair 0
      ${NSD_Check} $QmsRadioFreshServer
      StrCpy $QmsInstallAction "fresh_server"
      StrCpy $QmsInstallRole "server"
      StrCpy $QmsLocalWorkstation "0"
    ${EndIf}
  ${EndIf}

  nsDialogs::Show
FunctionEnd

Function QmsLeaveInstallMode
  ${NSD_GetState} $QmsRadioFreshServer $0
  ${If} $0 == ${BST_CHECKED}
    ${If} $QmsHasPgData == "1"
      MessageBox MB_ICONSTOP|MB_OK "Fresh Main Server is not available because an existing database was found at:$\r$\nC:\ProgramData\HitzQMS\pgdata$\r$\n$\r$\nChoose Upgrade, Main Server + Local Workstation, or cancel. Existing data was NOT deleted." /SD IDOK
      Abort
    ${EndIf}
    StrCpy $QmsInstallAction "fresh_server"
    StrCpy $QmsInstallRole "server"
    StrCpy $QmsLocalWorkstation "0"
    Return
  ${EndIf}

  ${NSD_GetState} $QmsRadioUpgradeServer $0
  ${If} $0 == ${BST_CHECKED}
    ${If} $QmsHasPgData != "1"
      MessageBox MB_ICONSTOP|MB_OK "Upgrade Existing Main Server requires an existing pgdata directory. None was found. Choose Fresh Main Server instead." /SD IDOK
      Abort
    ${EndIf}
    MessageBox MB_ICONEXCLAMATION|MB_YESNO "Upgrade will preserve the existing database under:$\r$\nC:\ProgramData\HitzQMS\pgdata$\r$\n$\r$\nA configuration and database backup will be created first. Compatible migrations will run automatically.$\r$\n$\r$\nContinue with safe upgrade?" IDYES qms_upgrade_ok
      Abort
    qms_upgrade_ok:
    StrCpy $QmsInstallAction "upgrade_server"
    StrCpy $QmsInstallRole "server"
    StrCpy $QmsLocalWorkstation "0"
    Return
  ${EndIf}

  ${NSD_GetState} $QmsRadioCombined $0
  ${If} $0 == ${BST_CHECKED}
    MessageBox MB_ICONINFORMATION|MB_YESNO "Main Server + Local Workstation installs ONE PostgreSQL and ONE Express on this PC.$\r$\n$\r$\nLocal dispenser/counter/display uses http://127.0.0.1 with the actual server port.$\r$\nOther PCs connect via this machine's LAN IP.$\r$\n$\r$\ninstallationMode stays server; device role is chosen on first launch.$\r$\nExisting databases/credentials are preserved.$\r$\n$\r$\nContinue?" IDYES qms_combined_ok
      Abort
    qms_combined_ok:
    ${If} $QmsHasPgData == "1"
      StrCpy $QmsInstallAction "upgrade_server"
    ${Else}
      StrCpy $QmsInstallAction "fresh_server"
    ${EndIf}
    StrCpy $QmsInstallRole "server"
    StrCpy $QmsLocalWorkstation "1"
    Return
  ${EndIf}

  ${NSD_GetState} $QmsRadioWorkstation $0
  ${If} $0 == ${BST_CHECKED}
    ${If} $QmsHasPgData == "1"
      MessageBox MB_ICONSTOP|MB_OK "This PC hosts a Main Server database (pgdata found).$\r$\n$\r$\nInstalling remote Workstation mode here is blocked.$\r$\n$\r$\nChoose Main Server + Local Workstation to keep hosting on this PC, or install Workstation on a different computer.$\r$\n$\r$\nExisting data was NOT modified." /SD IDOK
      Abort
    ${EndIf}
    StrCpy $QmsInstallAction "workstation"
    StrCpy $QmsInstallRole "client"
    StrCpy $QmsLocalWorkstation "0"
    Return
  ${EndIf}

  ${NSD_GetState} $QmsRadioRepair $0
  ${If} $0 == ${BST_CHECKED}
    ${If} $QmsHasPgData == "1"
      StrCpy $QmsInstallAction "repair_server"
      StrCpy $QmsInstallRole "server"
      StrCpy $QmsLocalWorkstation "0"
    ${ElseIf} $QmsHasRuntime == "1"
      StrCpy $QmsInstallAction "repair_workstation"
      StrCpy $QmsInstallRole "client"
      StrCpy $QmsLocalWorkstation "0"
    ${Else}
      MessageBox MB_ICONSTOP|MB_OK "Repair requires an existing installation (pgdata or qms-runtime.json). None found." /SD IDOK
      Abort
    ${EndIf}
    Return
  ${EndIf}

  MessageBox MB_ICONSTOP|MB_OK "Select an installation mode to continue." /SD IDOK
  Abort
FunctionEnd

!macro customPageAfterChangeDir
  Page custom QmsShowInstallMode QmsLeaveInstallMode
!macroend
!endif

!macro customInstall
  SetShellVarContext all
  CreateDirectory "$APPDATA\HitzQMS"
  CreateDirectory "$APPDATA\HitzQMS\InstallerLogs"

  ReadEnvStr $1 "USERNAME"
  FileOpen $0 "$APPDATA\HitzQMS\setup-operator.txt" w
  FileWrite $0 "$1"
  FileClose $0

  DetailPrint "HitzQMS Setup ${VERSION} — staged install (progress continues after file copy)."
  ${If} $QmsInstallAction == ""
    ; Never guess a mode here: guessing silently turned Workstation PCs into Main Servers.
    DetailPrint "No installation mode was selected (hasPgData=$QmsHasPgData mode=$QmsDetectedMode). Refusing to guess."
    MessageBox MB_ICONSTOP|MB_OK "No installation mode was selected. Setup will not guess between Fresh Main Server, Upgrade and Workstation.$\r$\n$\r$\nRun Setup again and choose a mode (silent installs: /QMSMODE=fresh|upgrade|combined|workstation).$\r$\nExisting databases were NOT modified." /SD IDOK
    SetErrorLevel 40
    Quit
  ${EndIf}
  ${If} $QmsInstallRole == ""
    ${If} $QmsInstallAction == "workstation"
    ${OrIf} $QmsInstallAction == "repair_workstation"
      StrCpy $QmsInstallRole "client"
    ${Else}
      StrCpy $QmsInstallRole "server"
    ${EndIf}
  ${EndIf}
  ${If} $QmsLocalWorkstation != "1"
    StrCpy $QmsLocalWorkstation "0"
  ${EndIf}
  FileOpen $2 "$APPDATA\HitzQMS\InstallerLogs\install-action.txt" w
  FileWrite $2 "$QmsInstallAction|$QmsInstallRole|$QmsLocalWorkstation"
  FileClose $2
  DetailPrint "Install action=$QmsInstallAction role=$QmsInstallRole localWorkstation=$QmsLocalWorkstation hasPgData=$QmsHasPgData"
  DetailPrint "Installer logs: $APPDATA\HitzQMS\InstallerLogs\"

  ; Final safety: never provision a fresh cluster over existing pgdata
  ${If} $QmsInstallAction == "fresh_server"
    ${If} ${FileExists} "$APPDATA\HitzQMS\pgdata\PG_VERSION"
      MessageBox MB_ICONSTOP|MB_OK "Refusing Fresh Main Server: pgdata already exists. Existing database preserved. Choose Upgrade instead." /SD IDOK
      SetErrorLevel 1
      Quit
    ${EndIf}
  ${EndIf}

  ; Final safety: never flip a server PC to workstation in customInstall
  ${If} $QmsInstallRole == "client"
    ${If} ${FileExists} "$APPDATA\HitzQMS\pgdata\PG_VERSION"
      MessageBox MB_ICONSTOP|MB_OK "Refusing Workstation install: Main Server pgdata is present. Existing database preserved." /SD IDOK
      SetErrorLevel 1
      Quit
    ${EndIf}
  ${EndIf}

  ; --------------------------------------------------------------------------
  ; Single timed orchestrator for all post-copy stages.
  ; Stages: preflight -> backup -> PostgreSQL -> backend/health -> video -> combined.
  ; --------------------------------------------------------------------------
  StrCpy $QmsPgBin "$INSTDIR\resources\pgsql\bin"
  StrCpy $QmsMigrationsDir "$INSTDIR\resources\app\backend\db\migrations"

  InitPluginsDir
  File "/oname=$PLUGINSDIR\install-orchestrator.ps1" "${PROJECT_DIR}\installer\nsis\install-orchestrator.ps1"
  File "/oname=$PLUGINSDIR\enable-local-workstation.ps1" "${PROJECT_DIR}\installer\nsis\enable-local-workstation.ps1"
  StrCpy $QmsOrchScript "$PLUGINSDIR\install-orchestrator.ps1"

  DetailPrint "Running installation orchestrator (stage timeouts enforced; database never deleted)..."
  ClearErrors
  nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -ExecutionPolicy Bypass -NoProfile -NonInteractive -File "$QmsOrchScript" -InstallDir "$INSTDIR" -InstallAction "$QmsInstallAction" -InstallRole "$QmsInstallRole" -LocalWorkstation "$QmsLocalWorkstation" -InstallerVersion "${VERSION}" -BackendUser "$1" -PgBinDir "$QmsPgBin" -MigrationsDir "$QmsMigrationsDir"'
  Pop $0
  FileOpen $2 "$APPDATA\HitzQMS\InstallerLogs\orchestrator-exit.txt" w
  FileWrite $2 "exit=$0$\r$\naction=$QmsInstallAction$\r$\nrole=$QmsInstallRole$\r$\nlocalWorkstation=$QmsLocalWorkstation"
  FileClose $2
  DetailPrint "Orchestrator exit code: $0 (recorded in InstallerLogs\orchestrator-exit.txt)"

  ${If} $0 != 0
    StrCpy $QmsFailedStage ""
    ${If} ${FileExists} "$APPDATA\HitzQMS\InstallerLogs\current-stage.txt"
      FileOpen $2 "$APPDATA\HitzQMS\InstallerLogs\current-stage.txt" r
      FileRead $2 $QmsFailedStage
      FileClose $2
    ${EndIf}
    ${If} $QmsFailedStage == ""
      ${If} ${FileExists} "C:\ProgramData\HitzQMS\last-install-stage.txt"
        FileOpen $2 "C:\ProgramData\HitzQMS\last-install-stage.txt" r
        FileRead $2 $QmsFailedStage
        FileClose $2
      ${EndIf}
    ${EndIf}
    ${Do}
      StrLen $3 $QmsFailedStage
      ${If} $3 == 0
        ${ExitDo}
      ${EndIf}
      StrCpy $4 $QmsFailedStage 1 -1
      ${If} $4 == "$\r"
      ${OrIf} $4 == "$\n"
        StrCpy $QmsFailedStage $QmsFailedStage -1 0
      ${Else}
        ${ExitDo}
      ${EndIf}
    ${Loop}
    ${If} $QmsFailedStage == ""
      StrCpy $QmsFailedStage "Installation orchestrator (exit $0)"
    ${EndIf}

    DetailPrint "FATAL: $QmsFailedStage failed (exit $0). Existing databases were NOT deleted."
    DetailPrint "Logs: $APPDATA\HitzQMS\InstallerLogs\  and  C:\ProgramData\HitzQMS\pg-install.log"
    MessageBox MB_ICONSTOP|MB_OK "HitzQMS Setup failed at:$\r$\n$QmsFailedStage$\r$\n$\r$\nExit code: $0$\r$\n$\r$\nExisting databases and credentials were preserved.$\r$\n$\r$\nOpen logs under:$\r$\n$APPDATA\HitzQMS\InstallerLogs\" /SD IDOK
    ExecShell "open" "$APPDATA\HitzQMS\InstallerLogs"
    SetErrorLevel 1
    Quit
  ${EndIf}

  DetailPrint "Staged installation completed successfully (orchestrator exit 0)."
  CreateShortCut "$SMSTARTUP\HitzQMS.lnk" "$INSTDIR\Hospital-QMS.exe"
  Delete "$SMSTARTUP\Hospital Queue Management System.lnk"
!macroend

!macro customUnInstall
  !insertmacro QmsUninstallUpdaterService
  DetailPrint "Stopping and cleaning up HitzQMS Backend Service..."

  Delete "$SMSTARTUP\HitzQMS.lnk"
  Delete "$SMSTARTUP\Hospital Queue Management System.lnk"

  ${If} ${FileExists} "$INSTDIR\resources\installer\backend\uninstall-backend-service.ps1"
    nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -ExecutionPolicy Bypass -NoProfile -NonInteractive -File "$INSTDIR\resources\installer\backend\uninstall-backend-service.ps1" -TaskName "HitzQMS-Backend" -RuntimeConfigPath "C:\ProgramData\HitzQMS\qms-runtime.json"'
  ${ElseIf} ${FileExists} "$INSTDIR\resources\app\installer\backend\uninstall-backend-service.ps1"
    nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -ExecutionPolicy Bypass -NoProfile -NonInteractive -File "$INSTDIR\resources\app\installer\backend\uninstall-backend-service.ps1" -TaskName "HitzQMS-Backend" -RuntimeConfigPath "C:\ProgramData\HitzQMS\qms-runtime.json"'
  ${ElseIf} ${FileExists} "$INSTDIR\installer\backend\uninstall-backend-service.ps1"
    nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -ExecutionPolicy Bypass -NoProfile -NonInteractive -File "$INSTDIR\installer\backend\uninstall-backend-service.ps1" -TaskName "HitzQMS-Backend" -RuntimeConfigPath "C:\ProgramData\HitzQMS\qms-runtime.json"'
  ${EndIf}

  DetailPrint "Backend service removal complete."

  DetailPrint "Stopping and unregistering the database service (data directory preserved)..."

  ${If} ${FileExists} "$INSTDIR\resources\installer\postgresql\uninstall-pg.ps1"
    nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -ExecutionPolicy Bypass -NoProfile -NonInteractive -File "$INSTDIR\resources\installer\postgresql\uninstall-pg.ps1" -PgBinDir "$INSTDIR\resources\pgsql\bin" -ServiceName "HitzQMS-PostgreSQL" -DataDir "C:\ProgramData\HitzQMS\pgdata" -CredentialsPath "C:\ProgramData\HitzQMS\credentials.json"'
  ${ElseIf} ${FileExists} "$INSTDIR\resources\app\installer\postgresql\uninstall-pg.ps1"
    nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -ExecutionPolicy Bypass -NoProfile -NonInteractive -File "$INSTDIR\resources\app\installer\postgresql\uninstall-pg.ps1" -PgBinDir "$INSTDIR\resources\pgsql\bin" -ServiceName "HitzQMS-PostgreSQL" -DataDir "C:\ProgramData\HitzQMS\pgdata" -CredentialsPath "C:\ProgramData\HitzQMS\credentials.json"'
  ${ElseIf} ${FileExists} "$INSTDIR\installer\postgresql\uninstall-pg.ps1"
    nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -ExecutionPolicy Bypass -NoProfile -NonInteractive -File "$INSTDIR\installer\postgresql\uninstall-pg.ps1" -PgBinDir "$INSTDIR\resources\pgsql\bin" -ServiceName "HitzQMS-PostgreSQL" -DataDir "C:\ProgramData\HitzQMS\pgdata" -CredentialsPath "C:\ProgramData\HitzQMS\credentials.json"'
  ${EndIf}

  DetailPrint "Database service cleanup complete. Data directory, credentials, and vault preserved."

  SetShellVarContext all
  ; Do not delete pgdata, credentials, qms-runtime, vault, uploads, or backups.
  Delete "$APPDATA\HitzQMS\installation-mode.txt"

  ${If} ${FileExists} "C:\ProgramData\HitzQMS\qms-runtime.json"
    nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -ExecutionPolicy Bypass -NoProfile -NonInteractive -Command "$$p=''C:\ProgramData\HitzQMS\qms-runtime.json''; if(Test-Path $$p){ $$o=Get-Content -Raw $$p|ConvertFrom-Json; if($$o.PSObject.Properties[''version'']){ $$o.PSObject.Properties.Remove(''version'') }; $$o.updatedAt=(Get-Date).ToString(''o''); $$utf8=New-Object System.Text.UTF8Encoding $$false; [System.IO.File]::WriteAllText($$p,($$o|ConvertTo-Json -Depth 8),$$utf8) }"'
  ${EndIf}
!macroend
