; ==============================================================================
; HitzQMS Universal — NSIS Installer & Uninstaller Custom Hooks
; Supports: Main Server + Dispenser | Fresh Main Server | Main Server + Local Workstation |
;           Fresh Isolated Environment | Upgrade Existing Main Server | Workstation | Repair
; Protects existing ProgramData databases/config — never deletes them to proceed.
; Universal ProgramData root: C:\ProgramData\HitzQMS
; Fresh Isolated Environment instances: C:\ProgramData\HitzQMS-Instances\<instanceId>
;   (active one named in C:\ProgramData\HitzQMS-Instances\active-instance.txt)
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

; ------------------------------------------------------------------------------
; Shared inline helpers (usable by installer and uninstaller; they are macros, not
; Functions, so no un. variants are needed). They use $R5-$R9 as scratch registers.
; ------------------------------------------------------------------------------
; Reads the first line of a small text file and drops a UTF-8 BOM (EF BB BF) if present.
; FileRead returns raw ANSI bytes, so a BOM used to appear in dialogs as three junk characters.
!macro QmsReadFirstLineNoBom FILE OUTVAR
  StrCpy ${OUTVAR} ""
  ClearErrors
  FileOpen $R7 "${FILE}" r
  ${IfNot} ${Errors}
    FileReadByte $R7 $R6
    ${If} $R6 == 239
      FileReadByte $R7 $R6
      FileReadByte $R7 $R6
    ${Else}
      FileSeek $R7 0 SET
    ${EndIf}
    FileRead $R7 ${OUTVAR}
    FileClose $R7
  ${EndIf}
  !insertmacro QmsTrimCrLf ${OUTVAR}
!macroend

!macro QmsTrimCrLf VAR
  ${Do}
    StrLen $R9 ${VAR}
    ${If} $R9 == 0
      ${ExitDo}
    ${EndIf}
    StrCpy $R8 ${VAR} 1 -1
    ${If} $R8 == "$\r"
    ${OrIf} $R8 == "$\n"
    ${OrIf} $R8 == " "
      StrCpy ${VAR} ${VAR} -1
    ${Else}
      ${ExitDo}
    ${EndIf}
  ${Loop}
!macroend

; OUT = "1" only for iso-<8 digits>-<hex>: the id is used in paths, service names and
; PowerShell command lines, so nothing else (quotes, spaces, backslashes, switches) passes.
!macro QmsValidateInstanceId ID OUT
  StrCpy ${OUT} "0"
  StrLen $R9 ${ID}
  StrCpy $R8 ${ID} 4
  ${If} $R8 S== "iso-"
  ${AndIf} $R9 >= 19
  ${AndIf} $R9 <= 25
    StrCpy ${OUT} "1"
    StrCpy $R7 4
    ${Do}
      ${If} $R7 >= $R9
        ${ExitDo}
      ${EndIf}
      StrCpy $R8 ${ID} 1 $R7
      StrCpy $R6 "1"
      ${If} $R7 < 12
        ; date part: digits only
        ${Switch} $R8
          ${Case} "0"
          ${Case} "1"
          ${Case} "2"
          ${Case} "3"
          ${Case} "4"
          ${Case} "5"
          ${Case} "6"
          ${Case} "7"
          ${Case} "8"
          ${Case} "9"
            ${Break}
          ${Default}
            StrCpy $R6 "0"
            ${Break}
        ${EndSwitch}
      ${ElseIf} $R7 == 12
        ${If} $R8 != "-"
          StrCpy $R6 "0"
        ${EndIf}
      ${Else}
        ${Switch} $R8
          ${Case} "0"
          ${Case} "1"
          ${Case} "2"
          ${Case} "3"
          ${Case} "4"
          ${Case} "5"
          ${Case} "6"
          ${Case} "7"
          ${Case} "8"
          ${Case} "9"
            ${Break}
          ${Default}
            ; NSIS "==" ignores case: lowercase hex is checked with the case-sensitive S==.
            ${IfNot} $R8 S== "a"
            ${AndIfNot} $R8 S== "b"
            ${AndIfNot} $R8 S== "c"
            ${AndIfNot} $R8 S== "d"
            ${AndIfNot} $R8 S== "e"
            ${AndIfNot} $R8 S== "f"
              StrCpy $R6 "0"
            ${EndIf}
            ${Break}
        ${EndSwitch}
      ${EndIf}
      ${If} $R6 != "1"
        StrCpy ${OUT} "0"
        ${ExitDo}
      ${EndIf}
      IntOp $R7 $R7 + 1
    ${Loop}
  ${EndIf}
!macroend

!ifndef BUILD_UNINSTALLER
Var QmsModeDialog
Var QmsRadioServerDispenser
Var QmsRadioFreshServer
Var QmsRadioCombined
Var QmsRadioIsolated
Var QmsCheckIsolatedDispenser
Var QmsRadioUpgradeServer
Var QmsRadioWorkstation
Var QmsRadioRepair
Var QmsInstallRole
Var QmsInstallAction
Var QmsLocalWorkstation
Var QmsDeviceRole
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
Var QmsActiveInstanceId
Var QmsActiveDataDir
Var QmsSchemaBlocked
Var QmsSchemaMessage
Var QmsLogDir
Var QmsHadPrevModeFile
Var QmsHadPrevRuntime
Var QmsLegacyV1
Var QmsUpgradeSource
Var QmsFailReason
Var QmsOutcome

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
  StrCpy $QmsDeviceRole ""
  StrCpy $QmsDetectSummary ""
  StrCpy $QmsSchemaBlocked "0"
  StrCpy $QmsSchemaMessage ""
  StrCpy $QmsHadPrevModeFile "0"
  StrCpy $QmsHadPrevRuntime "0"

  ; Active installation identity. No pointer = the default C:\ProgramData\HitzQMS installation.
  ; A pointer written by a Fresh Isolated Environment install moves detection, upgrade and repair
  ; to that instance; a damaged pointer is never "repaired" by guessing another installation.
  StrCpy $QmsActiveInstanceId ""
  StrCpy $QmsActiveDataDir "$APPDATA\HitzQMS"
  ${If} ${FileExists} "$APPDATA\HitzQMS-Instances\active-instance.txt"
    ClearErrors
    FileOpen $0 "$APPDATA\HitzQMS-Instances\active-instance.txt" r
    ${IfNot} ${Errors}
      FileRead $0 $1 64
      FileClose $0
      !insertmacro QmsTrimCrLf $1
      !insertmacro QmsValidateInstanceId $1 $2
      ${If} $2 == "1"
        StrCpy $QmsActiveInstanceId $1
        StrCpy $QmsActiveDataDir "$APPDATA\HitzQMS-Instances\$1"
      ${Else}
        StrCpy $QmsActiveInstanceId "invalid"
        StrCpy $QmsActiveDataDir "$APPDATA\HitzQMS-Instances\_invalid-active-instance"
      ${EndIf}
    ${EndIf}
    StrCpy $QmsDetectSummary "active-instance=$QmsActiveInstanceId "
  ${EndIf}

  ; With SetShellVarContext all, $APPDATA == C:\ProgramData
  StrCpy $QmsLegacyV1 "0"
  StrCpy $QmsUpgradeSource "$QmsActiveDataDir\pgdata"
  ${If} ${FileExists} "$QmsActiveDataDir\pgdata\PG_VERSION"
    StrCpy $QmsHasPgData "1"
    StrCpy $QmsDetectSummary "$QmsDetectSummary pgdata "
  ${ElseIf} $QmsActiveInstanceId == ""
  ${AndIf} ${FileExists} "$APPDATA\HospitalQMS\pgdata\PG_VERSION"
    ; HitzQMS v1 (1.0.x) Main Server: its database lives in C:\ProgramData\HospitalQMS. It counts
    ; as an existing server so Fresh is refused and Upgrade carries the v1 data over
    ; (install-orchestrator.ps1 -> migrate-legacy-v1.ps1). Before 2.0.3 it was ignored.
    StrCpy $QmsHasPgData "1"
    StrCpy $QmsLegacyV1 "1"
    StrCpy $QmsUpgradeSource "$APPDATA\HospitalQMS\pgdata (HitzQMS v1)"
    StrCpy $QmsDetectSummary "$QmsDetectSummary v1-pgdata(HospitalQMS) "
  ${EndIf}
  ${If} $QmsActiveInstanceId == ""
  ${AndIf} $QmsHasPgData != "1"
  ${AndIf} ${FileExists} "$APPDATA\HospitalQMS\installation-mode.txt"
  ${AndIfNot} ${FileExists} "$QmsActiveDataDir\installation-mode.txt"
    ; HitzQMS v1 client-only install: keep it a workstation (no PostgreSQL / Express).
    FileOpen $0 "$APPDATA\HospitalQMS\installation-mode.txt" r
    FileRead $0 $1 32
    FileClose $0
    ${If} $1 == "client$\r$\n"
    ${OrIf} $1 == "client"
      StrCpy $QmsDetectedMode "client"
      StrCpy $QmsDetectSummary "$QmsDetectSummary v1-client(HospitalQMS) "
    ${EndIf}
  ${EndIf}

  ${If} ${FileExists} "$QmsActiveDataDir\qms-runtime.json"
    StrCpy $QmsHasRuntime "1"
    StrCpy $QmsDetectSummary "$QmsDetectSummary qms-runtime.json "
  ${EndIf}

  ${If} ${FileExists} "$QmsActiveDataDir\installation-mode.txt"
    StrCpy $QmsHasInstallModeFile "1"
    FileOpen $0 "$QmsActiveDataDir\installation-mode.txt" r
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

  DetailPrint "Existing-data detection: hasPgData=$QmsHasPgData hasRuntime=$QmsHasRuntime mode=$QmsDetectedMode ($QmsDetectSummary) dataDir=$QmsActiveDataDir"

  StrCpy $QmsExistingVersion ""
  StrCpy $QmsVersionResolveLine ""
  StrCpy $QmsVersionResolveKind ""
  StrCpy $QmsVersionResolveSource ""

  InitPluginsDir

  ; Snapshot the two configuration files the previous version's uninstaller edits during an
  ; update (it deletes installation-mode.txt and strips "version" from qms-runtime.json).
  ; A Fresh Isolated Environment install restores them byte-for-byte, so the previous
  ; installation's configuration is left exactly as it was.
  ${If} ${FileExists} "$QmsActiveDataDir\installation-mode.txt"
    CopyFiles /SILENT "$QmsActiveDataDir\installation-mode.txt" "$PLUGINSDIR\prev-installation-mode.txt"
    StrCpy $QmsHadPrevModeFile "1"
  ${EndIf}
  ${If} ${FileExists} "$QmsActiveDataDir\qms-runtime.json"
    CopyFiles /SILENT "$QmsActiveDataDir\qms-runtime.json" "$PLUGINSDIR\prev-qms-runtime.json"
    StrCpy $QmsHadPrevRuntime "1"
  ${EndIf}

  File "/oname=$PLUGINSDIR\resolve-installed-version.ps1" "${PROJECT_DIR}\installer\nsis\resolve-installed-version.ps1"

  DetailPrint "Resolving installed HitzQMS version & database schema compatibility (max supported migration: ${QMS_MAX_SUPPORTED_MIGRATION})..."
  nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -ExecutionPolicy Bypass -NoProfile -NonInteractive -File "$PLUGINSDIR\resolve-installed-version.ps1" -InstallerVersion "${VERSION}" -MaxSupportedMigration "${QMS_MAX_SUPPORTED_MIGRATION}" -AppId "com.hitzqms.universal" -UninstallAppKey "${UNINSTALL_APP_KEY}" -RuntimePath "$QmsActiveDataDir\qms-runtime.json" -ProgramDataDir "$QmsActiveDataDir" -ClearStaleRuntimeVersion -BackupDir "$QmsActiveDataDir\version-check-backups"'
  Pop $0
  Pop $QmsVersionResolveLine

  ${WordFind} "$QmsVersionResolveLine" "|" "+1" $QmsVersionResolveKind
  ${If} $QmsVersionResolveKind == "SCHEMA_INCOMPATIBLE"
    ${WordFind} "$QmsVersionResolveLine" "|" "+2" $QmsDbHighestMigrationNum
    ${WordFind} "$QmsVersionResolveLine" "|" "+3" $QmsDbHighestMigrationFile
    ${WordFind} "$QmsVersionResolveLine" "|" "+5" $QmsVersionResolveSource
    ; Only the Fresh Isolated Environment (which never opens that database) stays available.
    StrCpy $QmsSchemaBlocked "1"
    StrCpy $QmsSchemaMessage "HitzQMS Setup ${VERSION} cannot install over this database schema.$\r$\n$\r$\nLocal database highest applied migration: #$QmsDbHighestMigrationNum ($QmsDbHighestMigrationFile)$\r$\nThis installer supports up to migration: #${QMS_MAX_SUPPORTED_MIGRATION}$\r$\nSource: $QmsVersionResolveSource$\r$\n$\r$\nInstalling an older build against a newer database schema is blocked to prevent data corruption and synchronization failures.$\r$\n$\r$\nUse a newer HitzQMS installer package, or choose Fresh Isolated Environment (it never opens that database). Existing databases and credentials were NOT modified."
    DetailPrint "SCHEMA_INCOMPATIBLE: only Fresh Isolated Environment is allowed (database #$QmsDbHighestMigrationNum > #${QMS_MAX_SUPPORTED_MIGRATION})."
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

  ${If} ${Silent}
    Call QmsResolveSilentMode
  ${EndIf}
!macroend

; ------------------------------------------------------------------------------
; Silent installs never choose a mode by guessing. The HitzQMS-Updater always runs
; Setup with "/S", so the default is to keep the mode already installed on this PC:
;   existing pgdata            -> Upgrade Existing Main Server
;   installation-mode = client -> Workstation update (never creates a server database)
; A new installation or any change of mode requires an explicit
;   /QMSMODE=fresh | dispenser | isolated | upgrade | combined | workstation
;   (isolated: add /QMSDISPENSER=0 to skip the local Dispenser; default is on)
; Anything else is refused with exit code 40 before files are copied.
; ------------------------------------------------------------------------------
Function QmsResolveSilentMode
  SetShellVarContext all
  StrCpy $QmsInstallAction ""
  StrCpy $QmsInstallRole ""
  StrCpy $QmsLocalWorkstation "0"
  StrCpy $QmsDeviceRole ""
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
      StrCpy $R2 "No existing HitzQMS installation to upgrade was detected (detected=$QmsDetectedMode). A silent install never creates a new Main Server or Workstation by itself. Re-run with /QMSMODE=dispenser, /QMSMODE=fresh, /QMSMODE=isolated, /QMSMODE=combined or /QMSMODE=workstation."
    ${EndIf}
  ${ElseIf} $R1 == "upgrade"
    ${If} $QmsHasPgData == "1"
      StrCpy $QmsInstallAction "upgrade_server"
      StrCpy $QmsInstallRole "server"
    ${Else}
      StrCpy $R2 "/QMSMODE=upgrade requires an existing database at $QmsActiveDataDir\pgdata. None was found."
    ${EndIf}
  ${ElseIf} $R1 == "fresh"
    ${If} $QmsHasPgData == "1"
      StrCpy $R2 "/QMSMODE=fresh refused: a database already exists at $QmsActiveDataDir\pgdata. Setup never deletes or replaces an existing database. Use /QMSMODE=upgrade, or /QMSMODE=isolated for a separate new installation."
    ${Else}
      StrCpy $QmsInstallAction "fresh_server"
      StrCpy $QmsInstallRole "server"
    ${EndIf}
  ${ElseIf} $R1 == "dispenser"
    ; Main Server + Dispenser on this tablet (keeps an existing database: upgrade + dispenser).
    ${If} $QmsHasPgData == "1"
      StrCpy $QmsInstallAction "upgrade_server"
    ${Else}
      StrCpy $QmsInstallAction "fresh_server"
    ${EndIf}
    StrCpy $QmsInstallRole "server"
    StrCpy $QmsLocalWorkstation "1"
    StrCpy $QmsDeviceRole "dispenser"
  ${ElseIf} $R1 == "isolated"
    ; Fresh Isolated Environment: new identity, previous installations ignored and preserved.
    StrCpy $QmsInstallAction "isolated_server"
    StrCpy $QmsInstallRole "server"
    ClearErrors
    ${GetOptions} $R0 "/QMSDISPENSER=" $R3
    ${If} ${Errors}
      StrCpy $R3 "1"
    ${EndIf}
    ${If} $R3 == "0"
      StrCpy $QmsLocalWorkstation "0"
    ${Else}
      StrCpy $QmsLocalWorkstation "1"
      StrCpy $QmsDeviceRole "dispenser"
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
      StrCpy $R2 "/QMSMODE=workstation refused: this PC hosts a Main Server database ($QmsActiveDataDir\pgdata). Use /QMSMODE=upgrade or /QMSMODE=combined."
    ${Else}
      StrCpy $QmsInstallAction "workstation"
      StrCpy $QmsInstallRole "client"
    ${EndIf}
  ${Else}
    StrCpy $R2 "Unknown /QMSMODE=$R1. Use dispenser, fresh, isolated, upgrade, combined or workstation."
  ${EndIf}

  ; A newer database schema blocks every mode that would open that database.
  ${If} $QmsSchemaBlocked == "1"
  ${AndIf} $QmsInstallAction != "isolated_server"
    MessageBox MB_ICONSTOP|MB_OK "$QmsSchemaMessage" /SD IDOK
    Abort
  ${EndIf}

  ${If} $QmsInstallAction == "isolated_server"
    StrCpy $QmsLogDir "$APPDATA\HitzQMS-Instances\InstallerLogs"
  ${Else}
    StrCpy $QmsLogDir "$QmsActiveDataDir\InstallerLogs"
  ${EndIf}
  CreateDirectory "$QmsLogDir"
  ${If} $QmsInstallAction == ""
    FileOpen $R3 "$QmsLogDir\silent-mode-refused.txt" w
    FileWrite $R3 "HitzQMS Setup ${VERSION} silent install refused (exit 40).$\r$\n$R2$\r$\nhasPgData=$QmsHasPgData detectedMode=$QmsDetectedMode requested=/QMSMODE=$R1$\r$\nNothing was installed, uninstalled or modified.$\r$\n"
    FileClose $R3
    SetErrorLevel 40
    Quit
  ${EndIf}
  FileOpen $R3 "$QmsLogDir\silent-mode.txt" w
  FileWrite $R3 "action=$QmsInstallAction role=$QmsInstallRole localWorkstation=$QmsLocalWorkstation deviceRole=$QmsDeviceRole requested=/QMSMODE=$R1 hasPgData=$QmsHasPgData detectedMode=$QmsDetectedMode activeInstance=$QmsActiveInstanceId$\r$\n"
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

  ${NSD_CreateLabel} 0 0 100% 10u "Choose how to install HitzQMS on this PC. Setup never deletes an existing database."
  Pop $0

  ${If} $QmsSchemaBlocked == "1"
    ${NSD_CreateLabel} 0 11u 100% 10u "Detected: a NEWER database schema. Only Fresh Isolated Environment is available."
    Pop $0
  ${ElseIf} $QmsHasPgData == "1"
    ${NSD_CreateLabel} 0 11u 100% 10u "Detected: existing Main Server database. Fresh Main Server disabled; Upgrade preselected."
    Pop $0
  ${ElseIf} $QmsDetectedMode == "client"
    ${NSD_CreateLabel} 0 11u 100% 10u "Detected: existing Workstation installation. Workstation update is preselected."
    Pop $0
  ${ElseIf} $QmsHasRuntime == "1"
    ${NSD_CreateLabel} 0 11u 100% 10u "Detected: existing qms-runtime.json (no database). Data preserved; choose carefully."
    Pop $0
  ${Else}
    ${NSD_CreateLabel} 0 11u 100% 10u "Detected: no local QMS database on this PC."
    Pop $0
  ${EndIf}

  ${NSD_CreateRadioButton} 4u 23u 96% 10u "Main Server + Dispenser on this tablet (PostgreSQL, Express, database)"
  Pop $QmsRadioServerDispenser
  ${NSD_CreateLabel} 16u 33u 90% 9u "Dispenser opens here; counters and waiting displays connect via this PC's LAN IP:port."
  Pop $0

  ${NSD_CreateRadioButton} 4u 44u 96% 10u "Fresh Main Server only (new local PostgreSQL, no local screen role)"
  Pop $QmsRadioFreshServer

  ${NSD_CreateRadioButton} 4u 56u 96% 10u "Main Server + Local Workstation (local role chosen on first launch)"
  Pop $QmsRadioCombined

  ${NSD_CreateRadioButton} 4u 68u 96% 10u "Fresh Isolated Environment (new database, credentials and services)"
  Pop $QmsRadioIsolated
  ${NSD_CreateLabel} 16u 78u 90% 9u "Ignores previous installations: their data is never reused, changed or deleted."
  Pop $0
  ${NSD_CreateCheckbox} 16u 88u 90% 10u "Fresh Isolated Environment: also run the Dispenser on this tablet"
  Pop $QmsCheckIsolatedDispenser
  ${NSD_Check} $QmsCheckIsolatedDispenser

  ${NSD_CreateRadioButton} 4u 101u 96% 10u "Upgrade Existing Main Server (keeps database, credentials, devices)"
  Pop $QmsRadioUpgradeServer

  ${NSD_CreateRadioButton} 4u 113u 96% 10u "Install Workstation (Dispenser / Counter / Reception / Display client)"
  Pop $QmsRadioWorkstation

  ${NSD_CreateRadioButton} 4u 125u 96% 10u "Repair Existing Installation (reinstall files, keep the database)"
  Pop $QmsRadioRepair

  ; Enable/disable based on detection
  ${If} $QmsSchemaBlocked == "1"
    EnableWindow $QmsRadioServerDispenser 0
    EnableWindow $QmsRadioFreshServer 0
    EnableWindow $QmsRadioCombined 0
    EnableWindow $QmsRadioUpgradeServer 0
    EnableWindow $QmsRadioWorkstation 0
    EnableWindow $QmsRadioRepair 0
    ${NSD_Check} $QmsRadioIsolated
    StrCpy $QmsInstallAction "isolated_server"
    StrCpy $QmsInstallRole "server"
  ${ElseIf} $QmsHasPgData == "1"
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
      ${NSD_Check} $QmsRadioServerDispenser
      StrCpy $QmsInstallAction "fresh_server"
      StrCpy $QmsInstallRole "server"
      StrCpy $QmsLocalWorkstation "1"
    ${Else}
      EnableWindow $QmsRadioRepair 0
      ${NSD_Check} $QmsRadioServerDispenser
      StrCpy $QmsInstallAction "fresh_server"
      StrCpy $QmsInstallRole "server"
      StrCpy $QmsLocalWorkstation "1"
    ${EndIf}
  ${EndIf}

  nsDialogs::Show
FunctionEnd

Function QmsLeaveInstallMode
  StrCpy $QmsDeviceRole ""

  ${NSD_GetState} $QmsRadioServerDispenser $0
  ${If} $0 == ${BST_CHECKED}
    ${If} $QmsSchemaBlocked == "1"
      MessageBox MB_ICONSTOP|MB_OK "$QmsSchemaMessage" /SD IDOK
      Abort
    ${EndIf}
    ${If} $QmsHasPgData == "1"
      MessageBox MB_ICONEXCLAMATION|MB_YESNO "Main Server + Dispenser will keep and upgrade the existing database under:$\r$\n$QmsUpgradeSource$\r$\n$\r$\nA configuration and database backup is created first. The Dispenser then runs on this tablet at http://127.0.0.1:<port>; counters and waiting displays connect through this PC's LAN IP and the same HTTP port.$\r$\n$\r$\nContinue with safe upgrade?" IDYES qms_dispenser_upgrade_ok
        Abort
      qms_dispenser_upgrade_ok:
      StrCpy $QmsInstallAction "upgrade_server"
    ${Else}
      MessageBox MB_ICONINFORMATION|MB_YESNO "Main Server + Dispenser installs on this tablet:$\r$\n  - PostgreSQL (HitzQMS-PostgreSQL) and the QMS database$\r$\n  - Express backend (HitzQMS-Backend) with a LAN firewall rule$\r$\n  - the Dispenser screen, opened locally via http://127.0.0.1:<port>$\r$\n$\r$\nCounters and waiting-area displays connect through this PC's LAN IP and HTTP port (shown when Setup finishes).$\r$\n$\r$\nContinue?" IDYES qms_dispenser_ok
        Abort
      qms_dispenser_ok:
      StrCpy $QmsInstallAction "fresh_server"
    ${EndIf}
    StrCpy $QmsInstallRole "server"
    StrCpy $QmsLocalWorkstation "1"
    StrCpy $QmsDeviceRole "dispenser"
    Return
  ${EndIf}

  ${NSD_GetState} $QmsRadioFreshServer $0
  ${If} $0 == ${BST_CHECKED}
    ${If} $QmsHasPgData == "1"
      MessageBox MB_ICONSTOP|MB_OK "Fresh Main Server is not available because an existing database was found at:$\r$\n$QmsActiveDataDir\pgdata$\r$\n$\r$\nChoose Upgrade, Main Server + Local Workstation, Fresh Isolated Environment, or cancel. Existing data was NOT deleted." /SD IDOK
      Abort
    ${EndIf}
    StrCpy $QmsInstallAction "fresh_server"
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

  ${NSD_GetState} $QmsRadioIsolated $0
  ${If} $0 == ${BST_CHECKED}
    ${NSD_GetState} $QmsCheckIsolatedDispenser $1
    MessageBox MB_ICONEXCLAMATION|MB_YESNO "Fresh Isolated Environment creates a NEW, separate HitzQMS installation:$\r$\n  - new data folder under C:\ProgramData\HitzQMS-Instances\$\r$\n  - new PostgreSQL cluster, service, port and generated credentials$\r$\n  - new backend task, HTTP port and configuration$\r$\n$\r$\nPrevious HitzQMS installations, databases, credentials and configuration are ignored: they are never reused, changed or deleted. The normal application-update step stops the previous HitzQMS services (their data stays on disk).$\r$\n$\r$\nCounters and displays must be pointed at the NEW LAN address shown when Setup finishes.$\r$\n$\r$\nCreate the Fresh Isolated Environment?" IDYES qms_isolated_ok
      Abort
    qms_isolated_ok:
    StrCpy $QmsInstallAction "isolated_server"
    StrCpy $QmsInstallRole "server"
    ${If} $1 == ${BST_CHECKED}
      StrCpy $QmsLocalWorkstation "1"
      StrCpy $QmsDeviceRole "dispenser"
    ${Else}
      StrCpy $QmsLocalWorkstation "0"
    ${EndIf}
    Return
  ${EndIf}

  ${NSD_GetState} $QmsRadioUpgradeServer $0
  ${If} $0 == ${BST_CHECKED}
    ${If} $QmsHasPgData != "1"
      MessageBox MB_ICONSTOP|MB_OK "Upgrade Existing Main Server requires an existing pgdata directory. None was found. Choose Fresh Main Server instead." /SD IDOK
      Abort
    ${EndIf}
    MessageBox MB_ICONEXCLAMATION|MB_YESNO "Upgrade will preserve the existing database under:$\r$\n$QmsUpgradeSource$\r$\n$\r$\nA configuration and database backup will be created first. Compatible migrations will run automatically.$\r$\n$\r$\nContinue with safe upgrade?" IDYES qms_upgrade_ok
      Abort
    qms_upgrade_ok:
    StrCpy $QmsInstallAction "upgrade_server"
    StrCpy $QmsInstallRole "server"
    StrCpy $QmsLocalWorkstation "0"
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

  ; Logs of a Fresh Isolated Environment install never go into a previous installation's folder.
  ${If} $QmsInstallAction == "isolated_server"
    StrCpy $QmsLogDir "$APPDATA\HitzQMS-Instances\InstallerLogs"
  ${Else}
    StrCpy $QmsLogDir "$QmsActiveDataDir\InstallerLogs"
  ${EndIf}
  ; Default installation logs: C:\ProgramData\HitzQMS\InstallerLogs
  CreateDirectory "$QmsLogDir"

  ReadEnvStr $1 "USERNAME"
  ${If} $QmsInstallAction != "isolated_server"
    CreateDirectory "$QmsActiveDataDir"
    FileOpen $0 "$QmsActiveDataDir\setup-operator.txt" w
    FileWrite $0 "$1"
    FileClose $0
  ${EndIf}

  DetailPrint "HitzQMS Setup ${VERSION} — staged install (progress continues after file copy)."
  ${If} $QmsInstallAction == ""
    ; Never guess a mode here: guessing silently turned Workstation PCs into Main Servers.
    DetailPrint "No installation mode was selected (hasPgData=$QmsHasPgData mode=$QmsDetectedMode). Refusing to guess."
    MessageBox MB_ICONSTOP|MB_OK "No installation mode was selected. Setup will not guess between Fresh Main Server, Upgrade and Workstation.$\r$\n$\r$\nRun Setup again and choose a mode (silent installs: /QMSMODE=dispenser|fresh|isolated|upgrade|combined|workstation).$\r$\nExisting databases were NOT modified." /SD IDOK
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
    StrCpy $QmsDeviceRole ""
  ${EndIf}
  FileOpen $2 "$QmsLogDir\install-action.txt" w
  FileWrite $2 "$QmsInstallAction|$QmsInstallRole|$QmsLocalWorkstation|$QmsDeviceRole"
  FileClose $2
  DetailPrint "Install action=$QmsInstallAction role=$QmsInstallRole localWorkstation=$QmsLocalWorkstation deviceRole=$QmsDeviceRole hasPgData=$QmsHasPgData dataDir=$QmsActiveDataDir"
  DetailPrint "Installer logs: $QmsLogDir\"

  ${If} $QmsInstallAction == "isolated_server"
    ; The previous version's uninstaller (run by the update step before this point) edited
    ; these two files. Put them back exactly as they were before Setup started.
    ${If} $QmsHadPrevModeFile == "1"
    ${AndIf} ${FileExists} "$PLUGINSDIR\prev-installation-mode.txt"
      CopyFiles /SILENT "$PLUGINSDIR\prev-installation-mode.txt" "$QmsActiveDataDir\installation-mode.txt"
    ${EndIf}
    ${If} $QmsHadPrevRuntime == "1"
    ${AndIf} ${FileExists} "$PLUGINSDIR\prev-qms-runtime.json"
      CopyFiles /SILENT "$PLUGINSDIR\prev-qms-runtime.json" "$QmsActiveDataDir\qms-runtime.json"
    ${EndIf}
    DetailPrint "Fresh Isolated Environment: previous installation configuration restored unchanged ($QmsActiveDataDir). Its data was not read for credentials and not modified."
  ${EndIf}

  ; Final safety: never provision a fresh cluster over existing pgdata
  ${If} $QmsInstallAction == "fresh_server"
    ${If} ${FileExists} "$QmsActiveDataDir\pgdata\PG_VERSION"
      MessageBox MB_ICONSTOP|MB_OK "Refusing Fresh Main Server: pgdata already exists. Existing database preserved. Choose Upgrade instead." /SD IDOK
      SetErrorLevel 1
      Quit
    ${EndIf}
  ${EndIf}

  ; Final safety: never flip a server PC to workstation in customInstall
  ${If} $QmsInstallRole == "client"
    ${If} ${FileExists} "$QmsActiveDataDir\pgdata\PG_VERSION"
      MessageBox MB_ICONSTOP|MB_OK "Refusing Workstation install: Main Server pgdata is present. Existing database preserved." /SD IDOK
      SetErrorLevel 1
      Quit
    ${EndIf}
  ${EndIf}

  ; --------------------------------------------------------------------------
  ; Single timed orchestrator for all post-copy stages.
  ; Stages: preflight -> backup -> PostgreSQL -> backend/health -> video -> combined
  ;         -> updater -> (isolated) activate new instance.
  ; --------------------------------------------------------------------------
  StrCpy $QmsPgBin "$INSTDIR\resources\pgsql\bin"
  StrCpy $QmsMigrationsDir "$INSTDIR\resources\app\backend\db\migrations"

  InitPluginsDir
  File "/oname=$PLUGINSDIR\install-orchestrator.ps1" "${PROJECT_DIR}\installer\nsis\install-orchestrator.ps1"
  File "/oname=$PLUGINSDIR\enable-local-workstation.ps1" "${PROJECT_DIR}\installer\nsis\enable-local-workstation.ps1"
  StrCpy $QmsOrchScript "$PLUGINSDIR\install-orchestrator.ps1"

  Delete "$QmsLogDir\current-stage.txt"
  Delete "$QmsLogDir\last-install-summary.txt"
  Delete "$QmsLogDir\last-install-outcome.txt"
  Delete "$QmsLogDir\last-install-error.txt"
  DetailPrint "Running installation orchestrator (stage timeouts enforced; database never deleted)..."
  ClearErrors
  nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -ExecutionPolicy Bypass -NoProfile -NonInteractive -File "$QmsOrchScript" -InstallDir "$INSTDIR" -InstallAction "$QmsInstallAction" -InstallRole "$QmsInstallRole" -LocalWorkstation "$QmsLocalWorkstation" -DeviceRole "$QmsDeviceRole" -LogRootDir "$QmsLogDir" -InstallerVersion "${VERSION}" -BackendUser "$1" -PgBinDir "$QmsPgBin" -MigrationsDir "$QmsMigrationsDir"'
  Pop $0
  FileOpen $2 "$QmsLogDir\orchestrator-exit.txt" w
  FileWrite $2 "exit=$0$\r$\naction=$QmsInstallAction$\r$\nrole=$QmsInstallRole$\r$\nlocalWorkstation=$QmsLocalWorkstation$\r$\ndeviceRole=$QmsDeviceRole"
  FileClose $2
  DetailPrint "Orchestrator exit code: $0 (recorded in $QmsLogDir\orchestrator-exit.txt)"

  ${If} $0 != 0
    StrCpy $QmsFailedStage ""
    ${If} ${FileExists} "$QmsLogDir\current-stage.txt"
      !insertmacro QmsReadFirstLineNoBom "$QmsLogDir\current-stage.txt" $QmsFailedStage
    ${EndIf}
    ${If} $QmsFailedStage == ""
      ${If} ${FileExists} "$QmsActiveDataDir\last-install-stage.txt"
        !insertmacro QmsReadFirstLineNoBom "$QmsActiveDataDir\last-install-stage.txt" $QmsFailedStage
      ${EndIf}
    ${EndIf}
    ; What failed and what to do (one line) and what happened to the data (checked on disk by the
    ; orchestrator). The old dialog always said "Existing databases and credentials were
    ; preserved", even when no database existed or a new empty one had just been created.
    StrCpy $QmsFailReason ""
    ${If} ${FileExists} "$QmsLogDir\last-install-error.txt"
      !insertmacro QmsReadFirstLineNoBom "$QmsLogDir\last-install-error.txt" $QmsFailReason
    ${EndIf}
    StrCpy $QmsOutcome ""
    ${If} ${FileExists} "$QmsLogDir\last-install-outcome.txt"
      ClearErrors
      FileOpen $2 "$QmsLogDir\last-install-outcome.txt" r
      ${Do}
        FileRead $2 $3
        ${If} ${Errors}
          ${ExitDo}
        ${EndIf}
        !insertmacro QmsTrimCrLf $3
        ${If} $3 != ""
          StrCpy $QmsOutcome "$QmsOutcome$3$\r$\n"
        ${EndIf}
      ${Loop}
      FileClose $2
    ${EndIf}
    ${If} $QmsOutcome == ""
      StrCpy $QmsOutcome "Setup could not confirm the state of the database. Check the log before running Setup again.$\r$\n"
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

    DetailPrint "FATAL: $QmsFailedStage (exit $0)"
    DetailPrint "Reason: $QmsFailReason"
    DetailPrint "Data: $QmsOutcome"
    DetailPrint "Logs: $QmsLogDir\  and  $QmsActiveDataDir\pg-install.log"
    MessageBox MB_ICONSTOP|MB_OK "HitzQMS Setup failed at:$\r$\n$QmsFailedStage (exit code $0)$\r$\n$\r$\n$QmsFailReason$\r$\n$\r$\nYour data:$\r$\n$QmsOutcome$\r$\nFull log (folder opens now):$\r$\n$QmsLogDir\" /SD IDOK
    ExecShell "open" "$QmsLogDir"
    SetErrorLevel 1
    Quit
  ${EndIf}

  DetailPrint "Staged installation completed successfully (orchestrator exit 0)."

  ; Show how this installation is reached (local Dispenser and LAN devices).
  StrCpy $5 ""
  ${If} ${FileExists} "$QmsLogDir\last-install-summary.txt"
    ClearErrors
    FileOpen $2 "$QmsLogDir\last-install-summary.txt" r
    ${Do}
      FileRead $2 $3
      ${If} ${Errors}
        ${ExitDo}
      ${EndIf}
      !insertmacro QmsTrimCrLf $3
      ${If} $3 != ""
        DetailPrint "$3"
        StrCpy $5 "$5$3$\r$\n"
      ${EndIf}
    ${Loop}
    FileClose $2
  ${EndIf}
  ${If} $QmsInstallRole == "server"
  ${AndIf} $5 != ""
    MessageBox MB_ICONINFORMATION|MB_OK "HitzQMS is installed.$\r$\n$\r$\n$5" /SD IDOK
  ${EndIf}

  CreateShortCut "$SMSTARTUP\HitzQMS.lnk" "$INSTDIR\Hospital-QMS.exe"
  Delete "$SMSTARTUP\Hospital Queue Management System.lnk"
!macroend

!macro customUnInstall
  !insertmacro QmsUninstallUpdaterService
  DetailPrint "Stopping and cleaning up HitzQMS Backend Service..."

  Delete "$SMSTARTUP\HitzQMS.lnk"
  Delete "$SMSTARTUP\Hospital Queue Management System.lnk"

  ; Which installation identity is active? Only ITS service and task are stopped/unregistered.
  ; $R1 data dir, $R2 PostgreSQL service, $R3 backend task, $R4 instance id ("" = default).
  StrCpy $R1 "C:\ProgramData\HitzQMS"
  StrCpy $R2 "HitzQMS-PostgreSQL"
  StrCpy $R3 "HitzQMS-Backend"
  StrCpy $R4 ""
  ${If} ${FileExists} "C:\ProgramData\HitzQMS-Instances\active-instance.txt"
    ClearErrors
    FileOpen $0 "C:\ProgramData\HitzQMS-Instances\active-instance.txt" r
    ${IfNot} ${Errors}
      FileRead $0 $1 64
      FileClose $0
      !insertmacro QmsTrimCrLf $1
      !insertmacro QmsValidateInstanceId $1 $2
      ${If} $2 == "1"
        StrCpy $R4 "$1"
        StrCpy $R1 "C:\ProgramData\HitzQMS-Instances\$1"
        StrCpy $R2 "HitzQMS-PostgreSQL-$1"
        StrCpy $R3 "HitzQMS-Backend-$1"
      ${Else}
        ; Damaged pointer: do not touch any service rather than guess one.
        StrCpy $R4 "invalid"
      ${EndIf}
    ${EndIf}
  ${EndIf}

  ${If} $R4 == "invalid"
    DetailPrint "Active instance pointer is invalid; no HitzQMS service or database was touched."
  ${Else}
    DetailPrint "Active installation: $R1 (service $R2, task $R3)"

    ${If} ${FileExists} "$INSTDIR\resources\installer\backend\uninstall-backend-service.ps1"
      nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -ExecutionPolicy Bypass -NoProfile -NonInteractive -File "$INSTDIR\resources\installer\backend\uninstall-backend-service.ps1" -TaskName "$R3" -RuntimeConfigPath "$R1\qms-runtime.json" -InstanceId "$R4"'
    ${ElseIf} ${FileExists} "$INSTDIR\resources\app\installer\backend\uninstall-backend-service.ps1"
      nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -ExecutionPolicy Bypass -NoProfile -NonInteractive -File "$INSTDIR\resources\app\installer\backend\uninstall-backend-service.ps1" -TaskName "$R3" -RuntimeConfigPath "$R1\qms-runtime.json" -InstanceId "$R4"'
    ${ElseIf} ${FileExists} "$INSTDIR\installer\backend\uninstall-backend-service.ps1"
      nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -ExecutionPolicy Bypass -NoProfile -NonInteractive -File "$INSTDIR\installer\backend\uninstall-backend-service.ps1" -TaskName "$R3" -RuntimeConfigPath "$R1\qms-runtime.json" -InstanceId "$R4"'
    ${EndIf}

    DetailPrint "Backend service removal complete."

    DetailPrint "Stopping and unregistering the database service (data directory preserved)..."

    ${If} ${FileExists} "$INSTDIR\resources\installer\postgresql\uninstall-pg.ps1"
      nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -ExecutionPolicy Bypass -NoProfile -NonInteractive -File "$INSTDIR\resources\installer\postgresql\uninstall-pg.ps1" -PgBinDir "$INSTDIR\resources\pgsql\bin" -ServiceName "$R2" -DataDir "$R1\pgdata" -CredentialsPath "$R1\credentials.json"'
    ${ElseIf} ${FileExists} "$INSTDIR\resources\app\installer\postgresql\uninstall-pg.ps1"
      nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -ExecutionPolicy Bypass -NoProfile -NonInteractive -File "$INSTDIR\resources\app\installer\postgresql\uninstall-pg.ps1" -PgBinDir "$INSTDIR\resources\pgsql\bin" -ServiceName "$R2" -DataDir "$R1\pgdata" -CredentialsPath "$R1\credentials.json"'
    ${ElseIf} ${FileExists} "$INSTDIR\installer\postgresql\uninstall-pg.ps1"
      nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -ExecutionPolicy Bypass -NoProfile -NonInteractive -File "$INSTDIR\installer\postgresql\uninstall-pg.ps1" -PgBinDir "$INSTDIR\resources\pgsql\bin" -ServiceName "$R2" -DataDir "$R1\pgdata" -CredentialsPath "$R1\credentials.json"'
    ${EndIf}

    DetailPrint "Database service cleanup complete. Data directory, credentials, and vault preserved."

    SetShellVarContext all
    ; Do not delete pgdata, credentials, qms-runtime, vault, uploads, or backups.
    ; The active-instance pointer is kept too, so a reinstall offers Upgrade of the same data.
    Delete "$R1\installation-mode.txt"

    ${If} ${FileExists} "$R1\qms-runtime.json"
      nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -ExecutionPolicy Bypass -NoProfile -NonInteractive -Command "$$p=''$R1\qms-runtime.json''; if(Test-Path $$p){ $$o=Get-Content -Raw $$p|ConvertFrom-Json; if($$o.PSObject.Properties[''version'']){ $$o.PSObject.Properties.Remove(''version'') }; $$o.updatedAt=(Get-Date).ToString(''o''); $$utf8=New-Object System.Text.UTF8Encoding $$false; [System.IO.File]::WriteAllText($$p,($$o|ConvertTo-Json -Depth 8),$$utf8) }"'
    ${EndIf}
  ${EndIf}
!macroend
