#Requires -Version 5.1
<#
.SYNOPSIS
  Reference registration script for the standalone HitzQMS-Updater Windows Service.
  M1 artifact ONLY — do not execute on production hosts until release signing keys and M2+ backend are approved.

.DESCRIPTION
  - Creates protected configuration directories under C:\ProgramData\HitzQMS\updater
  - Restricts NTFS ACLs strictly to NT AUTHORITY\SYSTEM and BUILTIN\Administrators
  - Registers HitzQMS-Updater Windows Service running under LocalSystem (NT AUTHORITY\SYSTEM)
  - Configures automatic delayed startup and bounded restart recovery actions
  - Does NOT stop or alter HitzQMS-PostgreSQL, HitzQMS-Backend, pgdata, or C:\ProgramData\HitzQMS\vault
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [Parameter(Mandatory = $true)]
    [string]$ExecutablePath,
    [string]$ServiceName = "HitzQMS-Updater",
    [string]$DisplayName = "HitzQMS Universal Remote Updater",
    [string]$UpdaterRoot = "C:\ProgramData\HitzQMS\updater"
)

$ErrorActionPreference = "Stop"

if (-not (Test-Path -LiteralPath $ExecutablePath)) {
    throw "Updater executable not found: $ExecutablePath"
}

$dirs = @(
    $UpdaterRoot,
    (Join-Path $UpdaterRoot "vault"),
    (Join-Path $UpdaterRoot "staging"),
    (Join-Path $UpdaterRoot "retained-installers"),
    (Join-Path $UpdaterRoot "logs"),
    (Join-Path $UpdaterRoot "state")
)

foreach ($dir in $dirs) {
    if (-not (Test-Path -LiteralPath $dir)) {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
    }
    & icacls.exe "$dir" /inheritance:r /grant:r "SYSTEM:(OI)(CI)(F)" "BUILTIN\Administrators:(OI)(CI)(F)" | Out-Null
}

$existing = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
if ($existing) {
    if ($existing.Status -ne 'Stopped') {
        Stop-Service -Name $ServiceName -Force
    }
    & sc.exe delete $ServiceName | Out-Null
    Start-Sleep -Seconds 2
}

$binPath = "`"$ExecutablePath`""
if ($PSCmdlet.ShouldProcess($ServiceName, "Register Windows Service under NT AUTHORITY\SYSTEM")) {
    & sc.exe create $ServiceName binPath= $binPath start= delayed-auto obj= "LocalSystem" DisplayName= $DisplayName | Out-Null
    & sc.exe description $ServiceName "Independent remote software updater for HitzQMS Universal. Verifies Ed25519 manifests, SHA-512 digests, and Authenticode signatures before maintenance-window installation." | Out-Null
    & sc.exe failure $ServiceName reset= 86400 actions= restart/60000/restart/120000/restart/300000 | Out-Null
    Write-Output "Registered Windows Service '$ServiceName' under NT AUTHORITY\SYSTEM."
}
