#Requires -Version 5.1
<#
.SYNOPSIS
  HitzQMS Universal -- Unregister HitzQMS-Updater Windows Service (non-destructive).
  Stops and removes the Windows Service registration while preserving
  C:\ProgramData\HitzQMS\updater\vault, logs, state, and retained-installers.
#>
[CmdletBinding()]
param(
    [string]$ServiceName = "HitzQMS-Updater"
)

$ErrorActionPreference = "Continue"

if (-not $ServiceName -or $ServiceName -notmatch '^[A-Za-z0-9._-]+$') {
    exit 0
}

try {
    $svc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
    if ($svc) {
        if ($svc.Status -ne "Stopped") {
            Stop-Service -Name $ServiceName -Force -ErrorAction SilentlyContinue
            try { $svc.WaitForStatus("Stopped", [TimeSpan]::FromSeconds(20)) } catch {}
        }
        & sc.exe delete "$ServiceName" 2>&1 | Out-Null
    }
} catch {}

exit 0
