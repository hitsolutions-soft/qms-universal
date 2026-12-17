; ==============================================================================
; HitzQMS Universal -- NSIS Hooks for Independent Remote Updater Service
; Registers/unregisters Windows Service: HitzQMS-Updater (NT AUTHORITY\SYSTEM)
; Preserves C:\ProgramData\HitzQMS\updater vault, logs, state, and backups.
; Operates independently of QMS_DISABLE_CLOUD_SYNC=1.
; ==============================================================================

!macro QmsInstallUpdaterService
  DetailPrint "Checking independent remote updater service (HitzQMS-Updater)..."
  ${If} ${FileExists} "$INSTDIR\resources\installer\updater\install-updater-service.ps1"
    nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -ExecutionPolicy Bypass -NoProfile -NonInteractive -File "$INSTDIR\resources\installer\updater\install-updater-service.ps1" -InstallDir "$INSTDIR" -ServiceName "HitzQMS-Updater" -ProgramDataDir "C:\ProgramData\HitzQMS"'
    Pop $0
    DetailPrint "HitzQMS-Updater registration script completed (exit=$0)."
  ${ElseIf} ${FileExists} "$INSTDIR\resources\app\installer\updater\install-updater-service.ps1"
    nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -ExecutionPolicy Bypass -NoProfile -NonInteractive -File "$INSTDIR\resources\app\installer\updater\install-updater-service.ps1" -InstallDir "$INSTDIR" -ServiceName "HitzQMS-Updater" -ProgramDataDir "C:\ProgramData\HitzQMS"'
    Pop $0
    DetailPrint "HitzQMS-Updater registration script completed (exit=$0)."
  ${Else}
    DetailPrint "HitzQMS-Updater installer script not bundled in this package; skipping."
  ${EndIf}
!macroend

!macro QmsUninstallUpdaterService
  DetailPrint "Stopping and unregistering HitzQMS-Updater service (updater vault and audit logs preserved)..."
  ${If} ${FileExists} "$INSTDIR\resources\installer\updater\uninstall-updater-service.ps1"
    nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -ExecutionPolicy Bypass -NoProfile -NonInteractive -File "$INSTDIR\resources\installer\updater\uninstall-updater-service.ps1" -ServiceName "HitzQMS-Updater"'
  ${ElseIf} ${FileExists} "$INSTDIR\resources\app\installer\updater\uninstall-updater-service.ps1"
    nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -ExecutionPolicy Bypass -NoProfile -NonInteractive -File "$INSTDIR\resources\app\installer\updater\uninstall-updater-service.ps1" -ServiceName "HitzQMS-Updater"'
  ${Else}
    nsExec::ExecToLog '"$SYSDIR\sc.exe" stop HitzQMS-Updater'
    nsExec::ExecToLog '"$SYSDIR\sc.exe" delete HitzQMS-Updater'
  ${EndIf}
!macroend
