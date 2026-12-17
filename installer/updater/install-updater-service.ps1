#Requires -Version 5.1
<#
.SYNOPSIS
  HitzQMS Universal -- Independent Remote Updater Windows Service Provisioning
  Installs and registers HitzQMS-Updater under NT AUTHORITY\SYSTEM.

.DESCRIPTION
  - Operates independently of HitzQMS-Backend and QMS_DISABLE_CLOUD_SYNC=1.
  - Creates and ACL-hardens C:\ProgramData\HitzQMS\updater (SYSTEM & Administrators only).
  - Preserves existing updater-config.json, DPAPI updater credential, audit logs, and retained installers.
  - Never stops HitzQMS-PostgreSQL or modifies pgdata, sync_outbox, head_office_sync_delivery,
    branch-identity.json, or C:\ProgramData\HitzQMS\vault\branch_installation.dpapi.
#>
[CmdletBinding()]
param(
    [string]$InstallDir = "",
    [string]$ServiceName = "HitzQMS-Updater",
    [string]$DisplayName = "HitzQMS Universal Remote Updater",
    [string]$ProgramDataDir = "C:\ProgramData\HitzQMS",
    [string]$UpdaterRootDir = "",
    [string]$LogPath = "",
    # PostgreSQL service of the installation this updater serves. A Fresh Isolated Environment
    # passes HitzQMS-PostgreSQL-<id>; with the default value nothing changes for the default install.
    [string]$PgServiceName = "HitzQMS-PostgreSQL"
)

$ErrorActionPreference = "Stop"

if (-not $UpdaterRootDir) {
    $UpdaterRootDir = Join-Path $ProgramDataDir "updater"
}
if (-not $LogPath) {
    $LogPath = Join-Path $ProgramDataDir "updater-install.log"
}
if ($PgServiceName -notmatch '^[A-Za-z0-9._-]+$') { throw "Invalid PostgreSQL service name '$PgServiceName'." }
foreach ($p in @($ProgramDataDir, $UpdaterRootDir)) {
    if ($p -match '["%]') { throw "Invalid updater path '$p'." }
}
# The updater's built-in defaults are C:\ProgramData\HitzQMS and HitzQMS-PostgreSQL. Any other
# installation (Fresh Isolated Environment) pins its own folders and service on the service command
# line, so backups, health checks and safety checks never touch another installation.
$defaultProgramDataDir = 'C:\ProgramData\HitzQMS'
$pinInstallation = (([System.IO.Path]::GetFullPath($ProgramDataDir).TrimEnd('\')) -ne $defaultProgramDataDir) -or ($PgServiceName -ne 'HitzQMS-PostgreSQL')

function Write-UpdaterInstallLog([string]$Message, [string]$Level = "INFO") {
    $line = "[{0}] [{1}] {2}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $Level, $Message
    Write-Host $line
    try {
        $logParent = Split-Path -Parent $LogPath
        if ($logParent -and -not (Test-Path -LiteralPath $logParent)) {
            New-Item -ItemType Directory -Force -Path $logParent | Out-Null
        }
        Add-Content -LiteralPath $LogPath -Value $line -Encoding UTF8 -ErrorAction SilentlyContinue
    } catch {}
}

if (-not $ServiceName -or $ServiceName -notmatch '^[A-Za-z0-9._-]+$') {
    throw "Invalid Windows service name '$ServiceName'."
}

$exeCandidates = @()
if ($InstallDir) {
    $exeCandidates += (Join-Path $InstallDir "resources\updater\HitzQMS.Updater.Service.exe")
    $exeCandidates += (Join-Path $InstallDir "updater\HitzQMS.Updater.Service.exe")
}
$exeCandidates += "C:\Program Files\HitzQMS\resources\updater\HitzQMS.Updater.Service.exe"

$updaterExe = $null
foreach ($cand in $exeCandidates) {
    if ($cand -and (Test-Path -LiteralPath $cand)) {
        $updaterExe = [System.IO.Path]::GetFullPath($cand)
        break
    }
}

if (-not $updaterExe) {
    Write-UpdaterInstallLog "HitzQMS.Updater.Service.exe was not bundled in this package; skipping service registration (existing database and services untouched)." "WARN"
    exit 0
}

Write-UpdaterInstallLog "Provisioning independent Windows Service '$ServiceName' under NT AUTHORITY\SYSTEM."
Write-UpdaterInstallLog "Updater binary: $updaterExe"
Write-UpdaterInstallLog "Updater root:   $UpdaterRootDir (independent of QMS_DISABLE_CLOUD_SYNC)"

# 1. Create & ACL-harden protected updater directories (preserving existing config/vault/logs/state).
$protectedDirs = @(
    $UpdaterRootDir,
    (Join-Path $UpdaterRootDir "vault"),
    (Join-Path $UpdaterRootDir "staging"),
    (Join-Path $UpdaterRootDir "retained-installers"),
    (Join-Path $UpdaterRootDir "logs"),
    (Join-Path $UpdaterRootDir "state")
)

foreach ($dir in $protectedDirs) {
    if (-not (Test-Path -LiteralPath $dir)) {
        New-Item -ItemType Directory -Force -Path $dir | Out-Null
    }
    try {
        & icacls.exe "$dir" /inheritance:r /grant:r "SYSTEM:(OI)(CI)(F)" "BUILTIN\Administrators:(OI)(CI)(F)" 2>&1 | Out-Null
    } catch {
        Write-UpdaterInstallLog "ACL hardening note on ${dir}: $_" "WARN"
    }
}

# Copy production configuration template for reference (NEVER overwrite live updater-config.json or DPAPI vault).
$templateCandidates = @()
if ($InstallDir) {
    $templateCandidates += (Join-Path $InstallDir "resources\updater\config\updater-config.production.template.json")
}
$templateCandidates += "C:\Program Files\HitzQMS\resources\updater\config\updater-config.production.template.json"
foreach ($tpl in $templateCandidates) {
    if ($tpl -and (Test-Path -LiteralPath $tpl)) {
        try {
            $dstTemplate = Join-Path $UpdaterRootDir "updater-config.production.template.json"
            Copy-Item -LiteralPath $tpl -Destination $dstTemplate -Force
            if ($pinInstallation) {
                # This installation's template must name its own folders and PostgreSQL service:
                # a live updater-config.json made from it overrides the service command line.
                $tplObj = Get-Content -LiteralPath $dstTemplate -Raw | ConvertFrom-Json
                if ($tplObj.PSObject.Properties['Updater']) {
                    $tplObj.Updater | Add-Member -NotePropertyName UpdaterRootDirectory -NotePropertyValue $UpdaterRootDir -Force
                    $tplObj.Updater | Add-Member -NotePropertyName QmsProgramDataDirectory -NotePropertyValue $ProgramDataDir -Force
                    $tplObj.Updater | Add-Member -NotePropertyName PostgreSqlServiceName -NotePropertyValue $PgServiceName -Force
                    [System.IO.File]::WriteAllText($dstTemplate, ($tplObj | ConvertTo-Json -Depth 10), (New-Object System.Text.UTF8Encoding $false))
                }
            }
            & icacls.exe "$dstTemplate" /inheritance:r /grant:r "SYSTEM:(F)" "BUILTIN\Administrators:(F)" 2>&1 | Out-Null
            Write-UpdaterInstallLog "Copied updater production config template to $dstTemplate (live config and vault untouched)."
        } catch {
            Write-UpdaterInstallLog "Note copying updater config template: $_" "WARN"
        }
        break
    }
}

# 2. Register or update HitzQMS-Updater Windows Service under NT AUTHORITY\SYSTEM (LocalSystem).
$binPathArg = "`"$updaterExe`""
$existingSvc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
if ($existingSvc) {
    if ($existingSvc.Status -ne "Stopped") {
        Write-UpdaterInstallLog "Stopping existing '$ServiceName' service before updating binary registration..."
        try {
            Stop-Service -Name $ServiceName -Force -ErrorAction Stop
            $existingSvc.WaitForStatus("Stopped", [TimeSpan]::FromSeconds(30))
        } catch {
            Write-UpdaterInstallLog "Note stopping existing service: $_" "WARN"
        }
    }
    & sc.exe config "$ServiceName" binPath= "$binPathArg" start= delayed-auto obj= "LocalSystem" DisplayName= "$DisplayName" 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to update Windows Service '$ServiceName' configuration (sc.exe exit=$LASTEXITCODE)."
    }
} else {
    & sc.exe create "$ServiceName" binPath= "$binPathArg" start= delayed-auto obj= "LocalSystem" DisplayName= "$DisplayName" 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to create Windows Service '$ServiceName' (sc.exe exit=$LASTEXITCODE)."
    }
}

if ($pinInstallation) {
    # sc.exe cannot carry nested quotes reliably from PowerShell 5.1: write ImagePath directly.
    $imagePath = ('"{0}" --Updater:UpdaterRootDirectory="{1}" --Updater:QmsProgramDataDirectory="{2}" --Updater:PostgreSqlServiceName={3}' -f $updaterExe, $UpdaterRootDir, $ProgramDataDir, $PgServiceName)
    Set-ItemProperty -LiteralPath ("HKLM:\SYSTEM\CurrentControlSet\Services\{0}" -f $ServiceName) -Name ImagePath -Value $imagePath -Type ExpandString
    Write-UpdaterInstallLog "Updater pinned to this installation: data=$ProgramDataDir root=$UpdaterRootDir postgres=$PgServiceName"
}

& sc.exe description "$ServiceName" "Independent remote software updater for HitzQMS Universal. Operates under NT AUTHORITY\SYSTEM independently of operational cloud sync." 2>&1 | Out-Null
& sc.exe failure "$ServiceName" reset= 86400 actions= restart/60000/restart/120000/restart/300000 2>&1 | Out-Null
& sc.exe failureflag "$ServiceName" 1 2>&1 | Out-Null

# 3. Start HitzQMS-Updater independently (never stopping HitzQMS-PostgreSQL).
try {
    Start-Service -Name $ServiceName -ErrorAction Stop
    Write-UpdaterInstallLog "Windows Service '$ServiceName' started under NT AUTHORITY\SYSTEM."
} catch {
    Write-UpdaterInstallLog "Note starting '$ServiceName': $_" "WARN"
}

exit 0
